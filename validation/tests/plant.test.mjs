// Tests for the fake plant. Run with:  node --test tests/
// These check that the simulator is reproducible, physically sensible, keeps the
// answer key away from the observed data, and plants what it says it plants.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Plant, runPlant, MPD, OBS_COLUMNS } from '../src/plant/plant.js';
import { FEEDERS } from '../src/plant/config.js';
import { observedWeeklySEC, truthWeeklyWaste, observedWeeklyEnergy } from '../src/plant/summary.js';
import { observedWeekCsv, parseCsv } from '../src/plant/csv.js';

const plant = runPlant();                       // the default 8-week plant, shared by most tests
const weekOf = m => Math.floor(m / (7 * MPD));
const median = a => { const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length / 2)]; };
const valid = v => !Number.isNaN(v);

function fingerprint(p) {
  let h = 0;
  for (const c of OBS_COLUMNS) { const col = p.cols[c]; for (let i = 0; i < col.length; i += 97) h = (h * 31 + (valid(col[i]) ? Math.round(col[i] * 100) : -1)) | 0; }
  return `${h}:${p.truth.batches.length}:${p.observedEvents.length}`;
}

test('P01 same seed gives identical data', () => {
  assert.equal(fingerprint(runPlant()), fingerprint(plant));
});

test('P02 a different seed gives a different plant', () => {
  assert.notEqual(fingerprint(runPlant({ seed: 7 })), fingerprint(plant));
});

test('P03 observed data carries no answer-key fields', () => {
  const allowed = { weigh: ['type', 'ts', 'station', 'batchId', 'kg'], sku_tap: ['type', 'ts', 'station', 'batchId', 'sku'], qc: ['type', 'ts', 'batchId', 'result'] };
  for (const e of plant.observedEvents) {
    assert.ok(allowed[e.type], `unexpected observed event type ${e.type}`);
    for (const k of Object.keys(e)) assert.ok(allowed[e.type].includes(k), `observed ${e.type} leaks field ${k}`);
  }
  const row = plant.row(5000);
  for (const k of Object.keys(row)) assert.ok(['i', 'ts', 'events', ...OBS_COLUMNS].includes(k), `row leaks ${k}`);
});

test('P04 energy counters never go backwards and match the power readings', () => {
  for (const f of FEEDERS) {
    const kWh = plant.cols[`${f}_kWh`], kW = plant.cols[`${f}_kW`];
    let last = -Infinity;
    for (let i = 0; i < plant.total; i++) if (valid(kWh[i])) { assert.ok(kWh[i] >= last - 1e-6, `${f} counter fell at minute ${i}`); last = kWh[i]; }
    // integrate power over a gap-free day and compare with the counter
    for (let d = 0; d < plant.days; d++) {
      const a = d * MPD, b = a + MPD - 1;
      let ok = true; for (let i = a; i <= b; i++) if (!valid(kW[i]) || !valid(kWh[i])) { ok = false; break; }
      if (!ok || a === 0) continue;
      let integ = 0; for (let i = a; i <= b; i++) integ += kW[i] / 60;
      const delta = kWh[b] - kWh[a - 1];
      if (delta > 50) assert.ok(Math.abs(integ - delta) / delta < 0.01, `${f} day ${d}: integral ${integ.toFixed(1)} vs counter ${delta.toFixed(1)}`);
    }
  }
});

test('P05 temperatures and power stay physically sensible', () => {
  for (const id of ['F1', 'F2']) {
    const T = plant.cols[`${id}_tempC`], P = plant.cols[`${id}_kW`];
    for (let i = 0; i < plant.total; i++) {
      if (valid(T[i])) assert.ok(T[i] > 5 && T[i] < 895, `${id} temperature ${T[i]} at ${i}`);
      if (valid(P[i])) assert.ok(P[i] >= 0 && P[i] <= 110 * 1.03, `${id} power ${P[i]} at ${i}`);
    }
  }
  const t1 = plant.cols.T1_tempC;
  for (let i = 0; i < plant.total; i++) if (valid(t1[i])) assert.ok(t1[i] > 5 && t1[i] < 480);
});

test('P06 an empty hot furnace draws holding power of about 20-24 kW', () => {
  const vals = [];
  for (const e of plant.truth.events) if (e.type === 'idle_hold' && e.target === 'F1' && weekOf(e.start) < 2) {
    for (let i = e.start + 10; i < e.end; i++) if (valid(plant.cols.F1_kW[i]) && !plant.gridOff[i]) vals.push(plant.cols.F1_kW[i]);
  }
  const med = median(vals);
  assert.ok(med > 18 && med < 26, `median holding power ${med}`);
});

