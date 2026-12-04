// Sensor and data faults, injected into a copy of the observed stream.
// The fault types follow the usual taxonomy in sensor-validation literature:
// bias, drift, gain (scaling), stuck / flat-line, spikes, dropout, plus three that
// are specific to this kit: a reversed CT, an energy-counter reset and a clock
// offset between the weighing scale and the Panel Server.

import { makeRng, hashSeed } from '../rng.js';
const MPD = 1440;

export function inject(obs, faults, seed = 1) {
  const r = makeRng(hashSeed(seed, 'faults'));
  for (const f of faults) {
    const from = f.fromDay != null ? f.fromDay * MPD : 0;
    const to = f.toDay != null ? Math.min(obs.total, f.toDay * MPD) : obs.total;
    const C = obs.cols;
    switch (f.kind) {
      case 'bias':                      // constant offset on one column
        for (let i = from; i < to; i++) if (!Number.isNaN(C[f.col][i])) C[f.col][i] += f.value;
        break;
      case 'drift':                     // offset growing linearly per day
        for (let i = from; i < to; i++) if (!Number.isNaN(C[f.col][i])) C[f.col][i] += f.perDay * (i - from) / MPD;
        break;
      case 'ct_gain': {                 // wrong CT ratio: power, energy and currents all scaled
        const fd = f.feeder;
        for (let i = from; i < to; i++) {
          for (const c of [`${fd}_kW`, `${fd}_IA`, `${fd}_IB`, `${fd}_IC`]) if (C[c] && !Number.isNaN(C[c][i])) C[c][i] *= f.factor;
        }
        // energy counter integrates the scaled power from the fault onwards
        const k = C[`${fd}_kWh`]; let base = null, base0 = null;
        for (let i = from; i < to; i++) {
          if (Number.isNaN(k[i])) continue;
          if (base === null) { base = k[i]; base0 = k[i]; }
          k[i] = base0 + (k[i] - base) * f.factor;
        }
        break;
      }
      case 'ct_reversed': {             // CT fitted backwards: power negative, import counter frozen
        const fd = f.feeder, k = C[`${fd}_kWh`]; let frozen = null;
        for (let i = from; i < to; i++) {
          if (!Number.isNaN(C[`${fd}_kW`][i])) C[`${fd}_kW`][i] = -C[`${fd}_kW`][i];
          if (!Number.isNaN(k[i])) { if (frozen === null) frozen = k[i]; k[i] = frozen; }
        }
        break;
      }
      case 'stuck': {                   // reading freezes at its last value
        let v = null;
        for (let i = from; i < to; i++) { if (v === null && !Number.isNaN(C[f.col][i])) v = C[f.col][i]; if (v !== null) C[f.col][i] = v; }
        break;
      }
      case 'spikes':                    // random single-minute spikes
        for (let i = from; i < to; i++) if (!Number.isNaN(C[f.col][i]) && r.chance(f.perDay / MPD)) C[f.col][i] += (r.chance(0.5) ? 1 : -1) * f.size;
        break;
      case 'dropout':                   // readings missing
        for (const c of f.cols) for (let i = from; i < to; i++) if (r.chance(f.share ?? 1)) C[c][i] = NaN;
        break;
      case 'counter_reset': {           // meter replaced or reset: counter restarts from zero
        const k = C[`${f.feeder}_kWh`], at = f.atDay * MPD; let base = null;
        for (let i = at; i < obs.total; i++) { if (Number.isNaN(k[i])) continue; if (base === null) base = k[i]; k[i] -= base; }
        break;
      }
      case 'clock':                     // scale / tablet clock off from the Panel Server
        for (const e of obs.events) if (f.types.includes(e.type)) e.ts = Math.max(0, e.ts + f.offsetMin);
        break;
      case 'scale_bias':
        for (const e of obs.events) if (e.type === 'weigh') e.kg = Math.round(e.kg * (f.factor ?? 1) + (f.kg ?? 0));
        break;
      case 'drop_events':               // e.g. tablet offline: taps never arrive
        for (const e of obs.events) if (f.types.includes(e.type) && e.ts >= from && e.ts < to && r.chance(f.share ?? 1)) e.dropped = true;
        obs.events = obs.events.filter(e => !e.dropped);
        break;
      case 'force':                     // transmitter outputs a fixed value (e.g. a NAMUR NE43 failure current)
        for (let i = from; i < to; i++) C[f.col][i] = Number.isNaN(C[f.col][i]) ? NaN : f.value;
        break;
      case 'clip': {                    // current beyond the PowerTag's rating: readings saturate
        const fd = f.feeder, k = C[`${fd}_kWh`], vn = 240;
        const pMax = 3 * f.maxA * vn / 1000;
        let lost = 0;
        for (let i = 0; i < obs.total; i++) {
          if (i >= from && i < to) {
            for (const c of [`${fd}_IA`, `${fd}_IB`, `${fd}_IC`]) if (!Number.isNaN(C[c][i])) C[c][i] = Math.min(C[c][i], f.maxA);
            const kw = C[`${fd}_kW`][i];
            if (!Number.isNaN(kw) && kw > pMax) { lost += (kw - pMax) / 60; C[`${fd}_kW`][i] = pMax; }
          }
          if (!Number.isNaN(k[i])) k[i] -= lost;
        }
        break;
      }
      case 'meter_class': {             // every meter off by a random gain inside its accuracy class
        for (const fd of f.feeders) {
          const g = 1 + r.uni(-f.pct, f.pct) / 100;
          for (const c of [`${fd}_kW`, `${fd}_IA`, `${fd}_IB`, `${fd}_IC`]) if (C[c]) for (let i = 0; i < obs.total; i++) if (!Number.isNaN(C[c][i])) C[c][i] *= g;
          const k = C[`${fd}_kWh`]; for (let i = 0; i < obs.total; i++) if (!Number.isNaN(k[i])) k[i] *= g;
        }
        break;
      }
      default: throw new Error('unknown fault ' + f.kind);
    }
  }
  return obs;
}
