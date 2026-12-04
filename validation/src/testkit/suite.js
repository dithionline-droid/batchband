// The BatchBand test suite: standards-based tests, closed-loop savings and
// fault scenarios. Used by tools/run-tests.mjs (full report) and tests/*.test.mjs.

import { Plant, runPlant, MPD } from '../plant/plant.js';
import { SKUS } from '../plant/config.js';
import { observedWeeklySEC } from '../plant/summary.js';
import { BatchBand } from '../engine/batchband.js';
import { robustFit, predict, fitStats, quantile, ols, fsu, median } from '../engine/stats.js';
import { copyObserved, rows, defaultEngineCfg } from './observed.js';
import { inject } from './faults.js';
import { truthWindows, scoreWindows, scoreUnderload, segmentation, prematureSoakAlerts, matchBatches } from './score.js';

const WEEK = 7 * MPD;

// ASHRAE Guideline 14 calibration limits. G14 states monthly and hourly limits;
// a furnace batch (1.5-3 h) is closest to the hourly case, a week to the monthly one.
export const G14 = { hourly: { cv: 0.30, nmbe: 0.10 }, monthly: { cv: 0.15, nmbe: 0.05 }, fsu: 0.50 };

export function openRun(plantCfg = {}, engineCfg = {}, faults = null, plant = null) {
  plant = plant || runPlant(plantCfg);
  const obs = copyObserved(plant);
  if (faults) inject(obs, faults, plant.cfg.seed);
  const eng = new BatchBand(defaultEngineCfg(engineCfg));
  for (const r of rows(obs)) eng.ingest(r);
  return { plant, rep: eng.finish(), eng };
}

// Closed loop: BatchBand watches every minute and, from `fromWeek`, its suggested
// actions are passed to the simulated operators (who comply ~85% of the time).
export function closedRun(plantCfg = {}, engineCfg = {}, fromWeek = 4) {
  const eng = new BatchBand(defaultEngineCfg(engineCfg));
  const plant = new Plant(plantCfg);
  plant.run(row => {
    const al = eng.ingest(row);
    if (row.i < fromWeek * WEEK) return [];
    return al.filter(a => a.action).map(a => ({ type: a.action, target: a.target }));
  });
  return { plant, rep: eng.finish(), eng };
}

export function detection(rep, plant) {
  const W = truthWindows(plant), out = {};
  for (const k of Object.keys(W)) { const { fpExamples, missedExamples, ...s } = scoreWindows(rep.alerts.filter(a => a.type === k), W[k]); out[k] = s; }
  out.underload = scoreUnderload(rep, plant);
  out.prematureSoak = prematureSoakAlerts(rep, plant);
  return out;
}

const operatorWaste = t => t.wasteKWh.over_soak + t.wasteKWh.door_open_long + t.wasteKWh.underload + t.wasteKWh.heater_fault;

export function modelTests(rep, plant, eng) {
  const pairs = matchBatches(rep, plant).filter(p => p.e.pred != null);
  const clean = pairs.filter(p => operatorWaste(p.t) < 0.5);
  const test = clean.filter(p => p.e.week >= 4), train = clean.filter(p => p.e.week < 4);
  const stats = ps => ps.length ? fitStats(ps.map(p => p.e.kWh), ps.map(p => p.e.pred), rep.model.p) : null;
  const weekly = [];
  for (let w = 4; w < plant.cfg.weeks; w++) {
    const ps = test.filter(p => p.e.week === w);
    weekly.push({ week: w + 1, actual: ps.reduce((s, p) => s + p.e.kWh, 0), pred: ps.reduce((s, p) => s + p.e.pred, 0) });
  }
  const inBand = test.filter(p => p.e.kWh >= p.e.bandLo && p.e.kWh <= p.e.bandHi).length / Math.max(1, test.length);
  const aboveAlert = test.filter(p => p.e.aboveAlert).length / Math.max(1, test.length);
  // does the band flag the batches that really carried waste? (over-soak etc.)
  const wasteful = pairs.filter(p => p.e.week >= 4 && operatorWaste(p.t) >= 5);
  const flagged = wasteful.filter(p => p.e.aboveAlert).length;
  const excessVsTruth = wasteful.map(p => ({ est: p.e.excessKWh, truth: operatorWaste(p.t) }));
  return {
    model: rep.model,
    trainClean: stats(train), testClean: stats(test),
    testByFurnace: Object.fromEntries(['F1', 'F2'].map(f => [f, stats(test.filter(p => p.e.furnace === f))])),
    testByWeek: [4, 5, 6, 7].map(w => ({ week: w + 1, ...stats(test.filter(p => p.e.week === w)) })),
    weeklyTotals: weekly.length > 1 ? fitStats(weekly.map(w => w.actual), weekly.map(w => w.pred), 1) : null,
    bandCoverage: inBand, aboveAlertShare: aboveAlert,
    wasteBatches: wasteful.length, wasteBatchesFlagged: flagged,
    wasteEstimate: { est: excessVsTruth.reduce((s, x) => s + x.est, 0), truth: excessVsTruth.reduce((s, x) => s + x.truth, 0) },
  };
}