test('P07 Monday start: furnaces have cooled well below working temperature and nothing loads before 06:00', () => {
  const hotWeek = plant.cfg.waste.leftHotWeekend.map(w => `${w.furnace}:${w.afterWeek + 1}`);
  for (let w = 1; w < plant.cfg.weeks; w++) {
    const monday6 = w * 7 * MPD + 360;
    for (const id of ['F1', 'F2']) {
      if (hotWeek.includes(`${id}:${w}`)) continue;
      const T = plant.cols[`${id}_tempC`][monday6 - 1];
      if (valid(T)) assert.ok(T < 400, `${id} week ${w + 1} Monday 05:59 at ${T} C`);
    }
  }
  for (const e of plant.observedEvents) if (e.type === 'weigh') {
    const mod = e.ts % MPD, dow = Math.floor(e.ts / MPD) % 7;
    assert.ok(!(dow === 0 && mod < 360), `load on Monday before 06:00 (${e.batchId})`);
  }
});

test('P08 no loads after the Saturday 21:30 cutoff or on Sunday', () => {
  for (const e of plant.observedEvents) if (e.type === 'weigh') {
    const mod = e.ts % MPD, dow = Math.floor(e.ts / MPD) % 7;
    assert.ok(dow !== 6, `Sunday load ${e.batchId}`);
    assert.ok(!(dow === 5 && mod >= 1290), `late Saturday load ${e.batchId}`);
  }
});

test('P09 production is plausible for a two-furnace SME line', () => {
  const sec = observedWeeklySEC(plant);
  const workingDays = plant.cfg.weeks * 6;
  const good = sec.reduce((s, w) => s + w.goodTonnes, 0) / workingDays;
  const batches = sec.reduce((s, w) => s + w.batches, 0) / workingDays;
  assert.ok(good > 7 && good < 11, `good tonnes per working day ${good.toFixed(2)}`);
  assert.ok(batches > 12 && batches < 20, `batches per working day ${batches.toFixed(1)}`);
});

test('P10 baseline SEC in weeks 1-4 is about 450 kWh per good tonne', () => {
  const s = observedWeeklySEC(plant).slice(0, 4);
  const sec = s.reduce((a, w) => a + w.kWh, 0) / s.reduce((a, w) => a + w.goodTonnes, 0);
  assert.ok(sec > 420 && sec < 480, `SEC ${sec.toFixed(1)}`);
});

test('P11 every kind of planted waste and decline is present', () => {
  const n = t => plant.truth.events.filter(e => e.type === t).length;
  assert.ok(n('idle_hold') >= 100, `idle holds ${n('idle_hold')}`);
  assert.ok(n('over_soak') >= 50, `over-soaks ${n('over_soak')}`);
  assert.ok(n('underload') >= 20, `underloads ${n('underload')}`);
  assert.ok(n('door_open_long') >= 10, `long door openings ${n('door_open_long')}`);
  assert.ok(n('aux_left_on') >= 2, `aux left on ${n('aux_left_on')}`);
  assert.equal(n('left_hot_weekend'), 1);
  assert.equal(n('heater_degradation'), 1);
  assert.ok(n('insulation_wear') >= 1 && n('pump_wear') >= 1);
});

test('P12 planted waste is 6-15% of plant energy', () => {
  const en = observedWeeklyEnergy(plant).reduce((s, w) => s + w.kWh, 0);
  const waste = truthWeeklyWaste(plant).reduce((s, w) => s + w.total, 0);
  const share = waste / en;
  assert.ok(share > 0.06 && share < 0.15, `waste share ${(share * 100).toFixed(1)}%`);
});

test('P13 over-soaked batches really soaked past the standard', () => {
  const over = plant.truth.batches.filter(b => b.flags.includes('over_soak'));
  assert.ok(over.length > 0);
  for (const b of over) assert.ok(b.actualSoakMin - b.stdSoakMin >= 15, `${b.batchId} soaked ${b.actualSoakMin} vs ${b.stdSoakMin}`);
});

test('P14 underloaded batches are 35-55% full', () => {
  const u = plant.truth.batches.filter(b => b.underload);
  assert.ok(u.length > 0);
  for (const b of u) assert.ok(b.loadFraction >= 0.34 && b.loadFraction <= 0.56, `${b.batchId} at ${b.loadFraction}`);
});

function weeklyImbalance(id, week) {
  const a = week * 7 * MPD, b = a + 7 * MPD, out = [];
  for (let i = a; i < b; i++) {
    const A = plant.cols[`${id}_IA`][i], B = plant.cols[`${id}_IB`][i], C = plant.cols[`${id}_IC`][i];
    if (!valid(A) || !valid(B) || !valid(C)) continue;
    const mean = (A + B + C) / 3;
    if (mean < 60) continue;                       // only when the heaters are working hard
    out.push(Math.max(Math.abs(A - mean), Math.abs(B - mean), Math.abs(C - mean)) / mean);
  }
  return median(out);
}

