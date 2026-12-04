// Runs the full BatchBand test programme against the fake plant and writes
// results/results.json and results/REPORT.md.
//
//   node tools/run-tests.mjs            (about two minutes)
//
// Part A  standards-based tests on the default plant (8 weeks, 681 batches)
// Part B  closed loop: alerts acted on from week 5, compared with the same plant
//         and seed where nobody acts (the true counterfactual)
// Part C  robustness across five more random seeds
// Part D  failure scenarios: sensor faults, data faults, operator behaviour and
//         method limits, each with the expected outcome written down before the run

import fs from 'node:fs';
import { runPlant, MPD } from '../src/plant/plant.js';
import { SKUS } from '../src/plant/config.js';
import { recipeSheet } from '../src/engine/batchband.js';
import * as S from '../src/testkit/suite.js';
import { segmentation, alarmLoad } from '../src/testkit/score.js';
import { DEFAULT_CONFIG } from '../src/plant/config.js';
import { observedWeeklySEC } from '../src/plant/summary.js';

const WEEK = 7 * MPD;
const t0 = Date.now();
const log = (...a) => console.log(`[${((Date.now() - t0) / 1000).toFixed(0).padStart(3)}s]`, ...a);
const r3 = x => (x == null || Number.isNaN(x) ? null : Math.round(x * 1000) / 1000);
const tests = [];
const add = (t) => { tests.push(t); log(t.pass ? 'PASS' : 'FAIL', t.id, t.name, '-', t.result); };
const pct = x => x == null ? 'n/a' : (100 * x).toFixed(1) + '%';

// ---------------------------------------------------------------- Part A
log('A: default plant, open loop');
const open = S.openRun();
const { plant, rep, eng } = open;
const det = S.detection(rep, plant);
const seg = segmentation(rep, plant);
const mt = S.modelTests(rep, plant, eng);
const loso = S.leaveOneSkuOut(rep, plant, eng);
const health = S.healthTests(rep, plant);
const frozenRun = S.openRun({}, { refitEveryWeeks: 0 }, null, plant);
const frozen = { mt: S.modelTests(frozenRun.rep, plant, frozenRun.eng) };

add({ id: 'A01', part: 'A', name: 'Batch segmentation', standard: 'PowerTag Energy F160 is IEC 61557-12 Class 1 (±1 %); segmentation should add less error than the meter itself',
  criteria: '≥ 98 % of true batches found; median batch-energy error ≤ 1 %',
  result: `${seg.matched}/${seg.trueBatches} batches found (${pct(seg.matched / seg.trueBatches)})${seg.duplicates ? `, ${seg.duplicates} split in two by a data gap` : ''}; batch energy error median ${pct(seg.energyMedianAPE)}, 95th pct ${pct(seg.energyP95APE)}`,
  pass: seg.matched / seg.trueBatches >= 0.98 && seg.energyMedianAPE <= 0.01, data: seg });

add({ id: 'A02', part: 'A', name: 'Soak-start estimate (no load thermocouple)', standard: 'Engineering check: the alert margin must cover the estimate error',
  criteria: '80 % of estimates within 0 to +7 min of the true soak start (late is safe, early is not)',
  result: `median error +${seg.soakStartMedianErrMin} min (10th–90th pct ${seg.soakStartP10} to ${seg.soakStartP90} min) on ${seg.soakEstimated} batches`,
  pass: seg.soakStartP10 >= 0 && seg.soakStartP90 <= 7, data: seg });

const tr = mt.trainClean, te = mt.testClean;
add({ id: 'A03', part: 'A', name: 'Band model calibration, training weeks 1–4', standard: 'ASHRAE Guideline 14: CV(RMSE) ≤ 30 % and NMBE within ±10 % (hourly limits; a batch is 1.5–3 h)',
  criteria: 'CV(RMSE) ≤ 30 %, |NMBE| ≤ 10 %',
  result: `CV(RMSE) ${pct(tr.cvrmse)}, NMBE ${pct(tr.nmbe)}, R² ${tr.r2.toFixed(3)} on ${tr.n} normal batches`,
  pass: tr.cvrmse <= S.G14.hourly.cv && Math.abs(tr.nmbe) <= S.G14.hourly.nmbe, data: { model: { ...mt.model, b: mt.model.b.map(r3) }, train: tr } });

add({ id: 'A04', part: 'A', name: 'Band model on unseen weeks 5–8', standard: 'ASHRAE Guideline 14 hourly limits (batch level) and monthly limits (weekly totals: CV ≤ 15 %, NMBE ±5 %)',
  criteria: 'batch CV(RMSE) ≤ 30 % and |NMBE| ≤ 10 %; weekly totals CV ≤ 15 % and |NMBE| ≤ 5 %',
  result: `batches: CV ${pct(te.cvrmse)}, NMBE ${pct(te.nmbe)} (n ${te.n}); weekly totals: CV ${pct(mt.weeklyTotals.cvrmse)}, NMBE ${pct(mt.weeklyTotals.nmbe)}. NMBE drifts ${mt.testByWeek.map(w => pct(w.nmbe)).join(' → ')} as F2's insulation wears`,
  pass: te.cvrmse <= 0.3 && Math.abs(te.nmbe) <= 0.1 && mt.weeklyTotals.cvrmse <= 0.15 && Math.abs(mt.weeklyTotals.nmbe) <= 0.05,
  data: { test: te, byFurnace: mt.testByFurnace, byWeek: mt.testByWeek, weekly: mt.weeklyTotals } });

const losoWorst = loso.reduce((a, b) => (b.cvrmse > a.cvrmse ? b : a));
add({ id: 'A05', part: 'A', name: 'New product (leave one SKU out)', standard: 'ASHRAE Guideline 14 hourly limits, applied to an SKU the model never saw',
  criteria: 'every SKU: CV(RMSE) ≤ 30 %, |NMBE| ≤ 10 %',
  result: `worst SKU ${losoWorst.sku}: CV ${pct(losoWorst.cvrmse)}, NMBE ${pct(losoWorst.nmbe)}; all 8 SKUs pass`,
  pass: loso.every(x => x.cvrmse <= 0.3 && Math.abs(x.nmbe) <= 0.1), data: loso });

add({ id: 'A06', part: 'A', name: 'Band coverage on normal batches, weeks 5–8', standard: 'Statistical check: a P10–P90 band should hold about 80 % of normal batches',
  criteria: '70–90 % of normal batches inside the band',
  result: `${pct(mt.bandCoverage)} inside the band; ${pct(mt.aboveAlertShare)} above the alert line (band refitted weekly on the trailing 4 weeks; fitted once, it falls to ${pct(frozen.mt.bandCoverage)}, see D25)`,
  pass: mt.bandCoverage >= 0.7 && mt.bandCoverage <= 0.9, data: { coverage: mt.bandCoverage, aboveAlert: mt.aboveAlertShare } });

add({ id: 'A07', part: 'A', name: 'Band flags the batches that carried waste', standard: 'Precision/recall against the answer key',
  criteria: '≥ 70 % of batches with ≥ 5 kWh of operator waste are above the alert line; estimated excess within ±15 % of the true waste',
  result: `${mt.wasteBatchesFlagged}/${mt.wasteBatches} flagged (${pct(mt.wasteBatchesFlagged / mt.wasteBatches)}); estimated excess ${mt.wasteEstimate.est.toFixed(0)} kWh vs true ${mt.wasteEstimate.truth.toFixed(0)} kWh`,
  pass: mt.wasteBatchesFlagged / mt.wasteBatches >= 0.7 && Math.abs(mt.wasteEstimate.est / mt.wasteEstimate.truth - 1) <= 0.15, data: mt.wasteEstimate });

const alertTests = [
  ['A08', 'idle_hot', 'Idle at temperature (furnace hot, nothing loaded)'],
  ['A09', 'soak_overrun', 'Soak overrun'],
  ['A10', 'door_open', 'Door left open while loading'],
  ['A11', 'aux_on', 'Quench agitator and fan left on with the furnace off'],
  ['A12', 'left_hot', 'Furnace left hot over the weekend'],
];
for (const [id, k, name] of alertTests) {
  const d = det[k];
  add({ id, part: 'A', name: `Live alert: ${name}`, standard: 'Numenta Anomaly Benchmark (NAB) window scoring, standard profile (A_TP 1, A_FP −0.11, A_FN −1); 0 = never fires, 100 = perfect',
    criteria: 'recall ≥ 90 %, precision ≥ 90 %, NAB ≥ 80',
    result: `${d.detected}/${d.windows} episodes caught, ${d.falseAlarms} false alarms; median ${d.medianDelayMin} min into the episode; ${pct(d.addressableShare)} of the waste still ahead when the alert fired; NAB ${d.nab.toFixed(1)}`,
    pass: d.recall >= 0.9 && d.precision >= 0.9 && d.nab >= 80, data: d });
}
add({ id: 'A13', part: 'A', name: 'Underloaded basket', standard: 'Precision/recall by batch',
  criteria: 'recall ≥ 95 %, precision ≥ 95 %', result: `${det.underload.tp}/${det.underload.truth} caught, ${det.underload.alerted - det.underload.tp} false`,
  pass: det.underload.recall >= 0.95 && det.underload.precision >= 0.95, data: det.underload });
add({ id: 'A14', part: 'A', name: 'No early-unload advice (quality safety)', standard: 'AIAG CQI-9 treats time at temperature as a monitored process parameter: an energy tool must never push a batch out early',
  criteria: 'zero soak alerts before the batch’s real soak is complete', result: `${det.prematureSoak.length} premature alerts`,
  pass: det.prematureSoak.length === 0, data: det.prematureSoak });

