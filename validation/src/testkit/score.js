// Scoring BatchBand's output against the fake plant's answer key.
//
// Live alerts are scored the way streaming anomaly detectors are scored in the
// Numenta Anomaly Benchmark (NAB): every planted waste episode is a window; the
// first alert inside a window is a true positive and earns more the earlier it
// comes (scaled sigmoid); further alerts in the same window are ignored; alerts
// outside every window are false positives; a window with no alert is a miss.
// NAB "standard" application profile weights: A_TP = 1, A_FP = -0.11, A_FN = -1.
// Simplification: every false positive costs the full A_FP (NAB softens FPs that
// land just after a window). Scores are normalised so that 0 = a detector that
// never fires and 100 = a perfect one.

const MPD = 1440;
const sigmoidScore = (t, start, end) => {
  const W = Math.max(1, end - start);
  const r = -(end - t + 1) / W;                    // -1 at window start, ~0 at the end
  return 2 / (1 + Math.exp(5 * r)) - 1;
};

export function truthWindows(plant) {
  const W = { idle_hot: [], soak_overrun: [], door_open: [], aux_on: [], left_hot: [] };
  const ev = plant.truth.events;
  for (const e of ev) {
    if (e.type === 'idle_hold') W.idle_hot.push({ target: e.target, start: e.start, end: e.end, kWh: e.wasteKWh });
    if (e.type === 'aux_left_on') W.aux_on.push({ target: e.target, start: e.start, end: e.end, kWh: e.wasteKWh });
    if (e.type === 'left_hot_weekend') W.left_hot.push({ target: e.target, start: e.start, end: e.end, kWh: e.wasteKWh });
    if (e.type === 'over_soak') {
      const b = plant.truth.batches.find(x => x.batchId === e.batchId);
      if (b && e.minutes > 0) W.soak_overrun.push({ target: b.furnace, start: b.soakEnd - e.minutes, end: b.soakEnd, kWh: e.wasteKWh, batchId: b.batchId, minutes: e.minutes });
    }
  }
  for (const b of plant.truth.batches) if (b.doorExtraMin > 0) W.door_open.push({ target: b.furnace, start: b.doorCloseAt - b.doorExtraMin, end: b.doorCloseAt, kWh: b.wasteKWh.door_open_long, batchId: b.batchId });
  return W;
}

export function scoreWindows(alerts, windows, { fromMin = 0, toMin = Infinity } = {}) {
  const ws = windows.filter(w => w.start >= fromMin && w.start < toMin).map(w => ({ ...w, hit: null }));
  const as = alerts.filter(a => a.i >= fromMin && a.i < toMin).sort((a, b) => a.i - b.i);
  let fp = 0; const fps = [];
  for (const a of as) {
    const w = ws.find(w => w.target === a.target && a.i >= w.start && a.i <= w.end);
    if (!w) { fp++; fps.push(a); continue; }
    if (!w.hit) w.hit = a;
  }
  const hits = ws.filter(w => w.hit);
  const delays = hits.map(w => w.hit.i - w.start).sort((x, y) => x - y);
  const totalKWh = ws.reduce((s, w) => s + w.kWh, 0);
  // waste still to come when the first alert fires (assumes waste accrues evenly over the window)
  const addressable = hits.reduce((s, w) => s + w.kWh * Math.max(0, (w.end - w.hit.i) / Math.max(1, w.end - w.start)), 0);
  // NAB application profiles (Lavin & Ahmad 2015): standard, reward low FP, reward low FN
  const nabScore = ({ tp, fp: afp, fn }) => {
    const raw = tp * hits.reduce((s, w) => s + sigmoidScore(w.hit.i, w.start, w.end), 0) - afp * fp - fn * (ws.length - hits.length);
    const perfect = tp * ws.reduce((s, w) => s + sigmoidScore(w.start, w.start, w.end), 0), nul = -fn * ws.length;
    return ws.length ? 100 * (raw - nul) / (perfect - nul) : null;
  };
  // Range-based recall (Tatbul et al., NeurIPS 2018): alpha * existence + (1 - alpha) * overlap.
  // An alert stays raised until the episode ends, so its overlap is the part of the window
  // from the alert to the end. Flat bias weighs every minute alike; front-end bias weighs
  // the start of the episode most (the waste you could still have stopped).
  const rr = (alpha, front) => ws.length ? ws.reduce((s, w) => {
    if (!w.hit) return s;
    const rem = Math.max(0, (w.end - w.hit.i) / Math.max(1, w.end - w.start));
    return s + alpha + (1 - alpha) * (front ? rem * rem : rem);
  }, 0) / ws.length : null;
  return {
    windows: ws.length, detected: hits.length, missed: ws.length - hits.length, falseAlarms: fp,
    recall: ws.length ? hits.length / ws.length : null,
    precision: hits.length + fp ? hits.length / (hits.length + fp) : null,
    medianDelayMin: delays.length ? delays[Math.floor(delays.length / 2)] : null,
    wasteKWh: totalKWh, addressableKWh: addressable, addressableShare: totalKWh ? addressable / totalKWh : null,
    nab: nabScore({ tp: 1, fp: 0.11, fn: 1 }),
    nabLowFP: nabScore({ tp: 1, fp: 0.22, fn: 1 }),
    nabLowFN: nabScore({ tp: 1, fp: 0.11, fn: 2 }),
    rangeRecallFlat: rr(0.5, false), rangeRecallFront: rr(0.5, true), overlapOnlyFront: rr(0, true),
    fpExamples: fps.slice(0, 5), missedExamples: ws.filter(w => !w.hit).slice(0, 5),
  };
}

