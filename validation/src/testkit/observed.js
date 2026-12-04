// Turn a finished plant run into the observed stream BatchBand reads, optionally
// with sensor faults injected first. The answer key is never part of the stream.

import { OBS_COLUMNS } from '../plant/plant.js';
import { BatchBand, recipeSheet } from '../engine/batchband.js';
import { SKUS } from '../plant/config.js';

export function copyObserved(plant) {
  const cols = {};
  for (const c of OBS_COLUMNS) cols[c] = plant.cols[c].slice();
  return { cols, events: plant.observedEvents.map(e => ({ ...e })), total: plant.total };
}

export function* rows(obs) {
  const byTs = new Map();
  for (const e of obs.events) { if (!byTs.has(e.ts)) byTs.set(e.ts, []); byTs.get(e.ts).push(e); }
  for (let i = 0; i < obs.total; i++) {
    const r = { i, events: byTs.get(i) || [] };
    for (const c of OBS_COLUMNS) { const v = obs.cols[c][i]; r[c] = Number.isNaN(v) ? null : v; }
    yield r;
  }
}

export function defaultEngineCfg(extra = {}) {
  return { recipes: recipeSheet(SKUS), ...extra };
}

// Run the engine offline over an observed stream (open loop: nobody acts on alerts).
export function runEngine(obs, engineCfg = {}) {
  const eng = new BatchBand(defaultEngineCfg(engineCfg));
  for (const r of rows(obs)) eng.ingest(r);
  return eng.finish();
}
