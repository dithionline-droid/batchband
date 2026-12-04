"""The BatchBand energy budget.

Expected kWh = b0[family] + b1[family] * W(t) * (T_target - T_charge)
             + b2 * (T_target - T_init) + b3 * soak_standard

Load and base terms are fitted per SKU family; reheat and soak terms are shared
across families so the model stays stable with a few hundred batches. This is an
ISO 50006-style regression baseline at batch level. Fitting is ordinary least
squares on the logged (actual) soak with one trimming pass (residuals beyond 3 robust sigma are dropped and
the model refitted), so wasteful batches in the training weeks do not inflate
the budget.
"""
from __future__ import annotations

import numpy as np

from . import config as C

FAMS = list(C.FAMILIES)


def features(b: dict, soak_key: str = "soak_std_min") -> np.ndarray:
    x = np.zeros(2 * len(FAMS) + 2)
    j = FAMS.index(b["family"])
    x[j] = 1.0
    x[len(FAMS) + j] = (b["weight_kg"] / 1000) * (b["t_target"] - b["t_charge"])
    x[-2] = b["t_target"] - b["t_init"]
    x[-1] = b[soak_key]
    return x


class BandModel:
    def __init__(self, band_pct: float = C.BAND_PCT):
        self.band_pct = band_pct
        self.coef = None
        self.resid_sigma_pct = None
        self.n_train = 0
        self.n_trimmed = 0

    def fit(self, batches: list[dict]) -> "BandModel":
        # Train on the soak that actually happened (logged by the controller), so the
        # model learns the true cost of a soak minute. Budget on the standard soak,
        # so over-soak shows up as excess instead of being absorbed into the budget.
        X = np.array([features(b, "soak_actual_min") for b in batches])
        y = np.array([b["kwh"] for b in batches])
        coef, *_ = np.linalg.lstsq(X, y, rcond=None)
        r = (y - X @ coef) / (X @ coef)
        mad = np.median(np.abs(r - np.median(r))) * 1.4826
        keep = np.abs(r - np.median(r)) < 3 * mad
        coef, *_ = np.linalg.lstsq(X[keep], y[keep], rcond=None)
        r_keep = (y[keep] - X[keep] @ coef) / (X[keep] @ coef)
        self.coef = coef
        self.resid_sigma_pct = float(np.std(r_keep) * 100)
        self.n_train = int(keep.sum())
        self.n_trimmed = int((~keep).sum())
        return self

    def predict(self, b: dict) -> float:
        return float(features(b) @ self.coef)

    def coef_table(self) -> dict:
        n = len(FAMS)
        return {
            "base_kwh": {f: round(float(self.coef[i]), 2) for i, f in enumerate(FAMS)},
            "load_kwh_per_tK": {f: round(float(self.coef[n + i]), 4) for i, f in enumerate(FAMS)},
            "reheat_kwh_per_K": round(float(self.coef[-2]), 4),
            "soak_kwh_per_min": round(float(self.coef[-1]), 4),
            "resid_sigma_pct": round(self.resid_sigma_pct, 2),
            "n_train": self.n_train, "n_trimmed": self.n_trimmed,
        }

    def verdict(self, b: dict, tariff: float = C.TARIFF_RS_PER_KWH) -> dict:
        """Red / amber / green with one plain-language reason, as the operator sees it."""
        pred = self.predict(b)
        dev = (b["kwh"] - pred) / pred
        upper = pred * (1 + self.band_pct)
        oversoak = b["soak_actual_min"] - b["soak_std_min"]
        load = b["weight_kg"] / C.FAMILIES[b["family"]]["w_range"][1]
        if b["kwh"] > upper:
            colour = "red"
            if oversoak >= C.OVERSOAK_ALERT_MIN:
                reason = f"Soak ran {oversoak:.0f} min over the {b['soak_std_min']} min standard"
            elif b["t_init"] < 600:
                reason = f"Restart from {b['t_init']:.0f} °C plus extra loss: check door and seals"
            else:
                reason = "Heat loss above budget: check door, seals or overshoot"
        elif dev > C.AMBER_FROM_PCT or load < C.UNDERLOAD_LIMIT or oversoak >= C.OVERSOAK_ALERT_MIN:
            colour = "amber"
            if load < C.UNDERLOAD_LIMIT:
                reason = f"Underloaded: {load * 100:.0f}% of a full load"
            elif oversoak >= C.OVERSOAK_ALERT_MIN:
                reason = f"Soak {oversoak:.0f} min over standard"
            else:
                reason = "Near the top of its band"
        else:
            colour, reason = "green", "Within budget"
        energy_flag = colour == "red" or dev > C.AMBER_FROM_PCT or oversoak >= C.OVERSOAK_ALERT_MIN
        return {"predicted_kwh": round(pred, 1), "energy_flag": bool(energy_flag), "upper_kwh": round(upper, 1),
                "lower_kwh": round(pred * (1 - self.band_pct), 1),
                "deviation_pct": round(dev * 100, 1), "colour": colour, "reason": reason,
                "rs_over_budget": round(max(0.0, b["kwh"] - pred) * tariff, 0)}


def score_detection(batches, flagged_fn):
    """Recall and false alarms against the simulator's hidden waste labels."""
    tp = sum(1 for b in batches if b["_wasteful"] and flagged_fn(b))
    pos = sum(1 for b in batches if b["_wasteful"])
    fa = sum(1 for b in batches if not b["_wasteful"] and flagged_fn(b))
    missed_kwh = sum(b["_waste_kwh"] for b in batches if b["_wasteful"] and not flagged_fn(b))
    return {"caught": tp, "wasteful": pos, "false_alarms": fa, "flagged": tp + fa,
            "waste_missed_kwh": round(missed_kwh, 1), "n": len(batches)}