// Soak alerts that came before the batch had finished its real soak: if an
// operator obeyed one of these the parts could be under-soaked (quality risk).
export function prematureSoakAlerts(rep, plant) {
  const tb = new Map(plant.truth.batches.map(b => [b.batchId, b]));
  const out = [];
  for (const a of rep.alerts.filter(a => a.type === 'soak_overrun')) {
    const t = tb.get(a.batchId);
    if (!t) continue;
    const over = plant.truth.events.find(e => e.type === 'over_soak' && e.batchId === t.batchId);
    const legitEnd = t.soakEnd - (over ? over.minutes : 0);
    if (a.i < legitEnd) out.push({ i: a.i, batchId: t.batchId, minutesEarly: legitEnd - a.i, wrongTap: plant.truth.events.some(e => e.type === 'wrong_tap' && e.batchId === t.batchId) });
  }
  return out;
}

// Batch-level classification (underload): precision / recall by batch id.
export function scoreUnderload(rep, plant) {
  const truthUL = new Set(plant.truth.batches.filter(b => b.underload).map(b => b.batchId));
  const alerted = new Set(rep.alerts.filter(a => a.type === 'underload').map(a => a.batchId));
  const tp = [...alerted].filter(x => truthUL.has(x)).length;
  return { truth: truthUL.size, alerted: alerted.size, tp, recall: truthUL.size ? tp / truthUL.size : null, precision: alerted.size ? tp / alerted.size : null };
}

// Match the engine's batches to the true batches.
export function matchBatches(rep, plant) {
  const tb = new Map(plant.truth.batches.map(b => [b.batchId, b]));
  const byStart = plant.truth.batches.map(b => b);
  const pairs = [];
  for (const b of rep.batches) {
    let t = b.batchId ? tb.get(b.batchId) : null;
    if (!t) t = byStart.find(x => x.furnace === b.furnace && Math.abs(x.loadStart - b.openAt) <= 2);
    if (t) pairs.push({ e: b, t });
  }
  return pairs;
}

export function segmentation(rep, plant) {
  const pairs = matchBatches(rep, plant);
  const withE = pairs.filter(p => p.e.kWh != null && p.e.endAt != null);
  const ape = withE.map(p => Math.abs(p.e.kWh - p.t.kWh) / p.t.kWh).sort((a, b) => a - b);
  const soakErr = pairs.filter(p => p.e.soakStartEst != null).map(p => p.e.soakStartEst - p.t.soakStart).sort((a, b) => a - b);
  const endErr = withE.map(p => p.e.endAt - p.t.soakEnd);
  return {
    trueBatches: plant.truth.batches.length, engineBatches: rep.batches.length, matched: new Set(pairs.map(p => p.t.batchId)).size,
    duplicates: pairs.length - new Set(pairs.map(p => p.t.batchId)).size,
    withEnergy: withE.length,
    energyMedianAPE: ape.length ? ape[Math.floor(ape.length / 2)] : null,
    energyP95APE: ape.length ? ape[Math.floor(ape.length * 0.95)] : null,
    endExact: endErr.filter(x => Math.abs(x) <= 1).length / Math.max(1, endErr.length),
    soakStartMedianErrMin: soakErr.length ? soakErr[Math.floor(soakErr.length / 2)] : null,
    soakStartP10: soakErr.length ? soakErr[Math.floor(soakErr.length * 0.1)] : null,
    soakStartP90: soakErr.length ? soakErr[Math.floor(soakErr.length * 0.9)] : null,
    soakEstimated: soakErr.length,
    usable: rep.batches.filter(b => b.pred != null || (b.kWh != null && b.kg != null && b.sp != null)).length,
  };
}

export const dayOf = i => Math.floor(i / MPD);

// Alarm load as ISA-18.2 / EEMUA 191 measure it: alerts reaching the operator per
// 10 minutes, floods (more than 10 in 10 min), and stale alarms (one condition
// still alerting more than 24 h after it started). One operator covers the line.
export const LIVE_TYPES = ['idle_hot', 'soak_overrun', 'door_open', 'aux_on', 'left_hot', 'underload', 'sku_check', 'phase_imbalance', 'holding_power', 'pump_power'];
export function alarmLoad(rep, total) {
  const al = rep.alerts.filter(a => LIVE_TYPES.includes(a.type)).sort((a, b) => a.i - b.i);
  const bins = new Map();
  for (const a of al) { const b = Math.floor(a.i / 10); bins.set(b, (bins.get(b) || 0) + 1); }
  const nBins = Math.ceil(total / 10);
  const counts = [...bins.values()];
  const floods = counts.filter(c => c > 10).length;
  const peak = counts.length ? Math.max(...counts) : 0;
  const byDay = new Map(); for (const a of al) { const d = Math.floor(a.i / 1440); byDay.set(d, (byDay.get(d) || 0) + 1); }
  // stale: repeats of one condition (same type and target, re-raised within 4 h) spanning > 24 h
  // a condition counts as one standing alarm while BatchBand keeps re-raising it on schedule
  const repeatMin = { idle_hot: 30, soak_overrun: 15, aux_on: 180, left_hot: 120 };
  const groups = new Map(); let stale = 0; const staleList = [];
  for (const a of al) {
    const k = a.type + ':' + a.target, g = groups.get(k);
    if (g && repeatMin[a.type] && a.i - g.last <= 1.5 * repeatMin[a.type]) { g.last = a.i; if (!g.stale && g.last - g.start > 1440) { g.stale = true; stale++; staleList.push({ type: a.type, target: a.target, start: g.start }); } }
    else groups.set(k, { start: a.i, last: a.i, stale: false });
  }
  return {
    alerts: al.length, perDayAvg: al.length / (total / 1440), perDayMax: Math.max(0, ...byDay.values()),
    per10MinAvg: al.length / nBins, per10MinPeak: peak, floodIntervals: floods, staleAlarms: stale, staleList,
  };
}