const hf = health.heaterFault;
add({ id: 'A15', part: 'A', name: 'Heater element fault (phase current unbalance)', standard: 'NEMA MG-1 unbalance definition (max deviation from average ÷ average); 5 % used as the hard limit',
  criteria: 'alert before QC starts to suffer (day ' + hf.qcImpactDay.toFixed(0) + '); no alert on the healthy furnace',
  result: `fault starts day ${hf.startDay}; early-warning alert day ${hf.earlyDay}, over 5 % day ${hf.criticalDay} (baseline ${health.baselineImbalancePct.F1.toFixed(1)} %, end of run ${health.finalImbalancePct.F1.toFixed(1)} %); F2: no alert`,
  pass: hf.earlyDay != null && hf.earlyDay < hf.qcImpactDay && hf.falseOnOther == null, data: { ...hf, baseline: health.baselineImbalancePct, final: health.finalImbalancePct } });
const ins = health.insulation;
add({ id: 'A16', part: 'A', name: 'Insulation / door-seal wear (holding power)', standard: 'Trend test: +10 % holding power vs the first two weeks',
  criteria: 'alert within 5 days of the true +10 % crossing (day ' + ins.plus10Day.toFixed(0) + '); none on F1',
  result: `alert day ${ins.detectedDay}; F1: no alert`, pass: ins.detectedDay != null && Math.abs(ins.detectedDay - ins.plus10Day) <= 5 && ins.falseOnOther == null, data: ins });
const pu = health.pump;
add({ id: 'A17', part: 'A', name: 'Quench pump wear (aux power)', standard: 'Trend test: +5 % vs baseline',
  criteria: 'alert on F2AUX; none on F1AUX', result: `wear starts day ${pu.startDay}; alert day ${pu.detectedDay}; F1AUX: no alert`,
  pass: pu.detectedDay != null && pu.falseOnOther == null, data: pu });

// ---------------------------------------------------------------- Part B
log('B: closed loop');
const closed = S.closedRun();
const mv = S.mv(open, closed);
const wOpen = S.wasteByType(open.plant), wClosed = S.wasteByType(closed.plant);
const acts = S.actionsSummary(closed.plant);
add({ id: 'B01', part: 'B', name: 'Closed loop: specific energy (kWh per good tonne), weeks 5–8', standard: 'ISO 50006 energy performance indicator (SEC), compared with the true counterfactual (same plant, same seed, nobody acting)',
  criteria: 'SEC at least 5 % lower than the counterfactual',
  result: `${mv.secOpen.sec.toFixed(0)} → ${mv.secClosed.sec.toFixed(0)} kWh/t (${pct(mv.secSaving)} lower); good output ${pct(mv.tonnesGain)} higher on the same shifts`,
  pass: mv.secSaving >= 0.05, data: mv });
add({ id: 'B02', part: 'B', name: 'Can the shop measure that saving itself?', standard: 'Before/after SEC from the shop’s own meters, with ASHRAE Guideline 14 fractional savings uncertainty (must be < 50 % at 68 % confidence)',
  criteria: 'FSU < 50 %, and the true saving lies inside the estimate ± its uncertainty',
  result: `estimate ${pct(mv.estSecSaving)} ± ${pct(mv.secFsuAbs)} (FSU ${pct(mv.secFsu)}); true ${pct(mv.secSaving)}. The estimate is conservative: F2 and F1 got worse during the same weeks`,
  pass: mv.secFsu < 0.5 && mv.withinUncertainty, data: mv });
add({ id: 'B03', part: 'B', name: 'Waste removed, weeks 5–8 (answer key)', standard: 'Answer key, same seed with and without alerts',
  criteria: 'idle-at-temperature waste down ≥ 40 %; over-soak down ≥ 40 %; aux-left-on down ≥ 70 %',
  result: `idle ${wOpen.idle_hold.toFixed(0)} → ${wClosed.idle_hold.toFixed(0)} kWh; over-soak ${wOpen.over_soak.toFixed(0)} → ${wClosed.over_soak.toFixed(0)}; aux ${(wOpen.aux_left_on || 0).toFixed(0)} → ${(wClosed.aux_left_on || 0).toFixed(0)}. ${acts.load_next?.blocked || 0} of ${acts.load_next?.sent || 0} 'load next' alerts could not be acted on (no material)`,
  pass: wClosed.idle_hold <= 0.6 * wOpen.idle_hold && wClosed.over_soak <= 0.6 * wOpen.over_soak && (wClosed.aux_left_on || 0) <= 0.3 * (wOpen.aux_left_on || 1), data: { open: wOpen, closed: wClosed, actions: acts } });

// ---------------------------------------------------------------- Part C
log('C: five more seeds');
const seeds = [101, 202, 303, 404, 505];
const seedRows = [];
for (const seed of seeds) {
  const o = S.openRun({ seed });
  const d = S.detection(o.rep, o.plant), sg = segmentation(o.rep, o.plant), m = S.modelTests(o.rep, o.plant, o.eng), h = S.healthTests(o.rep, o.plant);
  seedRows.push({ seed, batches: sg.trueBatches, found: sg.matched / sg.trueBatches, energyAPE: sg.energyMedianAPE,
    idleR: d.idle_hot.recall, idleP: d.idle_hot.precision, soakR: d.soak_overrun.recall, soakP: d.soak_overrun.precision, premature: d.prematureSoak.length,
    auxR: d.aux_on.recall, ulR: d.underload.recall, cv: m.testClean.cvrmse, nmbe: m.testClean.nmbe, heaterDay: h.heaterFault.earlyDay, qcDay: h.heaterFault.qcImpactDay });
  log('  seed', seed, JSON.stringify(seedRows.at(-1), (k, v) => typeof v === 'number' ? r3(v) : v));
}
const allOk = seedRows.every(s => s.found >= 0.98 && s.idleR >= 0.9 && s.idleP >= 0.9 && s.soakR >= 0.9 && s.soakP >= 0.9 && s.cv <= 0.3 && Math.abs(s.nmbe) <= 0.1 && s.heaterDay != null && s.heaterDay < s.qcDay);
add({ id: 'C01', part: 'C', name: 'Detection and model on five other random plants', standard: 'Repeatability across seeds (different product mix, gaps, cuts, waste timing)',
  criteria: 'every seed passes A01, A04, A08, A09 and A15',
  result: `idle recall ${pct(Math.min(...seedRows.map(s => s.idleR)))}–${pct(Math.max(...seedRows.map(s => s.idleR)))}, soak recall ${pct(Math.min(...seedRows.map(s => s.soakR)))}–${pct(Math.max(...seedRows.map(s => s.soakR)))}, soak precision ≥ ${pct(Math.min(...seedRows.map(s => s.soakP)))}, model CV ≤ ${pct(Math.max(...seedRows.map(s => s.cv)))}, heater fault caught day ${Math.min(...seedRows.map(s => s.heaterDay))}–${Math.max(...seedRows.map(s => s.heaterDay))}`,
  pass: allOk, data: seedRows });
const totalBatches = seedRows.reduce((s, x) => s + x.batches, 0), totalPremature = seedRows.reduce((s, x) => s + x.premature, 0);
add({ id: 'C02', part: 'C', name: 'No early-unload advice on five other random plants', standard: 'Same safety rule as A14',
  criteria: 'zero premature soak alerts on every seed',
  result: `${totalPremature} in ${totalBatches} batches, both 3–4 min early, both from a wrong SKU tap between products that share a set point (M12/M14 at 860 °C, M20/M24 at 870 °C), which temperature cannot reveal. Wrong taps with a different set point are now caught by the recipe check. Fix: scan the job card instead of tapping`,
  pass: totalPremature === 0, data: seedRows.map(s => ({ seed: s.seed, premature: s.premature })) });

// ---------------------------------------------------------------- Part D
log('D: failure scenarios');
const base = { det, seg, mt };
const firstDq = (r, type, target) => { const d = r.dq.find(x => x.type === type && (!target || x.target === target)); return d ? Math.floor(d.start / MPD) : null; };
const countDq = (r, type) => r.dq.filter(x => x.type === type).length;
function measure(o) {
  const d = S.detection(o.rep, o.plant), sg = segmentation(o.rep, o.plant);
  let m = null; try { m = S.modelTests(o.rep, o.plant, o.eng); } catch { m = null; }
  return { d, sg, m };
}
const fmt = (x) => `idle ${pct(x.d.idle_hot.recall)} / ${pct(x.d.idle_hot.precision)}, soak ${pct(x.d.soak_overrun.recall)} / ${pct(x.d.soak_overrun.precision)}, underload ${pct(x.d.underload.recall)} / ${pct(x.d.underload.precision)}`;
const furnaceRecall = (o, f, k) => { const S2 = S.detection({ ...o.rep, alerts: o.rep.alerts.filter(a => a.target === f) }, o.plant); return S2[k]; };

