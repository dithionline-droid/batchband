// BatchBand engine tests (fast subset of tools/run-tests.mjs; about 15 s).
// The engine reads only observed data; every check is scored against the answer key.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as S from '../src/testkit/suite.js';
import { segmentation } from '../src/testkit/score.js';
import { MPD } from '../src/plant/plant.js';

const open = S.openRun();
const { plant, rep, eng } = open;
const det = S.detection(rep, plant);
const firstDq = (r, type, target) => r.dq.find(x => x.type === type && (!target || x.target === target));

test('E01 the engine never reads the answer key', () => {
  // the engine object holds observed data only: no field called truth, no plant reference
  const seen = JSON.stringify(Object.keys(eng));
  assert.ok(!/truth|plant/.test(seen), seen);
});

test('E02 segmentation finds ≥ 98 % of batches with batch energy within PowerTag Class 1 (±1 %)', () => {
  const s = segmentation(rep, plant);
  assert.ok(s.matched / s.trueBatches >= 0.98);
  assert.ok(s.energyMedianAPE <= 0.01, `median error ${s.energyMedianAPE}`);
});

test('E03 band model meets ASHRAE Guideline 14 limits in and out of sample', () => {
  const m = S.modelTests(rep, plant, eng);
  for (const st of [m.trainClean, m.testClean]) {
    assert.ok(st.cvrmse <= S.G14.hourly.cv, `CV ${st.cvrmse}`);
    assert.ok(Math.abs(st.nmbe) <= S.G14.hourly.nmbe, `NMBE ${st.nmbe}`);
  }
  assert.ok(m.weeklyTotals.cvrmse <= S.G14.monthly.cv && Math.abs(m.weeklyTotals.nmbe) <= S.G14.monthly.nmbe);
});

test('E04 band generalises to an SKU it never saw', () => {
  for (const x of S.leaveOneSkuOut(rep, plant, eng)) assert.ok(x.cvrmse <= 0.3 && Math.abs(x.nmbe) <= 0.1, x.sku);
});

test('E05 live alerts: recall and precision ≥ 90 % and NAB score ≥ 80 for every waste type', () => {
  for (const k of ['idle_hot', 'soak_overrun', 'door_open', 'aux_on', 'left_hot']) {
    const d = det[k];
    assert.ok(d.recall >= 0.9 && d.precision >= 0.9 && d.nab >= 80, `${k}: ${JSON.stringify({ r: d.recall, p: d.precision, nab: d.nab })}`);
  }
  assert.ok(det.underload.recall >= 0.95 && det.underload.precision >= 0.95);
});

test('E06 no soak alert ever comes before the real soak is complete', () => {
  assert.equal(det.prematureSoak.length, 0);
});

test('E07 equipment health: heater fault caught before QC suffers; wear alerts on the right assets only', () => {
  const h = S.healthTests(rep, plant);
  assert.ok(h.heaterFault.earlyDay != null && h.heaterFault.earlyDay < h.heaterFault.qcImpactDay);
  assert.equal(h.heaterFault.falseOnOther, null);
  assert.ok(h.insulation.detectedDay != null && h.insulation.falseOnOther == null);
  assert.ok(h.pump.detectedDay != null && h.pump.falseOnOther == null);
});

test('E08 closed loop lowers SEC ≥ 5 % against the true counterfactual, and the shop can measure it (FSU < 50 %)', () => {
  const closed = S.closedRun();
  const m = S.mv(open, closed);
  assert.ok(m.secSaving >= 0.05, `SEC saving ${m.secSaving}`);
  assert.ok(m.secFsu < S.G14.fsu, `FSU ${m.secFsu}`);
  assert.ok(m.withinUncertainty);
});

test('E09 sensor faults are flagged: thermocouple offset, CT scaling, reversed CT, stuck, spikes, counter reset', () => {
  const cases = [
    [[{ kind: 'bias', col: 'F1_tempC', value: 20, fromDay: 28 }], 'tc_offset', 'F1'],
    [[{ kind: 'ct_gain', feeder: 'F1', factor: 0.5, fromDay: 28 }], 'power_scale', 'F1'],
    [[{ kind: 'ct_reversed', feeder: 'F2', fromDay: 28 }], 'negative_power', 'F2'],
    [[{ kind: 'stuck', col: 'F1_tempC', fromDay: 30, toDay: 32 }], 'temp_stuck', 'F1'],
    [[{ kind: 'spikes', col: 'F2_tempC', perDay: 30, size: 300 }], 'temp_spike', 'F2'],
    [[{ kind: 'counter_reset', feeder: 'F1', atDay: 30 }], 'counter_reset', 'F1'],
  ];
  for (const [faults, type, target] of cases) {
    const o = S.openRun({}, {}, faults, plant);
    const d = firstDq(o.rep, type, target);
    assert.ok(d, `${type} not flagged`);
    assert.ok(d.start >= (faults[0].fromDay ?? faults[0].atDay ?? 0) * MPD, `${type} flagged before the fault`);
  }
});

test('E10 no false data-quality alarms on a clean run or with a thermocouple inside Type K tolerance', () => {
  for (const t of ['tc_offset', 'power_scale', 'negative_power', 'counter_reset', 'temp_stuck', 'temp_spike']) assert.equal(firstDq(rep, t), undefined, t);
  const o = S.openRun({}, {}, [{ kind: 'bias', col: 'F1_tempC', value: 4 }], plant);
  assert.equal(firstDq(o.rep, 'tc_offset'), undefined);
});

test('E11 known limit, kept honest: a 10 % CT error on its own is NOT detected', () => {
  const o = S.openRun({}, {}, [{ kind: 'ct_gain', feeder: 'F1', factor: 0.9, fromDay: 28 }], plant);
  const d = firstDq(o.rep, 'power_scale', 'F1');
  // only flagged once the separate heater fault (from day 35) pulls apparent power under 80 % of nameplate
  assert.ok(!d || d.start >= 35 * MPD);
});

// ---- second round: failures found against published standards, and their fixes
test('E12 NAMUR NE43 under-range signal (3.8 mA = -15 C) is flagged', () => {
  const o = S.openRun({}, {}, [{ kind: 'force', col: 'F1_tempC', value: -15, fromDay: 30, toDay: 31 }], plant);
  assert.ok(firstDq(o.rep, 'temp_out_of_range', 'F1'));
});

test('E13 a 4 % supply unbalance (inside NEMA 5 %) does not raise a false heater alarm', () => {
  const o = S.openRun({ supply: { unbalance: { fromDay: 14, pct: 4, phase: 'A' } } });
  const h = S.healthTests(o.rep, o.plant).heaterFault;
  assert.ok(h.earlyDay >= 35 && h.falseOnOther == null, JSON.stringify(h));
});

test('E14 furnace held 15 C off recipe (outside CQI-9 +/-10 C) raises a live alert the same day', () => {
  const o = S.openRun({ processFaults: { setpointOffset: { furnace: 'F1', fromDay: 30, toDay: 32, offsetC: -15 } } });
  const a = o.rep.alerts.find(x => x.type === 'temp_tolerance' && x.i >= 30 * MPD);
  assert.ok(a && a.i < 31 * MPD);
});

test('E15 no early-unload advice while a thermocouple is known to be out of tolerance', () => {
  for (const v of [20, -20]) {
    const o = S.openRun({}, {}, [{ kind: 'bias', col: 'F1_tempC', value: v, fromDay: 28 }], plant);
    assert.equal(S.detection(o.rep, o.plant).prematureSoak.length, 0, `bias ${v}`);
  }
});