test('P15 the failing heater on F1 shows up as phase imbalance; F2 stays balanced', () => {
  for (let w = 0; w < 5; w++) assert.ok(weeklyImbalance('F1', w) < 0.03, `F1 week ${w + 1}`);
  assert.ok(weeklyImbalance('F1', 7) > 0.05, `F1 week 8 imbalance ${weeklyImbalance('F1', 7)}`);
  for (let w = 0; w < 8; w++) assert.ok(weeklyImbalance('F2', w) < 0.03, `F2 week ${w + 1}`);
});

test('P16 worn insulation on F2 raises holding power by 10% or more', () => {
  const ratio = (week) => {
    const v = [];
    for (const e of plant.truth.events) if (e.type === 'idle_hold' && e.target === 'F2' && weekOf(e.start) === week) {
      for (let i = e.start + 10; i < e.end; i++) {
        const p = plant.cols.F2_kW[i], T = plant.cols.F2_tempC[i];
        if (valid(p) && valid(T) && !plant.gridOff[i] && T > 800) v.push(p / (T - plant._ambient(i)));
      }
    }
    return median(v);
  };
  const early = ratio(1), late = ratio(7);
  assert.ok(late / early > 1.10, `holding power per degree rose only ${(100 * (late / early - 1)).toFixed(1)}%`);
});

test('P17 the product mix is lighter in weeks 5-8', () => {
  const share = (a, b) => { const bs = plant.truth.batches.filter(x => weekOf(x.loadStart) >= a && weekOf(x.loadStart) < b); return bs.filter(x => x.family === 'XL').length / bs.length; };
  assert.ok(share(4, 8) < share(0, 4) * 0.8, `XL share ${share(0, 4).toFixed(3)} -> ${share(4, 8).toFixed(3)}`);
});

test('P18 messy reality is present: power cuts, data gaps, missed and wrong taps', () => {
  const n = t => plant.truth.events.filter(e => e.type === t).length;
  assert.ok(n('power_cut') >= 3 && n('data_gap') >= 8 && n('missed_tap') > 0 && n('wrong_tap') > 0);
  const gap = plant.truth.events.find(e => e.type === 'data_gap' && e.target !== 'gateway' && e.start > MPD);
  const col = plant.cols[`${gap.target}_kW`];
  for (let i = gap.start; i < gap.end; i++) assert.ok(Number.isNaN(col[i]), 'reading should be missing during a gap');
});

test('P19 during a power cut every feeder reads zero', () => {
  const cut = plant.truth.events.find(e => e.type === 'power_cut');
  for (let i = cut.start + 1; i < Math.min(cut.end, plant.total); i++) for (const f of FEEDERS) {
    const v = plant.cols[`${f}_kW`][i];
    if (valid(v)) assert.equal(v, 0, `${f} at ${v} during a power cut`);
  }
});

test('P20 the weekly CSV export round-trips', () => {
  const rows = parseCsv(observedWeekCsv(plant, 1));
  assert.equal(rows.length, 7 * MPD);
  for (const i of [0, 777, 5000, 10079]) {
    for (const c of ['F1_kW', 'F2_tempC', 'F1_IB']) {
      const v = plant.cols[c][i];
      if (valid(v)) assert.ok(Math.abs(Number(rows[i][c]) - v) < 0.06, `${c} row ${i}`);
      else assert.equal(rows[i][c], '');
    }
  }
});

test('P21 closed loop: when idle alerts are acted on, idle waste falls and output holds', () => {
  // An "oracle" that cheats by reading the answer key. It only checks that the
  // simulator responds to actions; the real BatchBand detector replaces it later.
  const oracle = (row, p) => {
    if (row.i < 4 * 7 * MPD) return [];
    return p.F.filter(f => f.state === 'IDLE' && f.idle && row.i === f.idle.normalEnd + 5).map(f => ({ type: 'load_next', target: f.id }));
  };
  const withAlerts = new Plant().run(oracle);
  const idle = p => p.truth.events.filter(e => e.type === 'idle_hold' && weekOf(e.start) >= 4).reduce((s, e) => s + e.wasteKWh, 0);
  const tonnes = p => p.observedEvents.filter(e => e.type === 'weigh' && weekOf(e.ts) >= 4).reduce((s, e) => s + e.kg, 0);
  assert.ok(idle(withAlerts) < 0.6 * idle(plant), `idle waste ${idle(plant).toFixed(0)} -> ${idle(withAlerts).toFixed(0)} kWh`);
  assert.ok(tonnes(withAlerts) > 0.97 * tonnes(plant), 'output should not fall');
});