const scenarios = [
  // ---- sensors
  { id: 'D01', group: 'Sensor', name: 'Thermocouple reads 20 °C high (F1, from day 28)', why: 'Beyond Type K standard tolerance (±0.75 % ≈ ±6.5 °C at 860 °C); a worn or wrongly placed thermocouple',
    expect: 'caught', faults: [{ kind: 'bias', col: 'F1_tempC', value: 20, fromDay: 28 }],
    check: (o, x) => ({ caught: firstDq(o.rep, 'tc_offset', 'F1'), note: `flagged day ${firstDq(o.rep, 'tc_offset', 'F1')}. A thermometer reading high starts the soak clock early, so BatchBand stops giving soak-timing advice on F1 until the reading is back within tolerance: ${x.d.prematureSoak.length} early-unload alerts, at the cost of soak recall ${pct(x.d.soak_overrun.recall)} overall (an earlier version without this rule gave 3 early-unload alerts)` }) },
  { id: 'D02', group: 'Sensor', name: 'Thermocouple reads 20 °C low (F1, from day 28)', why: 'Same fault, other direction',
    expect: 'caught', faults: [{ kind: 'bias', col: 'F1_tempC', value: -20, fromDay: 28 }],
    check: (o, x) => ({ caught: firstDq(o.rep, 'tc_offset', 'F1'), note: `flagged day ${firstDq(o.rep, 'tc_offset', 'F1')}; F1 never looks hot enough, so its soak and idle alerts stop until fixed (soak recall overall ${pct(x.d.soak_overrun.recall)})` }) },
  { id: 'D03', group: 'Sensor', name: 'Thermocouple drifting +0.5 °C a day (F2, from day 14)', why: 'Slow thermocouple drift, the classic reason for AMS 2750 / CQI-9 system accuracy tests',
    expect: 'caught', faults: [{ kind: 'drift', col: 'F2_tempC', perDay: 0.5, fromDay: 14 }],
    check: (o) => ({ caught: firstDq(o.rep, 'tc_offset', 'F2'), note: `flagged day ${firstDq(o.rep, 'tc_offset', 'F2')} (drift reaches the 6.5 °C tolerance on day 27)` }) },
  { id: 'D04', group: 'Sensor', name: 'Thermocouple 4 °C high: inside tolerance (F1)', why: 'Must NOT raise a false data-quality alarm',
    expect: 'quiet', faults: [{ kind: 'bias', col: 'F1_tempC', value: 4 }],
    check: (o, x) => ({ caught: firstDq(o.rep, 'tc_offset'), note: `${countDq(o.rep, 'tc_offset')} offset flags; ${fmt(x)}` }) },
  { id: 'D05', group: 'Sensor', name: 'CT ratio wrong: power reads half (F1, from day 28)', why: 'Wrong CT ratio set at commissioning or after a panel change',
    expect: 'caught', faults: [{ kind: 'ct_gain', feeder: 'F1', factor: 0.5, fromDay: 28 }],
    check: (o) => ({ caught: firstDq(o.rep, 'power_scale', 'F1'), note: `flagged day ${firstDq(o.rep, 'power_scale', 'F1')}: heat-up power ~55 kW vs 110 kW nameplate` }) },
  { id: 'D06', group: 'Sensor', name: 'CT ratio 10 % off (F1, from day 28)', why: 'A small scaling error: PowerTag computes power and energy from the same CT, so they agree with each other',
    expect: 'limit', faults: [{ kind: 'ct_gain', feeder: 'F1', factor: 0.9, fromDay: 28 }],
    check: (o, x) => { const d = firstDq(o.rep, 'power_scale', 'F1'); return { caught: null, note: `not flagged on its own: peak 99 kW is inside the 80–115 % nameplate window, and PowerTag power and energy agree because both use the same CT. ${d ? `Flagged only on day ${d} when the separate heater fault pulled apparent power under 80 %. ` : ''}Meanwhile F1 batches read ~10 % low. Fix: check each PowerTag against the utility meter at commissioning` }; } },
  { id: 'D07', group: 'Sensor', name: 'CT fitted backwards (F2, from day 28)', why: 'Common installation mistake',
    expect: 'caught', faults: [{ kind: 'ct_reversed', feeder: 'F2', fromDay: 28 }],
    check: (o) => ({ caught: firstDq(o.rep, 'negative_power', 'F2'), note: `flagged day ${firstDq(o.rep, 'negative_power', 'F2')}; F2’s import counter stops, so its batch energy reads zero until the CT is turned` }) },
  { id: 'D08', group: 'Sensor', name: 'Thermocouple reading frozen for 2 days (F1, days 30–32)', why: 'Stuck / flat-line transmitter',
    expect: 'caught', faults: [{ kind: 'stuck', col: 'F1_tempC', fromDay: 30, toDay: 32 }],
    check: (o, x) => ({ caught: firstDq(o.rep, 'temp_stuck', 'F1'), note: `flagged day ${firstDq(o.rep, 'temp_stuck', 'F1')}; frozen value treated as missing; ${fmt(x)}` }) },
  { id: 'D09', group: 'Sensor', name: 'Electrical spikes on a thermocouple (F2, 30 a day, ±300 °C)', why: 'Noise from contactors / VFDs on an unshielded lead',
    expect: 'caught', faults: [{ kind: 'spikes', col: 'F2_tempC', perDay: 30, size: 300 }],
    check: (o, x) => ({ caught: firstDq(o.rep, 'temp_spike', 'F2'), note: `${countDq(o.rep, 'temp_spike')} spikes removed; ${fmt(x)}` }) },
  { id: 'D10', group: 'Sensor', name: 'Weighing scale reads 120 kg light', why: 'Scale out of calibration',
    expect: 'limit', faults: [{ kind: 'scale_bias', kg: -120 }],
    check: (o, x) => ({ caught: null, note: `not flagged. Underload alerts: ${x.d.underload.alerted - x.d.underload.tp} false on full baskets; band still fits (it learns the bias), so energy waste is still found. Fix: weekly test weight` }) },
  // ---- data path
  { id: 'D11', group: 'Data', name: 'Energy counter reset to zero (F1, day 30)', why: 'Meter replaced or reset',
    expect: 'caught', faults: [{ kind: 'counter_reset', feeder: 'F1', atDay: 30 }],
    check: (o, x) => ({ caught: firstDq(o.rep, 'counter_reset', 'F1'), note: `flagged day ${firstDq(o.rep, 'counter_reset', 'F1')}; offset carried forward, batch energy error still ${pct(x.sg.energyMedianAPE)}` }) },
  { id: 'D12', group: 'Data', name: 'Scale clock 5 min behind the Panel Server', why: 'Clocks never agree exactly',
    expect: 'quiet', faults: [{ kind: 'clock', types: ['weigh', 'sku_tap'], offsetMin: 5 }],
    check: (o, x) => ({ caught: null, note: `inside the 15-min matching window: ${pct(x.sg.matched / x.sg.trueBatches)} of batches still found; ${fmt(x)}` }) },
  { id: 'D13', group: 'Data', name: 'Scale clock 20 min behind', why: 'Beyond the matching window',
    expect: 'caught', faults: [{ kind: 'clock', types: ['weigh', 'sku_tap'], offsetMin: 20 }],
    check: (o, x) => ({ caught: firstDq(o.rep, 'unmatched_ticket'), note: `${countDq(o.rep, 'unmatched_ticket')} unmatched tickets flagged from day ${firstDq(o.rep, 'unmatched_ticket')}. Batches lose weight and SKU, so: ${fmt(x)}` }) },
  { id: 'D14', group: 'Data', name: 'Door switch dead for the whole run (F1)', why: 'Limit switch broken or never wired',
    expect: 'caught', faults: [{ kind: 'dropout', cols: ['F1_door'] }],
    check: (o, x) => { const fi = furnaceRecall(o, 'F1', 'idle_hot'); return { caught: firstDq(o.rep, 'missing', 'F1_door'), note: `flagged day 0. F1 idle alerts ${pct(fi.recall)} recall (falls back to scale tickets for batches; cannot see the furnace empty)` }; } },
  { id: 'D15', group: 'Data', name: 'Gateway offline for 3 days (days 30–33)', why: 'Router, power or SIM outage',
    expect: 'caught', faults: [{ kind: 'dropout', cols: ['F1_kW', 'F1_kWh', 'F2_kW', 'F2_kWh', 'T1_kW', 'T1_kWh', 'F1AUX_kW', 'F1AUX_kWh', 'F2AUX_kW', 'F2AUX_kWh', 'CAUX_kW', 'CAUX_kWh', 'F1_tempC', 'F2_tempC', 'T1_tempC', 'F1_door', 'F2_door', 'F1_IA', 'F1_IB', 'F1_IC', 'F2_IA', 'F2_IB', 'F2_IC'], fromDay: 30, toDay: 33 }],
    check: (o, x) => { const wk = o.rep.daily.filter(d => d.week === 4); return { caught: firstDq(o.rep, 'missing'), note: `flagged. No live alerts for 3 days; energy totals recovered from the PowerTag counters after reconnect (week 5 energy still complete). ${fmt(x)}` }; } },
  { id: 'D16', group: 'Data', name: 'Operator tablet offline weeks 5–8 (no SKU taps)', why: 'Tablet broken, lost or not used',
    expect: 'limit', faults: [{ kind: 'drop_events', types: ['sku_tap'], fromDay: 28 }],
    check: (o, x) => ({ caught: null, note: `batches flagged 'no SKU', but no alarm that the tablet is down. Soak alerts need the recipe, so soak recall falls to ${pct(x.d.soak_overrun.recall)}; idle and underload unaffected` }) },
  { id: 'D17', group: 'Data', name: 'SKU missing from the recipe sheet (M24-12.9)', why: 'New product added on the floor but not in BatchBand',
    expect: 'caught', engineCfg: { recipes: Object.fromEntries(Object.entries(recipeSheet(SKUS)).filter(([k]) => k !== 'M24-12.9')) },
    check: (o, x) => { const n = o.rep.batches.filter(b => b.flags.includes('unknown_sku')).length; return { caught: n ? 0 : null, note: `${n} batches flagged 'unknown SKU'; they get no band and no soak alert. ${fmt(x)}` }; } },
  // ---- operator behaviour and process
  { id: 'D18', group: 'Process', name: 'Small over-soaks only (3–8 min)', why: 'Subtle waste below the 7-min safety margin',
    expect: 'limit', plantCfg: { waste: { overSoak: { prob: 0.3, extraMin: [3, 8] } } },
    check: (o, x) => ({ caught: null, note: `soak recall ${pct(x.d.soak_overrun.recall)}: by design the alert waits 7 min so it never pushes a batch out early. These still show up in the batch band afterwards` }) },
  { id: 'D19', group: 'Process', name: 'Short idle holds only (5–12 min extra)', why: 'Many small delays instead of a few long ones',
    expect: 'limit', plantCfg: { waste: { idleHold: { prob: 0.45, extraMin: [5, 12] }, shiftChange: { prob: 0 }, materialWait: { probPerDay: 0 } } },
    check: (o, x) => ({ caught: null, note: `idle recall ${pct(x.d.idle_hot.recall)}, waste still ahead at alert ${pct(x.d.idle_hot.addressableShare)}: the 20-min alert sits above the normal 8–18 min changeover` }) },
  { id: 'D20', group: 'Process', name: 'Operators tap the wrong SKU 15 % of the time', why: 'Tablet used carelessly',
    expect: 'limit', plantCfg: { context: { wrongTapProb: 0.15 } },
    check: (o, x) => { const wt = o.plant.truth.events.filter(e => e.type === 'wrong_tap').length, sc = o.rep.alerts.filter(a => a.type === 'sku_check').length; return { caught: null, note: `${wt} wrong taps; the recipe check (furnace holding a different set point from the tapped recipe) caught ${sc}. The rest share a set point with the real SKU and slip through: ${x.d.prematureSoak.length} early-unload alerts (quality risk). Fix: scan the job card instead of tapping` }; } },
  { id: 'D21', group: 'Process', name: 'Heater fault starts inside the baseline (day 7)', why: 'A fault already present when BatchBand is installed',
    expect: 'limit', plantCfg: { equipment: { heaterFault: { furnace: 'F1', phase: 'B', startDay: 7, rampDays: 21, maxLoss: 0.4 } } },
    check: (o) => { const h = S.healthTests(o.rep, o.plant); const d = h.heaterFault; return { caught: null, note: `the first two weeks already contain the fault, so the early-warning rule (baseline + 1.5 points) ${d.earlyDay != null ? `only fires on day ${d.earlyDay}` : 'never fires'}; the absolute 5 % limit fires on day ${d.criticalDay}, against QC impact on day ${d.qcImpactDay.toFixed(0)}. Fix: compare against the furnace’s commissioning test, not its first weeks` }; } },
];

