"""Synthetic plant generator.

Produces seeded, reproducible data for one reference line:
  * batch records for an 8-week trial (weeks 1-4 baseline, 5-8 BatchBand live)
  * one minute-by-minute day for the live replay (idle holds included)
  * 12 weeks of daily feeder health readings with a heater fault planted at week 8
  * a 40-batch rule-comparison set with 6 planted wasteful batches

The simulator is the only place that knows the "true" physics and which batches
were wasteful. The band model never sees those labels; it learns from metered
kWh alone, exactly as it would in a plant.
"""
from __future__ import annotations

import math
import numpy as np

from . import config as C


def _pick_sku(rng, fam=None):
    if fam is None:
        fams = list(C.FAMILY_MIX)
        fam = rng.choice(fams, p=[C.FAMILY_MIX[f] for f in fams])
    options = [s for s in C.SKUS if s[1] == fam]
    return options[rng.integers(len(options))]


def make_batch(rng, mode: str, batch_id: str, day: int, furnace: str,
               fam: str | None = None, force: dict | None = None) -> dict:
    """One heat-treatment batch. `force` lets tests plant specific behaviour."""
    b = C.BEHAVIOUR[mode]
    force = force or {}
    sku, fam, soak_std = _pick_sku(rng, fam)
    f = C.FAMILIES[fam]
    t_target = f["t_target"]

    underload = force.get("underload", rng.random() < b["underload_p"])
    if underload:
        w = f["w_range"][1] * rng.uniform(*b["underload_frac"])
    else:
        w = rng.uniform(*f["w_range"])
    w = round(float(w), 1)

    t_charge = round(float(rng.uniform(24, 38)), 1)
    cold = force.get("cold", rng.random() < b["cold_start_p"])
    t_init = round(float(rng.uniform(300, 520) if cold else t_target - rng.uniform(10, 40)), 1)

    oversoak = 0.0
    if force.get("oversoak") is not None:
        oversoak = float(force["oversoak"])
    elif rng.random() < b["oversoak_p"]:
        oversoak = float(rng.uniform(*b["oversoak_min"]))
    oversoak = round(oversoak, 1)

    justified = (C.TRUE_B0
                 + C.TRUE_B1[fam] * (w / 1000) * (t_target - t_charge)
                 + C.TRUE_B2 * (t_target - t_init)
                 + C.TRUE_B3 * soak_std)
    noise = 1 + rng.normal(0, C.NOISE_SIGMA)
    oversoak_kwh = C.TRUE_B3 * oversoak

    excess_pct = 0.0
    cause = ""
    if force.get("excess") is not None:
        excess_pct = float(force["excess"])
    elif rng.random() < b["excess_p"]:
        excess_pct = float(rng.uniform(*b["excess_pct"]))
    if excess_pct:
        cause = C.EXCESS_CAUSES[rng.integers(len(C.EXCESS_CAUSES))]
    excess_kwh = justified * excess_pct

    kwh = justified * noise + oversoak_kwh + excess_kwh
    waste_kwh = oversoak_kwh + excess_kwh
    return {
        "batch_id": batch_id, "day": day, "furnace": furnace,
        "sku": sku, "family": fam, "weight_kg": w,
        "t_target": t_target, "t_charge": t_charge, "t_init": t_init,
        "soak_std_min": soak_std, "soak_actual_min": round(soak_std + oversoak, 1),
        "kwh": round(float(kwh), 2),
        # ground truth, never used by the model -- only to score detection
        "_justified_kwh": round(float(justified), 2),
        "_waste_kwh": round(float(waste_kwh), 2),
        "_wasteful": bool(waste_kwh / justified > C.WASTE_LABEL_PCT),
        "_cause": cause,
    }


def waste_lost_with_alert(raw: float, changeover: float, resp: float, next_ready: bool,
                          alert_min: float = C.IDLE_ALERT_MIN) -> float:
    """Idle-hold minutes still lost when the hooter is on.

    The hold (`raw` minutes of waste) follows a normal changeover of `changeover` minutes.
    The hooter clock starts at unload and the supervisor acts `resp` minutes after it sounds,
    i.e. `alert_min + resp - changeover` minutes into the waste.
    """
    act = max(0.0, alert_min + resp - changeover)
    if raw <= act:
        return raw
    if next_ready:
        return act                                            # next batch loaded
    return act + (raw - act) * (1 - C.SETBACK_SAVING)          # setback until it is ready


