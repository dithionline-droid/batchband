"""Headline claims of the prototype, as tests. Run: pytest -q"""
import xml.etree.ElementTree as ET

import pytest

from batchband import config as C
from batchband import exports, health, mv, simulator
from batchband.band_model import BandModel, score_detection
from batchband.rules import IdleRule, idle_recovery


@pytest.fixture(scope="module")
def trial():
    batches, days = simulator.simulate_trial()
    model = BandModel().fit([b for b in batches if b["period"] == "baseline"])
    return batches, days, model


def test_simulation_is_reproducible():
    a, _ = simulator.simulate_trial()
    b, _ = simulator.simulate_trial()
    assert [x["kwh"] for x in a[:50]] == [x["kwh"] for x in b[:50]]


def test_model_recovers_physics(trial):
    _, _, m = trial
    t = m.coef_table()
    assert abs(t["reheat_kwh_per_K"] - C.TRUE_B2) / C.TRUE_B2 < 0.10
    assert abs(t["soak_kwh_per_min"] - C.TRUE_B3) / C.TRUE_B3 < 0.15
    assert t["resid_sigma_pct"] < 4


def test_band_beats_fixed_limit():
    batches, _ = simulator.simulate_trial()
    m = BandModel().fit([b for b in batches if b["period"] == "baseline"])
    test = simulator.rule_test_set()
    band = score_detection(test, lambda b: m.verdict(b)["colour"] == "red")
    fixed = score_detection(test, lambda b: b["kwh"] > C.FIXED_LIMIT_KWH)
    assert band["caught"] == band["wasteful"] == 6 and band["false_alarms"] == 0
    assert fixed["caught"] < band["caught"]


def test_mv_shows_saving_with_quality_held(trial):
    _, days, _ = trial
    r = mv.evaluate(days)
    assert r["guardrails_ok"]
    assert 7 <= r["savings_pct"] <= 13
    assert r["model"]["cv_rmse_pct"] < 15            # ASHRAE Guideline 14 calibration limit
    assert abs(r["model"]["nmbe_pct"]) < 5
    assert r["fsu_pct"] < 50                         # G14: savings stated within +/-50 % at 68 % confidence


def test_idle_alert_recovers_energy():
    r = idle_recovery([(40, True), (60, False), (8, True)])
    assert r["kwh_saved"] > 0 and r["kwh_with"] < r["kwh_without"]


def test_idle_rule_fires_after_threshold():
    rule = IdleRule("F2", alert_min=5)
    fired = [rule.step(m, 26, 860, True, False) for m in range(10)]
    hits = [f for f in fired if f]
    assert len(hits) == 1 and hits[0]["minute"] == 4 and "भट्टी" in hits[0]["text"]


def test_heater_fault_flagged_in_week_9():
    r = health.evaluate(simulator.health_series())
    assert r["f1_phase_imbalance_alert"]["week"] == 9


def test_tally_xml_is_well_formed(trial):
    batches, days, _ = trial
    rows = exports.energy_cost_by_sku([b for b in batches if b["week"] == 8], [d for d in days if d["week"] == 8])
    ET.fromstring(exports.tally_journal_xml(rows))


def test_hooter_quiet_on_normal_changeovers():
    """A 20-minute hooter never sounds on a normal 8-18 minute changeover; a 5-minute one would."""
    from batchband.build import run
    h2 = run()["h2"]
    assert h2["alert_min"] == 20 and h2["nuisance_hooters"] == 0 and h2["kwh_saved"] > 0
    assert h2["at_5_min"]["nuisance_hooters"] > 0


def test_edge_agent_never_fires_on_a_changeover_alone():
    from batchband.edge_agent import ReplaySource
    for fur in C.FURNACES:
        src, rule = ReplaySource(fur), IdleRule(fur)
        idle_windows = [(e["start"] - e["changeover_min"], e["start"] + e["raw_min"]) for e in src.events if e["type"] == "idle"]
        for m in range(24 * 60):
            r = src.reading(m)
            a = rule.step(m, r["kw"], r["temp_c"], r["door_closed"], r["loaded"])
            if a:
                assert any(s <= m < e for s, e in idle_windows), f"hooter at {m} outside an idle hold"


def test_heater_meter_is_rated_for_the_heater():
    assert C.HEATER_RATED_A > 160                     # too much for a PowerTag F160 (breakers up to 160 A)
    assert C.HEATER_RATED_A < C.HEATER_METER_MAX_A    # PowerTag M250 covers it