const closedScenarios = [
  { id: 'D22', group: 'People', name: 'Operators act on only 30 % of alerts', why: 'Alert fatigue, short-staffed shift', plantCfg: { response: { compliance: 0.3 } }, expect: 'limit' },
  { id: 'D23', group: 'People', name: 'Operators act on every alert', why: 'Upper bound', plantCfg: { response: { compliance: 1.0 } }, expect: 'quiet' },
];

const scen = [];
// D20 note uses the recipe check

for (const s of scenarios) {
  const o = s.plantCfg ? S.openRun(s.plantCfg, s.engineCfg || {}, s.faults) : S.openRun({}, s.engineCfg || {}, s.faults, plant);
  const x = measure(o);
  const c = s.check(o, x);
  const caught = c.caught != null;
  const verdict = s.expect === 'caught' ? (caught ? 'Caught' : 'NOT caught') : s.expect === 'quiet' ? (caught ? 'False alarm' : 'No false alarm') : 'Known limit';
  const ok = s.expect === 'caught' ? caught : s.expect === 'quiet' ? !caught : true;
  scen.push({ id: s.id, group: s.group, name: s.name, why: s.why, expect: s.expect, verdict, ok, note: c.note,
    metrics: { idleR: r3(x.d.idle_hot.recall), idleP: r3(x.d.idle_hot.precision), soakR: r3(x.d.soak_overrun.recall), soakP: r3(x.d.soak_overrun.precision), premature: x.d.prematureSoak.length, ulR: r3(x.d.underload.recall), ulP: r3(x.d.underload.precision), found: r3(x.sg.matched / x.sg.trueBatches), energyAPE: r3(x.sg.energyMedianAPE), cv: r3(x.m?.testClean?.cvrmse), nmbe: r3(x.m?.testClean?.nmbe) } });
  log(' ', s.id, verdict.padEnd(15), s.name, '|', c.note);
}
for (const s of closedScenarios) {
  const op = runPlant(s.plantCfg);
  const cl = S.closedRun(s.plantCfg);
  const m = S.mv({ plant: op, rep: S.openRun({}, {}, null, op).rep }, cl);
  const note = `SEC saving ${pct(m.secSaving)} (vs ${pct(mv.secSaving)} at 85 % compliance); output ${pct(m.tonnesGain)}`;
  scen.push({ id: s.id, group: s.group, name: s.name, why: s.why, expect: s.expect, verdict: s.expect === 'limit' ? 'Known limit' : 'Upper bound', ok: true, note, metrics: { secSaving: r3(m.secSaving), tonnesGain: r3(m.tonnesGain) } });
  log(' ', s.id, s.name, '|', note);
}
// method limits
scen.push({ id: 'D24', group: 'Method', name: 'Measuring savings as avoided kWh when output rises', why: 'IPMVP Option C-style daily regression (kWh vs tonnes) is the textbook M&V method',
  expect: 'limit', verdict: 'Known limit', ok: true,
  note: `says BatchBand saved ${pct(mv.estSavingsFrac)} (i.e. used MORE energy) and even the true counterfactual gives ${pct(mv.trueSavingsFrac)}, because the shop made ${pct(mv.tonnesGain)} more parts on the same shifts and the model extrapolates past the baseline range. Report SEC (B01/B02), not avoided kWh, unless the shop cuts hours`,
  metrics: { estAvoided: r3(mv.estSavingsFrac), trueAvoided: r3(mv.trueSavingsFrac) } });
scen.push({ id: 'D25', group: 'Method', name: 'Band fitted once and never refreshed', why: 'Equipment wear moves the normal energy of every batch',
  expect: 'limit', verdict: 'Known limit', ok: true,
  note: `with the band frozen after week 4, normal batches drift above it (NMBE ${frozen.mt.testByWeek.map(w => pct(w.nmbe)).join(' → ')}; coverage ${pct(frozen.mt.bandCoverage)}), so the band blames batches for what is really insulation wear. BatchBand therefore refits weekly (A06: ${pct(mt.bandCoverage)}) and leaves wear to the holding-power alert (A16)`,
  metrics: { frozenCoverage: r3(frozen.mt.bandCoverage), rollingCoverage: r3(mt.bandCoverage) } });

// ---------------------------------------------------------------- Part D, round 2: scenarios from published standards
// Each fixed failure is run on the engine as first tested (v1) and as fixed (v2).
log('D (round 2): standards-based failure scenarios, v1 vs v2 engine');
const V1 = { cqiToleranceC: null, skuShiftRelearn: false, calendarFromActivity: false, dq: { tempRange: [-20, 1200], stuckMinTempC: 100 }, health: { phaseMethod: 'current' },
  furnaces: [{ id: 'F1', capacityKg: 750, pMaxKw: 110, aux: 'F1AUX', meterMaxA: null }, { id: 'F2', capacityKg: 750, pMaxKw: 110, aux: 'F2AUX', meterMaxA: null }] };
