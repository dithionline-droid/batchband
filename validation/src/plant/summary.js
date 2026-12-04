// Summaries of a finished plant run. Functions starting with `observed` use only
// what BatchBand could see; functions starting with `truth` read the answer key.

import { MPD } from './plant.js';
import { FEEDERS } from './config.js';

// Plant energy by week from the PowerTag energy counters (observed).
export function observedWeeklyEnergy(plant) {
  const out = [];
  for (let w = 0; w < plant.cfg.weeks; w++) {
    const a = w * 7 * MPD, b = (w + 1) * 7 * MPD - 1;
    const row = { week: w + 1, kWh: 0, byFeeder: {} };
    for (const f of FEEDERS) {
      const col = plant.cols[`${f}_kWh`];
      const start = firstValid(col, a, b), end = lastValid(col, a, b);
      const prev = a > 0 ? lastValid(col, 0, a - 1) : 0;
      const e = (end ?? 0) - (prev ?? start ?? 0);
      row.byFeeder[f] = e; row.kWh += e;
    }
    out.push(row);
  }
  return out;
}
function firstValid(col, a, b) { for (let i = a; i <= b; i++) if (!Number.isNaN(col[i])) return col[i]; return null; }
function lastValid(col, a, b) { for (let i = b; i >= a; i--) if (!Number.isNaN(col[i])) return col[i]; return null; }

// Tonnes by week, from scale weighings and QC results (observed).
export function observedWeeklyTonnes(plant) {
  const qc = new Map(plant.observedEvents.filter(e => e.type === 'qc').map(e => [e.batchId, e.result]));
  const out = Array.from({ length: plant.cfg.weeks }, (_, w) => ({ week: w + 1, batches: 0, tonnes: 0, goodTonnes: 0 }));
  for (const e of plant.observedEvents) {
    if (e.type !== 'weigh') continue;
    const w = Math.floor(e.ts / (7 * MPD));
    if (w >= out.length) continue;
    out[w].batches++; out[w].tonnes += e.kg / 1000;
    if (qc.get(e.batchId) !== 'fail') out[w].goodTonnes += e.kg / 1000;
  }
  return out;
}

export function observedWeeklySEC(plant) {
  const en = observedWeeklyEnergy(plant), t = observedWeeklyTonnes(plant);
  return en.map((e, i) => ({ week: e.week, kWh: e.kWh, goodTonnes: t[i].goodTonnes, batches: t[i].batches, secKWhPerT: t[i].goodTonnes > 0 ? e.kWh / t[i].goodTonnes : null }));
}

// Planted waste by week and type (answer key).
export const WASTE_TYPES = ['idle_hold', 'over_soak', 'underload', 'door_open_long', 'aux_left_on', 'left_hot_weekend', 'heater_fault', 'insulation_wear', 'pump_wear'];
export function truthWeeklyWaste(plant) {
  const out = Array.from({ length: plant.cfg.weeks }, (_, w) => ({ week: w + 1, total: 0, ...Object.fromEntries(WASTE_TYPES.map(t => [t, 0])) }));
  const add = (type, ts, kWh) => { const w = Math.min(out.length - 1, Math.floor(ts / (7 * MPD))); out[w][type] += kWh; out[w].total += kWh; };
  for (const e of plant.truth.events) {
    if (!WASTE_TYPES.includes(e.type) || e.type === 'heater_fault' || e.type === 'over_soak' || e.type === 'underload' || e.type === 'door_open_long') continue;
    add(e.type, e.start, e.wasteKWh);
  }
  for (const b of plant.truth.batches) for (const t of ['heater_fault', 'over_soak', 'underload', 'door_open_long']) if (b.wasteKWh[t] > 0) add(t, b.loadStart, b.wasteKWh[t]);
  return out;
}