def _idle_holds(rng, mode: str, n_furnaces: int = 2, rng_c=None):
    """Idle holds for one day. Returns list of (furnace, minutes_lost, minutes_raw).

    `raw` is waste: time hot and empty BEYOND the normal changeover after an unload."""
    b = C.BEHAVIOUR[mode]
    holds = []
    for fi in range(n_furnaces):
        for _ in range(rng.poisson(b["idle_holds_per_furnace_day"])):
            raw = float(rng.uniform(*b["idle_min"]))
            # own random stream, so adding changeovers does not reshuffle the rest of the plant
            change = float((rng_c or rng).uniform(*C.NORMAL_CHANGEOVER_MIN))
            lost = raw
            if mode == "batchband" and rng.random() > C.IGNORED_ALERT_P:
                resp = float(np.clip(rng.normal(C.RESPONSE_MIN_MEAN, 2), 2, 15))
                lost = waste_lost_with_alert(raw, change, resp, rng.random() < C.NEXT_READY_P)
            holds.append((C.FURNACES[fi], round(lost, 1), round(raw, 1)))
    return holds


def simulate_trial(seed: int = C.SEED, weeks: int = 8, live_from_week: int = 5):
    """Daily line data + batch records for the M&V trial."""
    rng = np.random.default_rng(seed)
    rng_c = np.random.default_rng(seed + 100)
    batches, days = [], []
    n_days = weeks * C.WORKING_DAYS_PER_WEEK
    for d in range(1, n_days + 1):
        week = (d - 1) // C.WORKING_DAYS_PER_WEEK + 1
        mode = "batchband" if week >= live_from_week else "baseline"
        demand_t = float(rng.normal(10.0, 0.5))
        made_t, k, day_batches = 0.0, 0, []
        while made_t < demand_t:
            k += 1
            fur = C.FURNACES[(k - 1) % 2]
            b = make_batch(rng, mode, f"D{d:02d}-{k:02d}", d, fur)
            b["week"] = week
            b["period"] = "reporting" if mode == "batchband" else "baseline"
            day_batches.append(b)
            made_t += b["weight_kg"] / 1000
        holds = _idle_holds(rng, mode, rng_c=rng_c)
        idle_h = sum(h[1] for h in holds) / 60
        idle_kwh = idle_h * C.HOLDING_KW
        aux_kwh = C.AUX_BASE_KWH_PER_DAY * float(rng.normal(1, 0.03)) + C.AUX_IDLE_KW * idle_h
        batch_kwh = sum(b["kwh"] for b in day_batches)
        reject = float(np.clip(rng.normal(0.011, 0.003), 0.002, 0.03))
        good_t = made_t * (1 - reject)
        days.append({
            "day": d, "week": week, "period": day_batches[0]["period"],
            "batches": len(day_batches), "tonnes": round(made_t, 3),
            "good_tonnes": round(good_t, 3), "reject_pct": round(reject * 100, 2),
            "batch_kwh": round(batch_kwh, 1), "idle_kwh": round(idle_kwh, 1),
            "aux_kwh": round(aux_kwh, 1),
            "total_kwh": round(batch_kwh + idle_kwh + aux_kwh, 1),
            "idle_holds": len(holds),
            "cold_starts": sum(1 for b in day_batches if b["t_init"] < 600),
            "oversoak_min": round(sum(b["soak_actual_min"] - b["soak_std_min"] for b in day_batches), 1),
            "underloaded": sum(1 for b in day_batches
                               if b["weight_kg"] < C.UNDERLOAD_LIMIT * C.FAMILIES[b["family"]]["w_range"][1]),
            "soak_below_std": sum(1 for b in day_batches if b["soak_actual_min"] < b["soak_std_min"]),
        })
        batches.extend(day_batches)
    return batches, days