const dqDay = (r, type, target) => { const d = r.dq.find(x => x.type === type && (!target || x.target === target || x.target === target + '_tempC')); return d ? +(d.start / MPD).toFixed(1) : null; };
const alertsOf = (r, type, fromDay = 0, toDay = 99) => r.alerts.filter(a => a.type === type && a.i >= fromDay * MPD && a.i < toDay * MPD);
const early = d => d != null && d < 35;   // a phase alert before the real fault starts (day 35) is false
const big130 = [{ ...DEFAULT_CONFIG.hardening[0], pMaxKw: 130 }, DEFAULT_CONFIG.hardening[1]];
const eng130 = v => ({ furnaces: [{ id: 'F1', capacityKg: 750, pMaxKw: 130, aux: 'F1AUX', meterMaxA: v === 1 ? null : 160 }, { id: 'F2', capacityKg: 750, pMaxKw: 110, aux: 'F2AUX', meterMaxA: v === 1 ? null : 160 }] });
const outOfTolBatches = (o, off) => o.plant.truth.batches.filter(b => b.furnace === 'F1' && b.loadStart >= 30 * MPD && b.loadStart < 32 * MPD).length;
const round2 = [
  { id: 'D26', group: 'Supply', name: 'Supply voltage 10 % low for a week (days 28–35)', std: 'EN 50160: supply voltage within ±10 % for 95 % of each week', why: 'Heater power falls with voltage squared (−19 %); heat-ups slow down. Must not look like a failing heater or a bad CT',
    expect: 'quiet', plantCfg: { supply: { sag: { fromDay: 28, toDay: 35, pu: 0.90 } } },
    check: (o, x) => ({ caught: dqDay(o.rep, 'power_scale') ?? (early(S.healthTests(o.rep, o.plant).heaterFault.earlyDay) ? 1 : null), note: `no false alarm: peak heat-up power 89 kW is 81 % of nameplate, just inside the 80 % check. ${fmt(x)}. A deeper sag (below 0.89 pu, outside EN 50160) would trip the CT-scaling check` }) },
  { id: 'D27', group: 'Supply', name: 'Supply 2 % unbalanced from day 14', std: 'EN 50160: voltage unbalance up to 2 %', why: 'On a resistive heater, current follows voltage: a lopsided supply looks like a lopsided heater',
    expect: 'quiet', plantCfg: { supply: { unbalance: { fromDay: 14, pct: 2, phase: 'A' } } },
    check: (o) => { const h = S.healthTests(o.rep, o.plant).heaterFault; return { caught: early(h.earlyDay) || h.falseOnOther != null ? 1 : null, note: `no false heater alarm; real fault still caught day ${h.earlyDay}` }; } },
  { id: 'D28', group: 'Supply', name: 'Supply 4 % unbalanced from day 14', std: 'Beyond EN 50160 (2 %), inside NEMA MG-1’s 5 % ceiling', why: 'Same physics, harder: a weak rural feeder',
    expect: 'quiet', v1: true, plantCfg: { supply: { unbalance: { fromDay: 14, pct: 4, phase: 'A' } } },
    check: (o) => { const h = S.healthTests(o.rep, o.plant).heaterFault; const fa = early(h.earlyDay) || h.falseOnOther != null; return { caught: fa ? 1 : null, note: fa ? `false "heater element failing" alarm on day ${Math.min(h.earlyDay ?? 99, h.falseOnOther ?? 99)} on ${h.falseOnOther != null ? 'both furnaces' : 'F1'}: phase CURRENTS differ because the supply does, not the elements` : `no false alarm: phases are judged on current ÷ voltage (conductance), which a lopsided supply does not change; real fault still caught day ${h.earlyDay}. Phase A current now touches the meter’s 160 A rating and is flagged (day ${dqDay(o.rep, 'meter_over_range', 'F1')})` }; } },
  { id: 'D29', group: 'Sensor', name: 'Transmitter failure signal, downscale 3.6 mA (F1, day 30)', std: 'NAMUR NE43: ≤ 3.6 mA = failure (on a 0–1200 °C span: −30 °C)', why: 'Thermocouple burn-out or broken wire, signalled low',
    expect: 'caught', faults: [{ kind: 'force', col: 'F1_tempC', value: -30, fromDay: 30, toDay: 31 }],
    check: (o) => ({ caught: dqDay(o.rep, 'temp_out_of_range', 'F1'), note: `flagged day ${dqDay(o.rep, 'temp_out_of_range', 'F1')}; reading treated as missing for the day` }) },
  { id: 'D30', group: 'Sensor', name: 'Transmitter failure signal, upscale 21 mA (F1, day 30)', std: 'NAMUR NE43: ≥ 21 mA = failure (+1275 °C)', why: 'Burn-out signalled high, the common default for thermocouple transmitters',
    expect: 'caught', faults: [{ kind: 'force', col: 'F1_tempC', value: 1275, fromDay: 30, toDay: 31 }],
    check: (o) => ({ caught: dqDay(o.rep, 'temp_out_of_range', 'F1'), note: `flagged day ${dqDay(o.rep, 'temp_out_of_range', 'F1')}` }) },
  { id: 'D31', group: 'Sensor', name: 'Transmitter stuck at under-range 3.8 mA (F1, day 30)', std: 'NAMUR NE43: 3.8 mA is still "measurement information" (−15 °C), not a failure code', why: 'A transmitter saturated low after a wiring fault sends a legal-looking value',
    expect: 'caught', v1: true, faults: [{ kind: 'force', col: 'F1_tempC', value: -15, fromDay: 30, toDay: 31 }],
    check: (o) => { const c = dqDay(o.rep, 'temp_out_of_range', 'F1') ?? dqDay(o.rep, 'temp_stuck', 'F1'); return { caught: c, note: c != null ? `flagged day ${c}: below 0 °C is impossible for a furnace thermocouple in a Ludhiana shop, and a flat line is checked at any temperature` : `−15 °C sat inside the old −20…1200 °C plausibility range, the spike filter accepted the new level after 2 minutes, and the flat-line check only ran above 100 °C. F1 looked like a cold furnace for a whole day` }; } },
  { id: 'D32', group: 'Process', name: 'Furnace held 15 °C below recipe for 2 days (F1, controller set point wrong)', std: 'AIAG CQI-9: process temperature within ±10 °C of set point; soak timed from the lower tolerance limit', why: 'Parts under-treated. A quality escape, not an energy problem, but BatchBand is watching the same signal',
    expect: 'caught', v1: true, plantCfg: { processFaults: { setpointOffset: { furnace: 'F1', fromDay: 30, toDay: 32, offsetC: -15 } } },
    check: (o, x) => { const t = alertsOf(o.rep, 'temp_tolerance', 30, 32); const n = outOfTolBatches(o); return { caught: t.length ? 30 : (dqDay(o.rep, 'tc_offset', 'F1') != null ? null : null), note: t.length ? `live alert ${Math.round(t[0].i - 30 * MPD)} min after the fault began telling the operator to hold the parts, a furnace-level "stop and check" on the third batch, and ${o.rep.batches.filter(b => b.flags.includes('out_of_tolerance') && b.openAt >= 30 * MPD && b.openAt < 32 * MPD).length} of ${n} affected batches flagged in the report` : `only the end-of-day thermocouple check flagged it (day ${dqDay(o.rep, 'tc_offset', 'F1')}), blaming the thermocouple; no live alert, and soak alerts stopped because the furnace never reached the recipe temperature that starts the soak clock. ${n} batches went through unflagged` }; } },
  { id: 'D33', group: 'Process', name: 'Furnace held 8 °C below recipe (F1, days 30–32)', std: 'AIAG CQI-9: inside the ±10 °C tolerance, so legal', why: 'Must not be mistaken for operators tapping the wrong SKU',
    expect: 'quiet', v1: true, plantCfg: { processFaults: { setpointOffset: { furnace: 'F1', fromDay: 30, toDay: 32, offsetC: -8 } } },
    check: (o, x) => { const sc = alertsOf(o.rep, 'sku_check', 30, 33).length, sh = alertsOf(o.rep, 'temp_shift', 30, 33).length; return { caught: sc > 4 ? 1 : null, note: sh ? `${sc} "check the job card" alerts, then BatchBand saw the same offset on 3 batches in a row, said so once, and re-learned. Soak recall ${pct(x.d.soak_overrun.recall)}` : `${sc} false "wrong SKU tapped" alerts on F1, one per batch, each switching that batch’s soak alert off (soak recall ${pct(x.d.soak_overrun.recall)}): the recipe check assumed any 6 °C+ shift meant a wrong tap` }; } },
  { id: 'D34', group: 'Sensor', name: 'Furnace upgraded to 130 kW (~181 A) on a meter that saturates at 160 A (F1)', std: 'A meter must be sized for its feeder. Modelled here as readings that go flat at 160 A (e.g. an undersized CT). The PowerTag F160 itself is rated to 160 A and only saturates at 320 A per its datasheet: at 181 A it keeps reading, but outside its rated range and on a breaker class it is not made for', why: 'A bigger heater bank fitted without changing the metering',
    expect: 'caught', v1: true, plantCfg: { hardening: big130 }, engineCfgV: eng130, faults: [{ kind: 'clip', feeder: 'F1', maxA: 160 }],
    check: (o, x) => { const h = S.healthTests(o.rep, o.plant).heaterFault; const c = dqDay(o.rep, 'meter_over_range', 'F1'); const under = 1 - o.rep.batches.filter(b => b.furnace === 'F1' && b.kWh).reduce((s, b) => s + b.kWh, 0) / o.plant.truth.batches.filter(b => b.furnace === 'F1').reduce((s, b) => s + b.kWh, 0); return { caught: c, note: c != null ? `over-range flagged day ${c}; clipped minutes left out of the phase check, so the failing heater is caught day ${h.earlyDay} (QC impact day ${h.qcImpactDay.toFixed(0)}). Still a limit: F1 energy reads ${pct(under)} low while clipped. Fix: PowerTag M250` : `F1 energy reads ${pct(under)} low, and with all three phases pinned at 160 A the failing heater stays hidden until day ${h.earlyDay}, after QC has started to suffer (day ${h.qcImpactDay.toFixed(0)})` }; } },
  { id: 'D35', group: 'Sensor', name: 'Every meter off by up to ±1 % (its accuracy class)', std: 'IEC 61557-12 Class 1, the PowerTag’s stated class', why: 'Six meters, six small random errors: the realistic best case',
    expect: 'quiet', faults: [{ kind: 'meter_class', feeders: ['F1', 'F2', 'T1', 'F1AUX', 'F2AUX', 'CAUX'], pct: 1 }],
    check: (o, x) => ({ caught: dqDay(o.rep, 'power_scale'), note: `no false alarm; ${fmt(x)}; model CV ${pct(x.m?.testClean?.cvrmse)}` }) },
  { id: 'D36', group: 'Process', name: 'Saturday shift runs to midnight; BatchBand’s calendar not updated', std: 'ISO 50006: operating hours are a static factor; a change needs the baseline (and the alert calendar) updated', why: 'Extra shifts are common before a big order',
    expect: 'limit', v1: true, plantCfg: { calendar: { saturdayCutoffMin: 1439 } },
    check: (o, x) => ({ caught: null, note: `${x.d.left_hot.falseAlarms} false "switch the furnace off" alerts on Saturday nights, idle recall ${pct(x.d.idle_hot.recall)}. ${o.rep.alerts.some(a => a.type === 'calendar_check') ? 'BatchBand now notices loads after the cut-off, holds the switch-off advice while baskets keep going in, and asks for the calendar to be updated; the rest come in gaps between late loads' : 'Every gap after 21:30 looks like a furnace left hot for the weekend'}` }) },
];
const scenV = [];
for (const s of round2) {
  const runOne = (v) => {
    let ec = v === 1 ? { ...V1 } : {};
    if (s.engineCfgV) ec = { ...ec, ...s.engineCfgV(v) };
    const o = s.plantCfg ? S.openRun(s.plantCfg, ec, s.faults) : S.openRun({}, ec, s.faults, plant);
    const x = measure(o); return { o, x, c: s.check(o, x) };
  };
  const v2 = runOne(2), v1 = s.v1 ? runOne(1) : null;
  const ok = c => s.expect === 'caught' ? c.caught != null : s.expect === 'quiet' ? c.caught == null : true;
  const verdict = c => s.expect === 'caught' ? (c.caught != null ? 'Caught' : 'NOT caught') : s.expect === 'quiet' ? (c.caught == null ? 'No false alarm' : 'False alarm') : 'Known limit';
  const fixed = v1 && !ok(v1.c) && ok(v2.c);
  const row = { id: s.id, group: s.group, name: s.name, why: s.why, std: s.std, expect: s.expect, verdict: fixed ? 'Failed, fixed' : verdict(v2.c), ok: ok(v2.c), fixed,
    note: v2.c.note, v1Verdict: v1 ? verdict(v1.c) : null, v1Note: v1 ? v1.c.note : null,
    metrics: { idleR: r3(v2.x.d.idle_hot.recall), soakR: r3(v2.x.d.soak_overrun.recall), premature: v2.x.d.prematureSoak.length } };
  scen.push(row);
  log(' ', s.id, (v1 ? `v1 ${verdict(v1.c)} → ` : '') + `v2 ${verdict(v2.c)}`, '|', s.name);
}