// Leave one SKU out: train without it, then predict it. Tests whether the band
// generalises to a product the shop has not run before (physics features, not a lookup).
export function leaveOneSkuOut(rep, plant, eng) {
  const pairs = matchBatches(rep, plant).filter(p => eng.usable(p.e) && operatorWaste(p.t) < 0.5);
  const out = [];
  for (const s of SKUS) {
    const tr = pairs.filter(p => p.e.week < 4 && p.e.sku !== s.sku), te = pairs.filter(p => p.t.sku === s.sku && p.e.sku === s.sku);
    if (te.length < 5) continue;
    const fit = robustFit(tr.map(p => eng._features(p.e)), tr.map(p => p.e.kWh));
    const st = fitStats(te.map(p => p.e.kWh), te.map(p => predict(fit.b, eng._features(p.e))), 1);
    out.push({ sku: s.sku, n: te.length, cvrmse: st.cvrmse, nmbe: st.nmbe });
  }
  return out;
}

export function healthTests(rep, plant) {
  const e = plant.cfg.equipment;
  const h = rep.health, alerts = rep.alerts.filter(a => ['phase_imbalance', 'holding_power', 'pump_power'].includes(a.type));
  const day = a => Math.floor(a.i / MPD);
  const first = (type, target, sev) => { const a = alerts.find(x => x.type === type && x.target === target && (!sev || x.severity === sev)); return a ? day(a) : null; };
  // QC starts to suffer once the element has lost 15 % output
  const qcImpactDay = e.heaterFault.startDay + 0.15 / e.heaterFault.maxLoss * e.heaterFault.rampDays;
  return {
    heaterFault: { furnace: e.heaterFault.furnace, startDay: e.heaterFault.startDay, qcImpactDay, earlyDay: first('phase_imbalance', 'F1', 'early'), criticalDay: first('phase_imbalance', 'F1', 'critical'), falseOnOther: first('phase_imbalance', 'F2') },
    insulation: { furnace: e.insulationWear.furnace, startDay: e.insulationWear.startDay, plus10Day: e.insulationWear.startDay + 0.10 / (e.insulationWear.endFactor - 1) * (plant.days - e.insulationWear.startDay), detectedDay: first('holding_power', 'F2'), falseOnOther: first('holding_power', 'F1') },
    pump: { line: e.pumpWear.line, startDay: e.pumpWear.startDay, detectedDay: first('pump_power', 'F2AUX'), falseOnOther: first('pump_power', 'F1AUX') },
    baselineImbalancePct: { F1: median(h.F1.phaseDaily.filter(x => x.day < 14).map(x => x.pct)), F2: median(h.F2.phaseDaily.filter(x => x.day < 14).map(x => x.pct)) },
    finalImbalancePct: { F1: h.F1.phaseDaily.at(-1)?.pct, F2: h.F2.phaseDaily.at(-1)?.pct },
    phaseDaily: { F1: h.F1.phaseDaily, F2: h.F2.phaseDaily },
  };
}

