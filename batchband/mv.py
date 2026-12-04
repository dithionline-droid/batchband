"""Measurement and verification (ISO 50006 energy performance indicator, ASHRAE Guideline 14 uncertainty).

EnPI     = kWh per tonne of good output, whole line (batches + idle + auxiliaries).
Baseline = the line's SEC over the monitor-only weeks. Output is held near the day's demand
           (10 +/- 0.5 t), too narrow a range to fit a kWh-vs-tonnes line: such a fit gives a
           negative intercept (negative energy at zero output). So the baseline is SEC itself,
           and the adjusted baseline is baseline SEC x reporting-period good tonnes.
Savings  = adjusted baseline - actual, i.e. 1 - SEC_reporting / SEC_baseline.
Uncertainty: ASHRAE Guideline 14 fractional savings uncertainty at 68 % confidence,
           FSU = 1.26 * CV * sqrt((1 + 2/n) / m) / F, with CV the day-to-day scatter of SEC in the
           baseline; checked for lag-1 autocorrelation (n' = n(1-rho)/(1+rho)). G14 asks for FSU < 50 %.
A saving only counts if the quality guardrails hold.
"""
from __future__ import annotations

import numpy as np


def baseline_model(days):
    base = [d for d in days if d["period"] == "baseline"]
    sec_days = np.array([d["total_kwh"] / d["good_tonnes"] for d in base])
    sec = sum(d["total_kwh"] for d in base) / sum(d["good_tonnes"] for d in base)
    pred = np.array([sec * d["good_tonnes"] for d in base])
    y = np.array([d["total_kwh"] for d in base])
    cvrmse = float(np.sqrt(((y - pred) ** 2).sum() / (len(y) - 1)) / y.mean() * 100)
    nmbe = float((y - pred).sum() / ((len(y) - 1) * y.mean()) * 100)
    r = sec_days - sec_days.mean()
    rho = float((r[1:] * r[:-1]).sum() / (r ** 2).sum())
    # for reference: the straight-line fit this replaces
    b, a = np.polyfit([d["good_tonnes"] for d in base], y, 1)
    return {"sec": float(sec), "cv_rmse_pct": cvrmse, "nmbe_pct": nmbe, "rho": rho, "n_days": len(base),
            "line_fit_intercept": float(a), "line_fit_slope": float(b)}


def evaluate(days):
    m = baseline_model(days)
    base = [d for d in days if d["period"] == "baseline"]
    rep = [d for d in days if d["period"] == "reporting"]

    def sec(rows):
        return sum(r["total_kwh"] for r in rows) / sum(r["good_tonnes"] for r in rows)

    adj_baseline = m["sec"] * sum(d["good_tonnes"] for d in rep)
    actual = sum(d["total_kwh"] for d in rep)
    rep_t = sum(d["good_tonnes"] for d in rep)

    def avg(rows, k):
        return float(np.mean([r[k] for r in rows]))

    weekly = []
    for w in sorted({d["week"] for d in days}):
        rows = [d for d in days if d["week"] == w]
        weekly.append({"week": w, "period": rows[0]["period"], "sec": round(sec(rows), 1),
                       "good_tonnes": round(sum(r["good_tonnes"] for r in rows), 2),
                       "kwh": round(sum(r["total_kwh"] for r in rows), 0)})

    guard = {
        "reject_pct": {"baseline": round(avg(base, "reject_pct"), 2), "reporting": round(avg(rep, "reject_pct"), 2)},
        "good_t_per_day": {"baseline": round(avg(base, "good_tonnes"), 2), "reporting": round(avg(rep, "good_tonnes"), 2)},
        "soak_below_std": {"baseline": sum(d["soak_below_std"] for d in base),
                           "reporting": sum(d["soak_below_std"] for d in rep)},
    }
    # rejection within 0.2 pp, output within 3 %, no soak cut short
    guard_ok = (guard["reject_pct"]["reporting"] <= guard["reject_pct"]["baseline"] + 0.2
                and guard["good_t_per_day"]["reporting"] >= 0.97 * guard["good_t_per_day"]["baseline"]
                and guard["soak_below_std"]["reporting"] == 0)

    buckets = {}
    for k in ["idle_kwh", "aux_kwh", "batch_kwh"]:
        buckets[k] = {"baseline_per_t": round(sum(d[k] for d in base) / sum(d["good_tonnes"] for d in base), 1),
                      "reporting_per_t": round(sum(d[k] for d in rep) / rep_t, 1)}
    drivers = {}
    for k in ["idle_holds", "cold_starts", "oversoak_min", "underloaded", "batches"]:
        drivers[k] = {"baseline_per_day": round(avg(base, k), 2), "reporting_per_day": round(avg(rep, k), 2)}

    F = (adj_baseline - actual) / adj_baseline
    n, mm = m["n_days"], len(rep)
    fsu = 1.26 * (m["cv_rmse_pct"] / 100) * np.sqrt((1 + 2 / n) / mm) / abs(F) if F else float("inf")
    rho = max(0.0, m["rho"])                      # a negative rho would narrow the band; do not take that credit
    fsu_rho = fsu * np.sqrt((1 + rho) / (1 - rho))
    return {
        "model": {k: round(v, 4) for k, v in m.items()},
        "fsu_pct": round(float(fsu_rho) * 100, 1),
        "savings_pct_plusminus": round(float(fsu_rho * F) * 100, 2),
        "sec_baseline": round(sec(base), 1),
        "sec_reporting": round(sec(rep), 1),
        "sec_adjusted_baseline": round(adj_baseline / rep_t, 1),
        "savings_kwh": round(adj_baseline - actual, 0),
        "savings_pct": round((adj_baseline - actual) / adj_baseline * 100, 2),
        "sec_change_pct": round((sec(rep) - sec(base)) / sec(base) * 100, 2),
        "weekly": weekly, "guardrails": guard, "guardrails_ok": bool(guard_ok),
        "buckets": buckets, "drivers": drivers,
    }