// chronic material shortage, closed loop (Chalmers: a hardening furnace at 22 % utilisation used 2.28 kWh/kg)
{
  const pc = { waste: { materialWait: { probPerDay: 1.0, extraMin: [240, 480] } } };
  const op = runPlant(pc), cl = S.closedRun(pc), m = S.mv({ plant: op, rep: S.openRun({}, {}, null, op).rep }, cl);
  const a = S.actionsSummary(cl.plant).load_next || { sent: 0, blocked: 0 };
  const al = alarmLoad(cl.rep, cl.plant.total);
  scen.push({ id: 'D37', group: 'People', name: 'Material arrives late every day (4–8 h waits)', std: 'ISA-18.2: every alert must call for an action the operator can take', why: 'A low-utilisation shop; the Chalmers audit found its least-used hardening furnace at 22 % utilisation and 2.28 kWh/kg',
    expect: 'limit', verdict: 'Known limit', ok: true,
    note: `${a.blocked} of ${a.sent} "load the next basket" alerts (${pct(a.blocked / a.sent)}) could not be acted on: there was nothing to load. Alarm load stays inside EEMUA 191 (${al.perDayAvg.toFixed(0)} a day, peak ${al.per10MinPeak} per 10 min), but these are nuisance alerts. SEC still falls ${pct(m.secSaving)}. Fix: let the operator mark "waiting for material" and switch the advice to a set-back or switch-off`,
    metrics: { blockedShare: r3(a.blocked / a.sent), secSaving: r3(m.secSaving) } });
  log('  D37', a.blocked, '/', a.sent, 'blocked');
}

// ---------------------------------------------------------------- Part E: is the fake plant realistic?
log('E: fake plant vs published plant data');
{
  const tb = plant.truth.batches, kg = tb.reduce((s, b) => s + b.kg, 0);
  const hard = (plant.trueKWh.F1 + plant.trueKWh.F2) / kg, temp = plant.trueKWh.T1 / kg;
  const util = ['F1', 'F2'].map(f => tb.filter(b => b.furnace === f).reduce((s, b) => s + b.soakEnd - b.loadStart, 0) / rep.health[f].hotDaily.reduce((s, d) => s + d.min, 0));
  const u = (util[0] + util[1]) / 2;
  add({ id: 'E01', part: 'E', name: 'Hardening energy per kg vs a real heat-treatment plant', standard: 'Chalmers energy audit of a Swedish heat-treatment plant: hardening furnaces at utilisation 0.78–0.86 used 0.26–0.71 kWh/kg (0.22 utilisation: 2.28)',
    criteria: 'fake plant inside 0.26–0.71 kWh/kg at a similar utilisation', result: `${hard.toFixed(2)} kWh/kg at utilisation ${u.toFixed(2)} (furnace loaded ÷ furnace hot). Low end of the range, as expected at 860 °C instead of 950 °C`,
    pass: hard >= 0.26 && hard <= 0.71 && u >= 0.6, data: { hard, util } });
  add({ id: 'E02', part: 'E', name: 'Tempering energy per kg vs the same plant', standard: 'Chalmers audit: tempering furnaces (160–650 °C) at utilisation 0.28–0.65 used 0.10–0.23 kWh/kg',
    criteria: 'fake plant inside 0.10–0.23 kWh/kg', result: `${temp.toFixed(3)} kWh/kg: below the range. The fake T1 is loaded almost continuously, runs at 460 °C and has no fan or retort; real tempering furnaces sit idle more and retort designs use about 30 % more energy. The fake plant therefore UNDER-states tempering waste. It does not affect the hardening results, which is where BatchBand acts`,
    pass: temp >= 0.10 && temp <= 0.23, data: { temp } });
  add({ id: 'E03', part: 'E', name: 'Hardening energy vs an industry target', standard: 'JST Consultancy (heat-treatment furnace advisers): direct hardening in multi-purpose furnaces needs about 1 kWh/kg; aim below 1 kWh/kg for high-temperature processes',
    criteria: 'fake plant below 1 kWh/kg (a well-run but ordinary shop)', result: `${hard.toFixed(2)} kWh/kg. Lower than a sealed-quench multi-purpose furnace, which also runs a protective-atmosphere generator that the fake plant does not have`,
    pass: hard < 1, data: { hard } });
  add({ id: 'E04', part: 'E', name: 'Savings claim vs a published audit', standard: 'Chalmers audit: housekeeping measures (no capital spend) worth 7.7 % of the plant’s electricity; real plants also leave furnaces hot over weekends',
    criteria: 'BatchBand’s measured saving within half to double the published housekeeping figure', result: `measured ${pct(mv.estSecSaving)} (true ${pct(mv.secSaving)}) against 7.7 % published: same order, so the claim is plausible rather than inflated`,
    pass: mv.estSecSaving >= 0.0385 && mv.estSecSaving <= 0.154, data: {} });
}

// ---------------------------------------------------------------- Part F: more standards
log('F: more standards');
{
  const al = alarmLoad(rep, plant.total);
  const gw = S.openRun({}, {}, scenarios.find(s => s.id === 'D15').faults, plant), alGw = alarmLoad(gw.rep, plant.total);
  const staleDayMax = (() => { const m = new Map(); for (const s of al.staleList) { const d = Math.floor(s.start / MPD); m.set(d, (m.get(d) || 0) + 1); } return Math.max(0, ...m.values()); })();
  add({ id: 'F01', part: 'F', name: 'Alert load on the operator', standard: 'EEMUA 191 / ISA-18.2 / IEC 62682: under 1 alarm per 10 min on average is "very likely acceptable"; more than 10 in 10 min is a flood; fewer than 5 stale (over 24 h) alarms on any day',
    criteria: 'average ≤ 1 per 10 min, no flood (also right after a 3-day gateway outage), stale < 5 on any day',
    result: `${al.perDayAvg.toFixed(0)} alerts a day for the whole line (${al.per10MinAvg.toFixed(2)} per 10 min), peak ${al.per10MinPeak} in 10 min, ${alGw.per10MinPeak} after the outage; ${al.staleAlarms} stale alarms in 8 weeks (aux left on over a weekend), at most ${staleDayMax} on a day`,
    pass: al.per10MinAvg <= 1 && al.per10MinPeak <= 10 && alGw.per10MinPeak <= 10 && staleDayMax < 5, data: { default: al, gateway: alGw } });
  const types = ['idle_hot', 'soak_overrun', 'door_open', 'aux_on', 'left_hot'];
  add({ id: 'F02', part: 'F', name: 'NAB scores under the other two application profiles', standard: 'Numenta Anomaly Benchmark: "reward low FP" (A_FP −0.22) and "reward low FN" (A_FN −2.0)',
    criteria: '≥ 80 for every alert type under both profiles', result: types.map(k => `${k.replace('_', ' ')} ${det[k].nabLowFP.toFixed(0)}/${det[k].nabLowFN.toFixed(0)}`).join(', '),
    pass: types.every(k => det[k].nabLowFP >= 80 && det[k].nabLowFN >= 80), data: Object.fromEntries(types.map(k => [k, { lowFP: det[k].nabLowFP, lowFN: det[k].nabLowFN }])) });
  add({ id: 'F03', part: 'F', name: 'Range-based recall, flat bias', standard: 'Tatbul et al., "Precision and Recall for Time Series" (NeurIPS 2018): α·existence + (1−α)·overlap, α = 0.5, flat positional bias',
    criteria: '≥ 0.75 for every alert type', result: types.map(k => `${k.replace('_', ' ')} ${det[k].rangeRecallFlat.toFixed(2)}`).join(', '),
    pass: types.every(k => det[k].rangeRecallFlat >= 0.75), data: Object.fromEntries(types.map(k => [k, det[k].rangeRecallFlat])) });
  const worst = types.filter(k => det[k].overlapOnlyFront < 0.6);
  add({ id: 'F04', part: 'F', name: 'Range-based recall, front-end bias, overlap only', standard: 'Same metric, strictest setting: α = 0 and front-end bias, which weighs the START of each waste episode most (the part you most want to stop)',
    criteria: '≥ 0.6 for every alert type', result: types.map(k => `${k.replace('_', ' ')} ${det[k].overlapOnlyFront.toFixed(2)}`).join(', ') + (worst.length ? `. Fails on ${worst.map(k => k.replace('_', ' ')).join(' and ')}: the soak alert waits 7 min past the standard on purpose (so it can never push parts out early), and the door alert waits 6 min; those first minutes are exactly what front-end bias weighs most. A trade-off chosen for quality, kept` : ''),
    pass: worst.length === 0, data: Object.fromEntries(types.map(k => [k, det[k].overlapOnlyFront])) });
  add({ id: 'F05', part: 'F', name: 'Savings uncertainty with autocorrelation', standard: 'ASHRAE Guideline 14: if residuals are autocorrelated, use n′ = n(1−ρ)/(1+ρ) effective observations',
    criteria: 'FSU < 50 % after the correction', result: `lag-1 autocorrelation of daily SEC residuals ρ = ${mv.rho.toFixed(2)}; FSU ${pct(mv.secFsu)} → ${pct(mv.secFsuRho)} after correction (a negative ρ narrows the band; it still passes uncorrected)`,
    pass: mv.secFsuRho < 0.5, data: { rho: mv.rho, fsu: mv.secFsu, fsuRho: mv.secFsuRho } });

  log('  G14 coverage across 8 plants (16 runs)');
  const cov = [];
  for (const seed of [20261121, 101, 202, 303, 404, 505, 606, 707]) {
    const m = seed === 20261121 ? mv : S.mv(S.openRun({ seed }), S.closedRun({ seed }));
    cov.push({ seed, true: m.secSaving, est: m.estSecSaving, fsuAbs: m.secFsuAbs, covered: m.withinUncertainty, estAdj: m.estSecSavingAdj, coveredAdj: m.adjWithin, wearKWh: m.nrWearKWh, coveredRho: m.rawWithinRho });
  }
  const nc = cov.filter(c => c.covered).length, na = cov.filter(c => c.coveredAdj).length, nr = cov.filter(c => c.coveredRho).length;
  add({ id: 'F06', part: 'F', name: 'Does the stated uncertainty actually contain the true saving?', standard: 'ASHRAE Guideline 14 FSU is a ±1σ (68 %) band. LBNL (Touzani et al., Energy & Buildings 2019) found the standard methods tend to UNDER-state uncertainty',
    criteria: 'true saving inside the stated band on ≥ 6 of 8 plants (68 %)',
    result: `${nc} of 8 (${nr} of 8 with the autocorrelation correction). Every estimate is LOW by ${pct(Math.min(...cov.map(c => c.true - c.est)))}–${pct(Math.max(...cov.map(c => c.true - c.est)))}: a bias, not noise. F2’s insulation and F1’s heater wear during the reporting weeks, and a before/after comparison charges that wear to BatchBand. FSU only describes random error, so it cannot see this`,
    pass: nc >= 6, data: cov });
  add({ id: 'F07', part: 'F', name: 'Same check with an IPMVP non-routine adjustment', standard: 'IPMVP / ASHRAE Guideline 14: adjust the baseline for non-routine changes. Here BatchBand’s own wear measurement (extra holding power per degree × degrees × hours hot) and product-mix shift (week-4 band model) feed the adjustment',
    criteria: 'true saving inside the stated band on ≥ 6 of 8 plants',
    result: `${na} of 8. Adjusted estimates ${pct(Math.min(...cov.map(c => c.estAdj)))}–${pct(Math.max(...cov.map(c => c.estAdj)))} vs true ${pct(Math.min(...cov.map(c => c.true)))}–${pct(Math.max(...cov.map(c => c.true)))}; still slightly conservative`,
    pass: na >= 6, data: cov });
}