// ---------- measurement and verification ----------
// Daily model: kWh = a + b*tonnes + Monday (cold start) + Saturday (short day) + Sunday.
const dayX = d => [1, d.tonnes, d.dow === 0 ? 1 : 0, d.dow === 5 ? 1 : 0, d.dow === 6 ? 1 : 0];
export function fitDaily(days) {
  const b = ols(days.map(dayX), days.map(d => d.kWh));
  return { b, stats: fitStats(days.map(d => d.kWh), days.map(d => predict(b, dayX(d))), 5) };
}

export function mv(open, closed, fromWeek = 4) {
  const base = closed.rep.daily.filter(d => d.week < fromWeek);
  const repDays = closed.rep.daily.filter(d => d.week >= fromWeek && d.week < closed.plant.cfg.weeks);
  const m = fitDaily(base);
  const adj = repDays.reduce((s, d) => s + predict(m.b, dayX(d)), 0), act = repDays.reduce((s, d) => s + d.kWh, 0);
  const F = (adj - act) / adj;
  const u = fsu({ cv: m.stats.cvrmse, n: base.length, m: repDays.length, F: Math.abs(F) || 1e-9 });
  // the true counterfactual: the same plant, same seed, nobody acting on alerts
  const openRep = open.rep.daily.filter(d => d.week >= fromWeek && d.week < open.plant.cfg.weeks);
  const cf = fitDaily(openRep);
  const trueAdj = repDays.reduce((s, d) => s + predict(cf.b, dayX(d)), 0);
  const trueF = (trueAdj - act) / trueAdj;
  const sec = p => { const w = observedWeeklySEC(p).filter(x => x.week > fromWeek); const k = w.reduce((s, x) => s + x.kWh, 0), t = w.reduce((s, x) => s + x.goodTonnes, 0); return { kWh: k, goodTonnes: t, sec: k / t }; };
  const so = sec(open.plant), sc = sec(closed.plant);
  // What the shop itself can compute: SEC before (baseline weeks) vs after, from
  // its own meters, with ASHRAE G14 fractional savings uncertainty from the
  // day-to-day scatter of working-day SEC in the baseline.
  const wk = observedWeeklySEC(closed.plant);
  const agg = ws => { const k = ws.reduce((s, x) => s + x.kWh, 0), t = ws.reduce((s, x) => s + x.goodTonnes, 0); return k / t; };
  const secBase = agg(wk.filter(x => x.week <= fromWeek)), secRep = agg(wk.filter(x => x.week > fromWeek));
  // daily SEC model with routine adjustments: Monday (cold start) and Saturday (short day)
  const work = ds => ds.filter(d => d.dow < 6 && d.tonnes > 1);
  const sx = d => [1, d.dow === 0 ? 1 : 0, d.dow === 5 ? 1 : 0];
  const bw = work(base), rw = work(repDays);
  const sb = ols(bw.map(sx), bw.map(d => d.kWh / d.tonnes));
  const secModel = fitStats(bw.map(d => d.kWh / d.tonnes), bw.map(d => predict(sb, sx(d))), 3);
  const cvSec = secModel.cvrmse, bs = bw, rs = rw;
  const estSec = 1 - secRep / secBase;
  const secFsu = fsu({ cv: cvSec, n: bs.length, m: rs.length, F: Math.abs(estSec) || 1e-9 });
  return {
    baselineDays: base.length, reportingDays: repDays.length, baselineFit: m.stats,
    adjustedBaselineKWh: adj, actualKWh: act, estSavingsKWh: adj - act, estSavingsFrac: F, fsu: u,
    trueAdjustedKWh: trueAdj, trueSavingsKWh: trueAdj - act, trueSavingsFrac: trueF,
    secOpen: so, secClosed: sc, secSaving: 1 - sc.sec / so.sec, tonnesGain: sc.goodTonnes / so.goodTonnes - 1,
    secBaseline: secBase, secReporting: secRep, estSecSaving: estSec, secDailyCv: cvSec, secModel, secFsu, secFsuAbs: secFsu * Math.abs(estSec),
    withinUncertainty: Math.abs(estSec - (1 - sc.sec / so.sec)) <= secFsu * Math.abs(estSec),
    ...nonRoutine(closed, fromWeek, secBase, secRep, secFsu, 1 - sc.sec / so.sec, bs, sb, sx),
  };
}

