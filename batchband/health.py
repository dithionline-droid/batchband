"""Equipment health from the same feeder data: no extra sensors."""
from __future__ import annotations

import numpy as np

IMBALANCE_ALERT_PCT = 5.0
HOLDING_DRIFT_ALERT_PCT = 5.0


def first_alert(rows, key, threshold, window=3, baseline_days=None, relative=False):
    vals = np.array([r[key] for r in rows], dtype=float)
    ref = vals[:baseline_days].mean() if (relative and baseline_days) else None
    for i in range(window - 1, len(vals)):
        v = vals[i - window + 1:i + 1].mean()
        metric = (v / ref - 1) * 100 if relative else v
        if metric > threshold:
            return {"day": rows[i]["day"], "week": rows[i]["week"], "value": round(float(metric), 2)}
    return None


def evaluate(rows):
    return {
        "f1_phase_imbalance_alert": first_alert(rows, "f1_imbalance_pct", IMBALANCE_ALERT_PCT),
        "f2_holding_drift_alert": first_alert(rows, "f2_holding_kw", HOLDING_DRIFT_ALERT_PCT,
                                              baseline_days=24, relative=True),
        "f1_healthy_imbalance_pct": round(float(np.mean([r["f1_imbalance_pct"] for r in rows[:42]])), 2),
    }