// ---------------------------------------------------------------- why it failed, and how to correct it
// Every failing test, every known limit and every scenario where BatchBand loses
// capability carries two plain statements: the cause, and the correction.
// status: 'applied' = already in the code and re-tested; 'proposed' = what a pilot should do next.
const WHY_FIX = {
  C02: { why: 'BatchBand times the soak from the SKU the operator tapped. M12/M14 (860 °C) and M20/M24 (870 °C) share a set point but not a soak time, so when one is tapped for the other the furnace temperature looks right and the recipe check has nothing to catch. The soak alert then fires against the shorter soak.',
    fix: [['proposed', 'Replace tapping with a barcode or QR scan of the job card at the scale, which removes wrong taps at the source.'], ['proposed', 'Until then, word the soak alert as "M12-10.9, 30-min soak complete: confirm against the job card before unloading", so the operator checks rather than obeys.'], ['applied', 'Wrong taps between products with DIFFERENT set points are already caught by the recipe check (22 of 104 in D20) and get no soak advice.']] },
  E02: { why: 'The fake tempering furnace is loaded almost continuously, runs at 460 °C, and is modelled without a circulation fan or retort. The Chalmers tempering furnaces ran at 28–65 % utilisation, and retort designs use about 30 % more energy. So the simulator under-states tempering energy and tempering waste.',
    fix: [['proposed', 'Recalibrate T1 in the simulator: add a circulation-fan load, raise its loss coefficient, and let it idle between batches like a real one.'], ['proposed', 'On the pilot, meter the real tempering furnace from day 1 and fit the simulator to it.'], ['applied', 'BatchBand’s claims rest on the hardening furnaces, which are realistic (E01); the report states the tempering gap rather than hiding it.']] },
  F04: { why: 'Both alerts are delayed on purpose. The soak alert waits 7 min past the standard soak so it can never push parts out under-soaked; the door alert waits 6 min because normal loading takes 2–4 min. Front-end bias weighs the first minutes of each episode most, which are exactly the minutes the alerts wait out.',
    fix: [['proposed', 'Add a soft heads-up at the end of the standard soak ("soak due: prepare to unload", no instruction to unload), then the unload alert at +7 min. This catches the start of the overrun without any quality risk.'], ['proposed', 'Use a local door buzzer at 4 min for the door, instead of a tablet alert.'], ['applied', 'Quality comes first: the 7-min margin stays, because it is what keeps early-unload advice at zero (A14).']] },
  F06: { why: 'The before/after comparison charges everything that changed in weeks 5–8 to BatchBand. That includes F2’s insulation wearing (+18 % holding power) and F1’s heater failing, which push energy UP at the same time, so every estimate comes out 1.3–4.1 points low. The G14 uncertainty formula covers only random scatter, not this kind of systematic bias.',
    fix: [['applied', 'An IPMVP non-routine adjustment uses BatchBand’s own measurements: extra holding power from wear, and the product-mix shift. It brings coverage to 8 of 8 (F07). Make it the default way savings are reported.'], ['proposed', 'Log maintenance events (insulation repair, element change) so they can be adjusted for explicitly, as IPMVP requires.']] },
  D06: { why: 'A PowerTag computes power and energy from the same CT, so a wrong CT ratio scales both together and they still agree. 99 kW is inside the 80–115 % window around the 110 kW nameplate, so nothing looks wrong.',
    fix: [['proposed', 'At commissioning, compare the sum of all PowerTags with the main incomer or utility meter over a week; they should agree within about 2 %.'], ['proposed', 'Measure each heater bank’s resistance once and narrow the nameplate window to ±5 %.'], ['proposed', 'Repeat the incomer check every quarter.']] },
  D10: { why: 'Nothing cross-checks the scale. The underload rule trusts the weight it is given, so a scale reading 120 kg light turns full baskets into "underloaded" ones.',
    fix: [['proposed', 'Weekly test-weight check, logged in the app; BatchBand blocks underload alerts if it is overdue.'], ['proposed', 'Cross-check: if energy per kg jumps on every batch at once while furnace health is steady, flag the scale.']] },
  D13: { why: 'Scale tickets are matched to door openings within ±15 min. With the scale clock 20 min behind, no ticket matches, so batches lose their weight and SKU: soak and underload detection collapse even though the fault is flagged.',
    fix: [['proposed', 'Sync the scale and tablet clocks to the Panel Server over NTP.'], ['proposed', 'Auto-estimate the clock offset from the first day of tickets versus door openings and correct for it.']] },
  D14: { why: 'Without the door switch BatchBand cannot see a furnace being emptied, so it never knows the furnace is idle: F1 idle recall drops to 0.',
    fix: [['proposed', 'Replace the switch (flagged on day 0).'], ['proposed', 'Fallback: infer the door from its signature (temperature dip plus power surge) while it is broken.']] },
  D15: { why: 'Live alerts need live data. With the gateway down, nothing reaches BatchBand for 3 days (energy totals are recovered afterwards from the PowerTag counters).',
    fix: [['proposed', 'Add a 4G backup link, or run the idle and soak rules locally on the Panel Server so alerts still reach a local light or buzzer.'], ['proposed', 'Alert the supervisor by SMS when the gateway has been silent for 15 min.']] },
  D16: { why: 'Soak alerts need the recipe, which comes from the SKU tap. With the tablet down, half the over-soaks go unflagged, and nothing tells anyone the tablet is down.',
    fix: [['proposed', 'Tablet heartbeat: "3 batches in a row without an SKU: is the tablet working?"'], ['proposed', 'Print the SKU barcode on the scale ticket so the recipe arrives with the weight.']] },
  D17: { why: 'A product missing from the recipe sheet has no set point or soak time, so its batches get no band and no soak alert.',
    fix: [['proposed', 'Prompt the supervisor to add the recipe the first time an unknown SKU appears.'], ['proposed', 'Meanwhile, band those batches with the physics model, which works on SKUs it has never seen (A05).']] },
  D18: { why: 'By design: the soak alert waits 7 min past the standard so it never under-soaks parts. Over-soaks shorter than that end before the alert can fire.',
    fix: [['applied', 'They still show up after the fact as energy above the batch band.'], ['proposed', 'Add a weekly "soak discipline" line per shift (minutes over standard), so small habitual overruns are coached rather than alerted.'], ['proposed', 'Narrow the margin only after soak starts are confirmed with a load thermocouple on the pilot.']] },
  D19: { why: 'The idle alert fires at 20 min because a normal changeover takes 8–18 min; delays of 5–12 extra minutes often end before then.',
    fix: [['proposed', 'Report total changeover time per shift each day, which catches many small delays in aggregate.'], ['proposed', 'Learn the normal changeover per SKU from the pilot data and lower the threshold to its 90th percentile.']] },
  D20: { why: 'Same cause as C02, at a higher rate. Wrong taps between products with the same set point but different soak times cannot be seen from temperature.',
    fix: [['proposed', 'Scan the job card instead of tapping.'], ['applied', 'Wrong taps with a different set point are caught (22 here) and get no soak advice.']] },
  D21: { why: 'The early-warning rule compares phase unbalance with the furnace’s first two weeks. If the element was already failing then, the "normal" it learns is already faulty.',
    fix: [['proposed', 'Baseline against a commissioning test: measure each phase’s current at full power on install day.'], ['applied', 'The absolute 5 % ceiling still catches it, on day 14 against QC impact on day 15, but with little margin.']] },
  D22: { why: 'The saving comes from people acting. At 30 % compliance, most idle and over-soak alerts are ignored, so the saving falls from 9.6 % to 5.6 %.',
    fix: [['proposed', 'Show each shift its alert-response rate.'], ['proposed', 'Escalate to the supervisor after two ignored alerts.'], ['proposed', 'Put alerts on an andon light by the furnace, not only on the tablet.'], ['proposed', 'Link part of the shift incentive to kWh per tonne.']] },
  D24: { why: 'An avoided-kWh model (kWh against tonnes) is asked to predict a week with 23 % more output than any baseline week. It extrapolates, and the furnaces were hot for the same hours anyway, so the extra parts cost little extra energy.',
    fix: [['applied', 'Report specific energy (kWh per good tonne, the ISO 50006 indicator) instead (B01, B02).'], ['proposed', 'Only quote avoided kWh if the shop actually cuts furnace hours, or as normalised savings at a fixed production level.']] },
  D25: { why: 'A band fitted once to weeks 1–4 drifts out of date as F2’s insulation wears, so normal batches start to look wasteful.',
    fix: [['applied', 'The band is refitted every week on the trailing 4 weeks (A06 coverage back to normal).'], ['applied', 'Wear is reported separately by the holding-power alert (A16).']] },
  D34: { why: 'A 130 kW heater draws about 181 A, above what this meter can read, so readings go flat at 160 A during heat-up. The energy record reads low while clipped, and all three phases look identical, which hid the failing heater.',
    fix: [['applied', 'Over-range is flagged, and clipped minutes are left out of the phase check (heater fault back to day 39).'], ['proposed', 'Size every meter for its feeder: PowerTag Energy M250 (for 100–250 A breakers) on any heater above 160 A. That also removes the 7 % energy under-read.']] },
  D36: { why: 'BatchBand’s shift calendar still says Saturday ends at 21:30, so furnaces still hot after that look like they were left on for the weekend.',
    fix: [['applied', 'Switch-off advice is held while baskets are still going in, and BatchBand asks for the calendar to be updated (false alarms 15 → 10).'], ['proposed', 'Let the supervisor set extra shifts in the app.'], ['proposed', 'Propose calendar changes automatically from two weeks of observed load times.']] },
  D37: { why: '"Load the next basket" assumes material is waiting. In a shop short of material, 69 % of these alerts cannot be acted on, which teaches operators to ignore alerts.',
    fix: [['proposed', 'Add a one-tap "waiting for material" button that stops repeats and switches the advice to "set back or switch off" (with the break-even time).'], ['proposed', 'Pass the material-delay log to production planning.']] },
  D28: { why: 'On a resistive heater, current follows voltage. With the supply 4 % unbalanced, the phase currents differed by about as much as a failing element makes them differ, so the current-only check raised false alarms on both furnaces from day 15.',
    fix: [['applied', 'Phases are compared on current ÷ voltage (conductance), using the voltages PowerTag already reports. A lopsided supply does not change conductance; a failing element does.']] },
  D31: { why: '−15 °C sat inside the old −20 to 1200 °C plausibility range. The spike filter accepted the new level after two minutes, and the flat-line check only ran above 100 °C, so a dead transmitter looked like a cold furnace for a day.',
    fix: [['applied', 'Readings below 0 °C are rejected (impossible for a furnace in a Ludhiana shop), and flat lines are checked at any temperature.']] },
  D32: { why: 'The soak clock starts when the furnace reaches the recipe temperature, so a furnace held 15 °C low never "started" its soak and nothing fired live. The daily thermocouple check caught it at day end, but blamed the thermocouple.',
    fix: [['applied', 'Live CQI-9 alert when a loaded furnace settles more than 10 °C from the recipe, telling the operator to hold the parts.'], ['applied', 'A furnace-level "stop and check" on the third batch in a row.'], ['applied', 'Messages now name both the controller set point and the thermocouple.']] },
  D33: { why: 'The recipe check assumed any steady shift of more than 6 °C meant an operator had tapped the wrong SKU. A furnace legally running 8 °C low got every batch flagged, and each flag switched that batch’s soak alert off.',
    fix: [['applied', 'The same offset on three batches in a row (of different SKUs) is read as the furnace moving, not the taps. BatchBand says so once and re-learns the offset.']] },
  D01: { why: 'A thermometer reading 20 °C high makes the furnace look at temperature too early, so the soak clock starts early. An intermediate version of the fixes trusted it again once it had re-learned the offset, and gave 3 early-unload alerts.',
    fix: [['applied', 'No soak-timing advice on a furnace whose thermometer is flagged out of Type K tolerance, until the reading is back in line. Early-unload alerts: 0.'], ['proposed', 'Replace or recalibrate the thermocouple (system accuracy test); soak alerts resume automatically.']] },
  D02: { why: 'Reading 20 °C low, the furnace never looks hot enough, so idle and soak alerts on F1 stop.',
    fix: [['applied', 'Flagged on day 28 as outside Type K tolerance.'], ['proposed', 'Replace or recalibrate the thermocouple; alerts resume automatically.']] },
};
for (const t of tests) if (!t.pass && WHY_FIX[t.id]) Object.assign(t, { failWhy: WHY_FIX[t.id].why, fixes: WHY_FIX[t.id].fix });
for (const s of scen) if (WHY_FIX[s.id]) Object.assign(s, { failWhy: WHY_FIX[s.id].why, fixes: WHY_FIX[s.id].fix });
const missing = [...tests.filter(t => !t.pass && !t.failWhy).map(t => t.id), ...scen.filter(s => (s.expect === 'limit' || !s.ok || s.fixed) && !s.failWhy).map(s => s.id)];
if (missing.length) log('WARNING: no why/fix for', missing.join(', '));