export function wasteByType(plant, fromWeek = 4) {
  const out = {};
  for (const e of plant.truth.events) if (e.start >= fromWeek * WEEK && e.wasteKWh > 0) out[e.type] = (out[e.type] || 0) + e.wasteKWh;
  return out;
}

export function actionsSummary(plant) {
  const a = plant.actions, by = {};
  for (const x of a) { const k = x.type; by[k] ||= { sent: 0, complied: 0, blocked: 0 }; by[k].sent++; if (x.complied) by[k].complied++; if (x.blocked) by[k].blocked++; }
  return by;
}

// IPMVP non-routine adjustment, using only what BatchBand itself measured:
//  1. equipment wear: extra holding power per degree (health signal) x degrees x hours hot
//  2. product mix: the week-4 band model's expected kWh per tonne, baseline mix vs reporting mix
// Both are added to the baseline SEC so the wear and the mix change are not counted against BatchBand.
// Also reports lag-1 autocorrelation of the daily residuals and the G14 n' = n(1-rho)/(1+rho) correction.
function nonRoutine(closed, fromWeek, secBase, secRep, secFsu, trueSaving, bs, sb, sx) {
  const rep = closed.rep, eng = closed.eng, wk = fromWeek * 7;
  let nrKWh = 0;
  for (const fid of Object.keys(rep.health)) {
    const h = rep.health[fid];
    const base = h.holdDaily.filter(x => x.day < wk).map(x => x.g);
    if (base.length < 5) continue;
    const gb = median(base);
    for (const d of h.hotDaily.filter(x => x.day >= wk)) {
      const roll = h.holdDaily.filter(x => x.day > d.day - 7 && x.day <= d.day).map(x => x.g);
      if (!roll.length) continue;
      nrKWh += Math.max(0, median(roll) - gb) * (d.sp - 25) * d.min / 60;
    }
  }
  const m0 = rep.model.history?.[0];
  let mixAdj = 0;
  if (m0?.b) {
    const us = rep.batches.filter(b => eng.usable(b));
    const e = ws => { const bb = us.filter(ws); const kg = bb.reduce((s, b) => s + b.kg, 0); return bb.reduce((s, b) => s + predict(m0.b, eng._features(b)), 0) / (kg / 1000); };
    mixAdj = e(b => b.week >= fromWeek) - e(b => b.week < fromWeek);
  }
  const tRep = rep.daily.filter(d => d.week >= fromWeek).reduce((s, d) => s + d.tonnes, 0);
  const secBaseAdj = secBase + nrKWh / tRep + mixAdj;
  const est = 1 - secRep / secBaseAdj;
  // lag-1 autocorrelation of baseline daily SEC residuals, and the n' correction
  const res = bs.map(d => d.kWh / d.tonnes - predict(sb, sx(d)));
  let num = 0, den = 0; for (let k = 0; k < res.length; k++) { den += res[k] ** 2; if (k) num += res[k] * res[k - 1]; }
  const rho = den ? num / den : 0;
  const fsuRho = secFsu * Math.sqrt((1 + rho) / (1 - rho));
  return {
    nrWearKWh: nrKWh, nrMixKWhPerT: mixAdj, secBaselineAdj: secBaseAdj, estSecSavingAdj: est,
    adjWithin: Math.abs(est - trueSaving) <= secFsu * Math.abs(est),
    rho, secFsuRho: fsuRho, rawWithinRho: Math.abs((1 - secRep / secBase) - trueSaving) <= fsuRho * Math.abs(1 - secRep / secBase),
    adjWithinRho: Math.abs(est - trueSaving) <= fsuRho * Math.abs(est),
  };
}
