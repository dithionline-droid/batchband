"""Run the full pipeline and write data/ outputs plus web/data.json.

    python -m batchband.build
"""
from __future__ import annotations

import json
from pathlib import Path

from . import config as C
from . import economics, exports, health, mv, simulator
from .band_model import BandModel, score_detection
from .rules import idle_recovery

ROOT = Path(__file__).resolve().parents[1]
PUBLIC = ["batch_id", "day", "week", "period", "furnace", "sku", "family", "weight_kg",
          "t_target", "t_charge", "t_init", "soak_std_min", "soak_actual_min", "kwh"]


def _validation():
    """Headline numbers from the independent physics-based test kit in validation/, if it has been run."""
    f = ROOT / "validation" / "results" / "results.json"
    if not f.exists():
        return None
    r = json.loads(f.read_text())
    mv_ = next(t for t in r["tests"] if t["id"] == "B01")["data"]
    return {"secSaving": mv_["secSaving"], "estSecSaving": mv_["estSecSaving"], "secFsuAbs": mv_["secFsuAbs"],
            "secOpen": mv_["secOpen"]["sec"], "secClosed": mv_["secClosed"]["sec"], "compliance": 0.85,
            "tests": r["summary"]["tests"], "passed": r["summary"]["passed"],
            "scenarios": r["summary"]["scenarios"], "asExpected": r["summary"]["scenariosAsExpected"]}


def run():
    batches, days = simulator.simulate_trial()
    train = [b for b in batches if b["period"] == "baseline"]
    model = BandModel().fit(train)

    # H1: band vs fixed limit, on the 40-batch test set and on all 4 reporting weeks
    test = simulator.rule_test_set()
    red = lambda b: model.verdict(b)["colour"] == "red"
    fixed = lambda b: b["kwh"] > C.FIXED_LIMIT_KWH
    rep = [b for b in batches if b["period"] == "reporting"]
    h1 = {"test40": {"band_red": score_detection(test, red), "fixed": score_detection(test, fixed)},
          "reporting_weeks": {"band_red": score_detection(rep, red), "fixed": score_detection(rep, fixed)}}
    # robustness: 50 independent test days, 40 batches each, 6 planted per day
    agg = {"band_red": [0, 0, 0], "fixed": [0, 0, 0]}
    for s in range(50):
        tset = simulator.rule_test_set(seed=10_000 + s)
        for k, fn in [("band_red", red), ("fixed", fixed)]:
            r = score_detection(tset, fn)
            agg[k][0] += r["caught"]; agg[k][1] += r["wasteful"]; agg[k][2] += r["false_alarms"]
    h1["monte_carlo_50_days"] = {k: {"caught": v[0], "wasteful": v[1], "recall_pct": round(v[0] / v[1] * 100, 1),
                                     "false_alarms": v[2], "batches": 2000} for k, v in agg.items()}

    # H2: idle alert on the replay day
    replay = simulator.replay_day()
    holds = [(e["raw_min"], e["next_ready"], e["changeover_min"]) for f in replay.values() for e in f if e["type"] == "idle"]
    changes = []
    for f in replay.values():
        for k, e in enumerate(f):
            if e["type"] == "changeover":
                changes.append((e["min"], k + 1 < len(f) and f[k + 1]["type"] == "idle"))
    h2 = idle_recovery(holds, changeovers=changes)
    # the same day with the original 5-minute hooter: how many alarms on normal changeovers?
    h2["at_5_min"] = idle_recovery(holds, alert_min=5, changeovers=changes)

    # H3: M&V
    h3 = mv.evaluate(days)

    # H4: health
    hrows = simulator.health_series()
    h4 = health.evaluate(hrows)

    econ = economics.annualise(h3["sec_baseline"], h3["savings_pct"])
    cost_rows = exports.energy_cost_by_sku([b for b in batches if b["week"] == 8],
                                           [d for d in days if d["week"] == 8])
    ledger = exports.cbam_lot_ledger([b for b in batches if b["week"] == 8],
                                     [d for d in days if d["week"] == 8])

    results = {"model": model.coef_table(), "h1": h1, "h2": h2, "h3": h3, "h4": h4, "economics": econ}

    out = ROOT / "data"
    out.mkdir(exist_ok=True)
    (out / "results.json").write_text(json.dumps(results, indent=2, ensure_ascii=False))
    (out / "batches.csv").write_text(exports.to_csv([{k: b[k] for k in PUBLIC} for b in batches]))
    (out / "days.csv").write_text(exports.to_csv(days))
    (out / "health.csv").write_text(exports.to_csv(hrows))
    (out / "cbam_lot_ledger_week8.csv").write_text(exports.to_csv(ledger))
    (out / "energy_cost_by_sku_week8.csv").write_text(exports.to_csv(cost_rows))
    (out / "tally_journal_week8.xml").write_text(exports.tally_journal_xml(cost_rows))
    (out / "sample_upload.csv").write_text(exports.to_csv(
        [{k: b[k] for k in ["batch_id", "family", "weight_kg", "t_target", "t_charge", "t_init",
                            "soak_std_min", "soak_actual_min", "kwh"]} for b in train]))

    web = {
        "config": {"band_pct": C.BAND_PCT, "amber_from_pct": C.AMBER_FROM_PCT,
                   "underload_limit": C.UNDERLOAD_LIMIT, "capacity_kg": C.FURNACE_CAPACITY_KG,
                   "holding_kw": C.HOLDING_KW, "heater_kw": C.HEATER_KW, "tariff": C.TARIFF_RS_PER_KWH,
                   "grid": C.GRID_TCO2_PER_MWH, "install": C.INSTALL_COST_RS,
                   "running": C.RUNNING_COST_RS_PER_YEAR, "fixed_limit": C.FIXED_LIMIT_KWH,
                   "idle_alert_min": C.IDLE_ALERT_MIN, "response_min": C.RESPONSE_MIN_MEAN,
                   "setback_saving": C.SETBACK_SAVING, "change_max": C.NORMAL_CHANGEOVER_MIN[1],
                   "families": C.FAMILIES},
        "batch_cols": PUBLIC + ["w"],
        "batch_rows": [[b[k] for k in PUBLIC] + [int(b["_wasteful"])] for b in batches],
        "test": [{**{k: b[k] for k in PUBLIC if k in b}, "w": b["_wasteful"]} for b in test],
        "days": days, "health": hrows, "replay": replay, "results": results,
        "cost_by_sku": cost_rows, "ledger": ledger,
        # behaviour assumptions behind the batch part of the saving, shown on the Savings tab
        "assumptions": {k: [round(C.BEHAVIOUR["baseline"][k] * 100), round(C.BEHAVIOUR["batchband"][k] * 100)]
                        for k in ["oversoak_p", "excess_p", "underload_p", "cold_start_p"]},
        "validation": _validation(),
    }
    (ROOT / "web" / "data.json").write_text(json.dumps(web, ensure_ascii=False, separators=(",", ":")))
    return results


if __name__ == "__main__":
    r = run()
    print(json.dumps({k: r[k] for k in ["model", "h1", "h2", "economics"]}, indent=1, ensure_ascii=False))
    print("SEC", r["h3"]["sec_baseline"], "->", r["h3"]["sec_reporting"], "adj", r["h3"]["sec_adjusted_baseline"],
          "savings%", r["h3"]["savings_pct"], "guard", r["h3"]["guardrails_ok"], r["h3"]["model"])
    print(r["h3"]["buckets"], r["h3"]["drivers"], r["h3"]["guardrails"])
    print(r["h4"])
