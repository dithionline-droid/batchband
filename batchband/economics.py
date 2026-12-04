"""Annualised savings, payback and CO2 for one line."""
from __future__ import annotations

from . import config as C


def annualise(sec_baseline, savings_pct, tonnes_per_year=3000, tariff=C.TARIFF_RS_PER_KWH,
              install=C.INSTALL_COST_RS, running=C.RUNNING_COST_RS_PER_YEAR):
    base_mwh = tonnes_per_year * sec_baseline / 1000
    saved_mwh = base_mwh * savings_pct / 100
    gross = saved_mwh * 1000 * tariff
    net = gross - running
    return {"baseline_mwh": round(base_mwh, 1), "saved_mwh": round(saved_mwh, 1),
            "gross_rs": round(gross), "net_rs": round(net),
            "payback_months": round(install / net * 12, 1) if net > 0 else None,
            "tco2_avoided": round(saved_mwh * C.GRID_TCO2_PER_MWH, 1)}