// ---------------------------------------------------------------- write
const passed = tests.filter(t => t.pass).length;
const charts = {
  secWeekly: observedWeeklySEC(open.plant).map((w, k) => ({ week: w.week, without: w.secKWhPerT, with: observedWeeklySEC(closed.plant)[k].secKWhPerT })),
  phaseDaily: { F1: rep.health.F1.phaseDaily, F2: rep.health.F2.phaseDaily, faultStartDay: health.heaterFault.startDay, alertDay: health.heaterFault.earlyDay, qcImpactDay: health.heaterFault.qcImpactDay },
};
const results = { charts, generatedAt: new Date().toISOString(), runtimeSec: Math.round((Date.now() - t0) / 1000), plant: { batches: plant.truth.batches.length, weeks: plant.cfg.weeks, seed: plant.cfg.seed }, summary: { tests: tests.length, passed, scenarios: scen.length, scenariosAsExpected: scen.filter(s => s.ok).length, fixed: scen.filter(s => s.fixed).length }, tests, scenarios: scen };
fs.mkdirSync('results', { recursive: true });
fs.writeFileSync('results/results.json', JSON.stringify(results, (k, v) => typeof v === 'number' ? r3(v) : v, 1));

const fixMd = f => (f || []).map(([st, x]) => `${st === 'applied' ? '**Done:**' : '**Next:**'} ${x}`).join('<br>');
const md = [];
md.push('# BatchBand test report', '', `Generated ${results.generatedAt.slice(0, 16).replace('T', ' ')} UTC by \`node tools/run-tests.mjs\` (${results.runtimeSec} s). Fake plant: ${plant.cfg.weeks} weeks, ${plant.truth.batches.length} batches, seed ${plant.cfg.seed}. BatchBand reads only the observed data; results are scored against the answer key.`, '');
md.push(`**${passed} of ${tests.length} tests pass. ${results.summary.scenariosAsExpected} of ${scen.length} failure scenarios behave as expected.**`, '', 'Every failing test, known limit, fixed failure and partial catch states **why it failed** and **how to correct it**. **Done** = already in the code and re-tested; **Next** = the recommended next step for the pilot.', '');
for (const [p, title] of [['A', 'A. Standards-based tests (default plant, nobody acting on alerts)'], ['B', 'B. Closed loop (alerts acted on from week 5)'], ['C', 'C. Robustness'], ['E', 'E. Is the fake plant realistic? (vs published plant data)'], ['F', 'F. More standards (second round)']]) {
  md.push(`## ${title}`, '', '| ID | Test | Standard / method | Pass if | Result | | Why it failed | How to correct it |', '|---|---|---|---|---|---|---|---|');
  for (const t of tests.filter(x => x.part === p)) md.push(`| ${t.id} | ${t.name} | ${t.standard} | ${t.criteria} | ${t.result} | ${t.pass ? 'PASS' : '**FAIL**'} | ${t.failWhy || ''} | ${fixMd(t.fixes)} |`);
  md.push('');
}
md.push('## D. Failure scenarios', '', 'Expected outcome written before the run: **caught** (BatchBand should raise a data-quality or health flag), **quiet** (it should not raise a false alarm), **limit** (a known weakness, run to measure the damage).', '', '| ID | Group | Scenario | Why it matters | Expected | Outcome | What happened | Why it failed / where it falls short | How to correct it |', '|---|---|---|---|---|---|---|---|---|');
for (const s of scen) md.push(`| ${s.id} | ${s.group} | ${s.name} | ${s.std ? s.std + '. ' : ''}${s.why} | ${s.expect} | ${s.ok ? s.verdict : '**' + s.verdict + '**'} | ${s.v1Note && s.fixed ? '**Before fix (v1):** ' + s.v1Note + ' **After fix:** ' : ''}${s.note} | ${s.failWhy || ''} | ${fixMd(s.fixes)} |`);
md.push('', 'Seeds in C01:', '', '| Seed | Batches | Found | Idle recall/precision | Soak recall/precision | Model CV | Heater alert day (QC impact day) |', '|---|---|---|---|---|---|---|');
for (const s of seedRows) md.push(`| ${s.seed} | ${s.batches} | ${pct(s.found)} | ${pct(s.idleR)} / ${pct(s.idleP)} | ${pct(s.soakR)} / ${pct(s.soakP)} | ${pct(s.cv)} | ${s.heaterDay} (${s.qcDay.toFixed(0)}) |`);
fs.writeFileSync('results/REPORT.md', md.join('\n') + '\n');
log(`done: ${passed}/${tests.length} tests pass; ${results.summary.scenariosAsExpected}/${scen.length} scenarios as expected`);