def rule_test_set(seed: int = C.SEED + 1, n: int = 40, n_waste: int = 6):
    """40 batches from one baseline day pattern, 6 planted wasteful ones (+11-24 %)."""
    rng = np.random.default_rng(seed)
    waste_idx = set(rng.choice(n, n_waste, replace=False).tolist())
    out = []
    for i in range(n):
        force = {"oversoak": 0.0, "excess": 0.0}
        if i in waste_idx:
            force["excess"] = float(rng.uniform(0.11, 0.24))
        # 18 % cold starts, as in a normal week
        force["cold"] = bool(rng.random() < 0.18)
        b = make_batch(rng, "baseline", f"T{i + 1:02d}", 0, C.FURNACES[i % 2], force=force)
        out.append(b)
    return out


def replay_day(seed: int = C.SEED + 2):
    """Event list for one furnace-day pair, used by the live replay.

    Each furnace runs cycles: heat -> soak -> quench/unload -> normal changeover -> (idle hold).
    The idle holds carry their raw length; the web app and rules engine decide how
    much of each hold a 5-minute alert would recover.
    """
    rng = np.random.default_rng(seed)
    rng_c = np.random.default_rng(seed + 100)
    events = {}
    for fur in C.FURNACES:
        t, k, ev = 0.0, 0, []
        while t < 24 * 60 - 60:
            k += 1
            b = make_batch(rng, "baseline", f"{fur}-{k:02d}", 0, fur,
                           force={"excess": 0.0})
            soak_kwh = C.TRUE_B3 * b["soak_actual_min"]
            heat_kwh = max(b["kwh"] - soak_kwh, 20)
            heat_min = heat_kwh / (C.HEATER_KW * 0.92) * 60
            ev.append({"type": "batch", "id": b["batch_id"], "sku": b["sku"], "family": b["family"],
                       "weight_kg": b["weight_kg"], "t_init": b["t_init"], "t_target": b["t_target"],
                       "t_charge": b["t_charge"], "soak_std_min": b["soak_std_min"],
                       "start": round(t, 1), "heat_min": round(heat_min, 1),
                       "soak_min": b["soak_actual_min"], "unload_min": 10, "kwh": b["kwh"]})
            t += heat_min + b["soak_actual_min"] + 10
            # normal changeover after every unload: hot, empty, and not waste
            change = round(float(rng_c.uniform(*C.NORMAL_CHANGEOVER_MIN)), 1)
            ev.append({"type": "changeover", "start": round(t, 1), "min": change})
            t += change
            if rng.random() < 0.45:
                raw = round(float(rng.uniform(20, 90)), 1)
                ev.append({"type": "idle", "start": round(t, 1), "raw_min": raw, "changeover_min": change,
                           "next_ready": bool(rng.random() < C.NEXT_READY_P)})
                t += raw
        events[fur] = ev
    return events


def health_series(seed: int = C.SEED + 3, weeks: int = 12, fault_from_week: int = 8):
    """Daily feeder readings. F1: one heater element degrading from `fault_from_week`.
    F2: holding power creeping up from week 6 (insulation wear)."""
    rng = np.random.default_rng(seed)
    rated_a = C.HEATER_KW * 1000 / (math.sqrt(3) * 415)
    rows = []
    n = weeks * C.WORKING_DAYS_PER_WEEK
    fault_day = (fault_from_week - 1) * C.WORKING_DAYS_PER_WEEK + 1
    creep_day = 5 * C.WORKING_DAYS_PER_WEEK + 1
    for d in range(1, n + 1):
        base = rated_a * rng.normal(0.97, 0.01)
        i = base * (1 + rng.normal(0, 0.009, 3))
        if d >= fault_day:
            i[2] *= 1 - 0.0085 * (d - fault_day + 1)
        mean = i.mean()
        imb = float(np.max(np.abs(i - mean)) / mean * 100)
        hold = C.HOLDING_KW * (1 + rng.normal(0, 0.01))
        if d >= creep_day:
            hold *= 1 + 0.0021 * (d - creep_day + 1)
        rows.append({"day": d, "week": (d - 1) // C.WORKING_DAYS_PER_WEEK + 1,
                     "f1_i_l1": round(float(i[0]), 1), "f1_i_l2": round(float(i[1]), 1),
                     "f1_i_l3": round(float(i[2]), 1), "f1_imbalance_pct": round(imb, 2),
                     "f2_holding_kw": round(float(hold), 2)})
    return rows
