// The fake plant: a minute-by-minute simulation of a two-furnace fastener
// heat-treatment line. It produces two things that are kept strictly apart:
//
//   observed  - what BatchBand would really receive: PowerTag power, energy and
//               phase currents, furnace temperatures, door switches, scale
//               weighings, operator SKU taps and QC results. Noisy, with gaps.
//   truth     - the answer key: every batch's real SKU and soak, and every piece
//               of planted waste with the energy it cost. BatchBand never sees it.
//
// Physics: each furnace is a lumped thermal mass with losses to ambient, a PI
// temperature controller with a power limit, extra losses while the door is
// open, and a steel load that heats up through a coupling coefficient.

import { makeRng, hashSeed } from '../rng.js';
import { DEFAULT_CONFIG, SKUS, FEEDERS } from './config.js';

export const MPD = 1440;                 // minutes per day
const SUB = 4;                           // physics sub-steps per minute
const DT_H = 1 / 60 / SUB;               // hours per sub-step

const clamp = (x, a, b) => Math.min(Math.max(x, a), b);

function deepMerge(base, over) {
  if (over === undefined) return base;
  if (Array.isArray(base) || Array.isArray(over) || typeof base !== 'object' || base === null) return over;
  const out = { ...base };
  for (const k of Object.keys(over)) out[k] = deepMerge(base[k], over[k]);
  return out;
}

export function makeConfig(user = {}) {
  return deepMerge(JSON.parse(JSON.stringify(DEFAULT_CONFIG)), user);
}

export function minuteToIso(startDate, m) {
  const [y, mo, d] = startDate.split('-').map(Number);
  return new Date(Date.UTC(y, mo - 1, d) + m * 60000).toISOString().slice(0, 16);
}

// Observed columns written every minute.
export const OBS_COLUMNS = [
  ...FEEDERS.map(f => `${f}_kW`),
  ...FEEDERS.map(f => `${f}_kWh`),
  'F1_IA', 'F1_IB', 'F1_IC', 'F2_IA', 'F2_IB', 'F2_IC', 'T1_IA', 'T1_IB', 'T1_IC',
  'F1_tempC', 'F2_tempC', 'T1_tempC', 'F1_door', 'F2_door',
  'V_A', 'V_B', 'V_C',
];

export class Plant {
  constructor(userCfg = {}) {
    const cfg = this.cfg = makeConfig(userCfg);
    this.days = cfg.weeks * 7;
    this.total = this.days * MPD;
    this.m = 0;
    this.skuByName = Object.fromEntries(SKUS.map(s => [s.sku, s]));
    this.rNoise = makeRng(hashSeed(cfg.seed, 'noise'));
    this.rVolt = makeRng(hashSeed(cfg.seed, 'volt'));
    this.vpu = [1, 1, 1];
    this.F = cfg.hardening.map(fc => this._newFurnace(fc));
    this.T1 = { id: 'T1', cfg: cfg.tempering, Tf: this._ambient(0), I: 0, heaterEnabled: false, loads: [], queue: [], phaseFactors: this._phaseFactors('T1') };
    this.trueKWh = Object.fromEntries(FEEDERS.map(f => [f, 0]));
    this.batchSeq = 0;
    this.truth = { batches: [], events: [] };
    this.observedEvents = [];
    this.pending = [];
    this.actions = [];
    this.cols = {};
    for (const c of OBS_COLUMNS) {
      this.cols[c] = c.endsWith('_kWh') ? new Float64Array(this.total) : new Float32Array(this.total);
    }
    this._weekMix = this._planMix();
    this._planContext();
  }

  // ---------- calendar ----------
  cal(m) {
    const day = Math.floor(m / MPD), mod = m % MPD;
    return { day, mod, dow: day % 7, week: Math.floor(day / 7) }; // dow 0 = Monday
  }
  inWorkWindow(m) {
    const { dow, mod } = this.cal(m);
    if (dow === 6) return false;
    if (dow === 0 && mod < this.cfg.calendar.mondayStartMin) return false;
    return true;
  }
  loadingAllowed(m) {
    const { dow, mod } = this.cal(m);
    if (!this.inWorkWindow(m)) return false;
    return !(dow === 5 && mod >= this.cfg.calendar.saturdayCutoffMin);
  }
  nextMondayStart(m) {
    const { day } = this.cal(m);
    const nextMonday = (Math.floor(day / 7) + 1) * 7;
    return nextMonday * MPD + this.cfg.calendar.mondayStartMin;
  }
  _ambient(m) {
    const a = this.cfg.ambient;
    const dayF = m / MPD;
    const mean = a.startMeanC + (a.endMeanC - a.startMeanC) * dayF / this.days;
    const hour = (m % MPD) / 60;
    return mean + a.dailySwingC * Math.cos(2 * Math.PI * (hour - 15) / 24);
  }
  _r(...key) { return makeRng(hashSeed(this.cfg.seed, ...key)); }

  // ---------- setup ----------
  _phaseFactors(id) {
    const r = this._r('phase', id), mm = this.cfg.equipment.phaseMismatch;
    return [1 + r.uni(-mm, mm), 1 + r.uni(-mm, mm), 1 + r.uni(-mm, mm)];
  }
  _newFurnace(fc) {
    return {
      id: fc.id, cfg: fc, Tf: this._ambient(0), I: 0, sp: 860,
      state: 'OFF', heaterEnabled: false, doorOpen: false, load: null,
      timer: 0, nextLoadAt: 0, idle: null, batchIdx: 0, gapIdx: 0,
      offAt: -1e9, washerUntil: -1, boostUntil: -1,
      phaseFactors: this._phaseFactors(fc.id), uaFactor: 1, pmaxFactor: 1, faultX: 0,
      weekend: null, auxLeftOn: null, coldStart: null,
    };
  }
  _planMix() {
    const pd = this.cfg.process.mixDrift;
    const mixes = [];
    for (let w = 0; w < this.cfg.weeks; w++) {
      const r = this._r('mix', w);
      mixes.push(SKUS.map(s => s.baseMix * Math.exp(r.normal(0, 0.25)) * (w >= pd.fromWeek ? pd.multipliers[s.family] : 1)));
    }
    return mixes;
  }
  _planContext() {
    const c = this.cfg.context, r = this._r('context');
    this.gridOff = new Uint8Array(this.total);
    for (let d = 0; d < this.days; d++) {
      if (r.chance(c.powerCutProbPerDay)) {
        const start = d * MPD + r.int(0, MPD - 1), len = r.int(c.powerCutMin[0], c.powerCutMin[1]);
        for (let m = start; m < Math.min(this.total, start + len); m++) this.gridOff[m] = 1;
        this.truth.events.push({ type: 'power_cut', target: 'plant', start, end: start + len, minutes: len, wasteKWh: 0, note: 'grid outage, all feeders at zero' });
      }
    }
    this.gap = Object.fromEntries(FEEDERS.map(f => [f, new Uint8Array(this.total)]));
    for (let w = 0; w < this.cfg.weeks; w++) {
      const n = r.int(c.dataGapsPerWeek[0], c.dataGapsPerWeek[1]);
      for (let i = 0; i < n; i++) {
        const start = w * 7 * MPD + r.int(0, 7 * MPD - 1), len = r.int(c.dataGapMin[0], c.dataGapMin[1]);
        const gateway = r.chance(c.gatewayGapShare);
        const targets = gateway ? FEEDERS : [r.pick(FEEDERS)];
        for (const f of targets) for (let m = start; m < Math.min(this.total, start + len); m++) this.gap[f][m] = 1;
        this.truth.events.push({ type: 'data_gap', target: gateway ? 'gateway' : targets[0], start, end: start + len, minutes: len, wasteKWh: 0, note: gateway ? 'all readings missing' : 'one sensor missing' });
      }
    }
    // material waits: one per furnace-day at most
    this.materialWait = {};
    for (const f of this.F) for (let d = 0; d < this.days; d++) {
      const rr = this._r('material', f.id, d);
      if (d % 7 < 6 && rr.chance(this.cfg.waste.materialWait.probPerDay)) this.materialWait[`${f.id}:${d}`] = { at: d * MPD + rr.int(420, 1260), used: false };
    }
  }

  // ---------- public API ----------
  // Apply an operator action (from an alert). Returns true if the operator complied.
  act(action) {
    const m = this.m, rc = this.cfg.response;
    const r = this._r('act', action.type, action.target, m);
    const complied = r.chance(rc.compliance);
    const delay = r.int(rc.responseMin[0], rc.responseMin[1]);
    this.actions.push({ ...action, at: m, complied, delay });
    if (!complied) return false;
    const f = this.F.find(x => x.id === action.target);
    if (action.type === 'load_next' && f && f.state === 'IDLE' && this.loadingAllowed(m)) {
      // an alert cannot conjure up material that has not arrived
      if (f.idle && f.idle.cause && f.idle.cause.includes('waiting for material')) { this.actions[this.actions.length - 1].blocked = 'no material'; return false; }
      f.nextLoadAt = Math.min(f.nextLoadAt, m + delay);
    } else if (action.type === 'end_soak' && f && f.state === 'SOAK') {
      const due = f.load.stdSoak + f.load.soakVar - f.load.soakElapsed;
      f.timer = Math.min(f.timer, Math.max(delay, due));
    } else if (action.type === 'switch_off' && f && f.weekend) {
      f.weekend.switchOffAt = m + delay;
    } else if (action.type === 'aux_off') {
      const line = this.F.find(x => `${x.id}AUX` === action.target);
      if (line && line.auxLeftOn) line.auxLeftOn.end = Math.min(line.auxLeftOn.end, m + delay);
    }
    return true;
  }

  // Run one minute. Returns the minute index that was written.
  stepMinute() {
    const m = this.m;
    if (m >= this.total) return -1;
    const amb = this._ambient(m);
    const gridOn = !this.gridOff[m];
    this._equipment(m);
    for (const f of this.F) this._schedule(f, m);
    this._scheduleT1(m);

    const minute = { heater: {}, loss: {}, door: {}, phaseKWh: {} };
    for (const f of this.F) this._physics(f, amb, gridOn, minute);
    this._physicsT1(amb, gridOn, minute);
    const aux = this._aux(m, gridOn);
    this._attribute(m, amb, minute, aux);
    this._observe(m, minute, aux, gridOn);
    this.m++;
    return m;
  }

  run(controller) {
    while (this.m < this.total) {
      const i = this.stepMinute();
      if (controller) {
        const acts = controller(this.row(i), this) || [];
        for (const a of acts) this.act(a);
      }
    }
    this._finishOpenEvents();
    return this;
  }

  row(i) {
    const o = { i, ts: minuteToIso(this.cfg.startDate, i) };
    for (const c of OBS_COLUMNS) { const v = this.cols[c][i]; o[c] = Number.isNaN(v) ? null : v; }
    o.events = this._eventsAt(i);
    return o;
  }
  _eventsAt(i) {
    if (!this._evIndex) this._evIndex = new Map();
    return this._evIndex.get(i) || [];
  }

  // ---------- equipment decline ----------
  // Phase voltages (per unit) at the board for this minute.
  _supply(m) {
    const s = this.cfg.supply, day = m / MPD;
    let base = s.voltagePu;
    if (s.sag && day >= s.sag.fromDay && day < s.sag.toDay) base = s.sag.pu;
    const v = [base, base, base];
    const u = s.unbalance;
    if (u && day >= u.fromDay && day < (u.toDay ?? 1e9)) {
      // NEMA-style unbalance: one phase high by u, the other two low by u/2 (average unchanged)
      const k = 'ABC'.indexOf(u.phase || 'A');
      for (let i = 0; i < 3; i++) v[i] = base * (i === k ? 1 + u.pct / 100 : 1 - u.pct / 200);
    }
    return v;
  }

  _equipment(m) {
    const e = this.cfg.equipment, day = m / MPD;
    this.vpu = this._supply(m);
    const v2 = this.vpu.map(v => v * v);
    // a resistive element delivers power in proportion to voltage squared
    this.voltFactor = (v2[0] + v2[1] + v2[2]) / 3;
    const pf = this.cfg.processFaults.setpointOffset;
    for (const f of this.F) {
      if (f.id === e.heaterFault.furnace) {
        const x = day < e.heaterFault.startDay ? 0 : e.heaterFault.maxLoss * clamp((day - e.heaterFault.startDay) / e.heaterFault.rampDays, 0, 1);
        f.faultX = x;
        if (x > 0 && !this._faultLogged) { this._faultLogged = true; this.truth.events.push({ type: 'heater_degradation', target: f.id, start: m, end: this.total, minutes: this.total - m, wasteKWh: 0, note: `phase ${e.heaterFault.phase} element losing up to ${Math.round(e.heaterFault.maxLoss * 100)}% output` }); }
      }
      const fb = 'ABC'.indexOf(e.heaterFault.phase || 'B');
      f.phaseCap = v2.map((x, i) => x * (f.id === e.heaterFault.furnace && i === fb ? 1 - f.faultX : 1));
      f.pmaxFactor = (f.phaseCap[0] + f.phaseCap[1] + f.phaseCap[2]) / 3;
      const off = pf && f.id === pf.furnace && day >= pf.fromDay && day < pf.toDay ? pf.offsetC : 0;
      if (off !== (f.spOffset || 0)) {
        if (off && !f.spOffsetLogged) { f.spOffsetLogged = true; this.truth.events.push({ type: 'setpoint_offset', target: f.id, start: m, end: Math.round(pf.toDay * MPD), minutes: Math.round(pf.toDay * MPD) - m, wasteKWh: 0, note: `controller holding ${off} C off the recipe` }); }
        f.sp += off - (f.spOffset || 0); f.spOffset = off;
      }
      if (f.id === e.insulationWear.furnace) {
        f.uaFactor = day < e.insulationWear.startDay ? 1 : 1 + (e.insulationWear.endFactor - 1) * clamp((day - e.insulationWear.startDay) / (this.days - e.insulationWear.startDay), 0, 1);
      }
    }
  }

  // ---------- hardening furnace schedule (state machine) ----------
  _schedule(f, m) {
    const sp = this.cfg.process;
    // a planned switch-off during a left-hot weekend (closed-loop only)
    if (f.weekend && f.weekend.switchOffAt !== undefined && m >= f.weekend.switchOffAt && f.state === 'IDLE') {
      this._endWeekendHold(f, m);
      this._switchOff(f, m);
    }
    switch (f.state) {
      case 'OFF':
        if (this.loadingAllowed(m)) {
          f.heaterEnabled = true; f.state = 'WARMUP'; f.I = 0;
          const { day } = this.cal(m);
          const r = this._r('early', f.id, day), em = this.cfg.context.earlyMondayLoad;
          f.coldStart = { start: m, startTempC: f.Tf, earlyLoadAt: r.chance(em.prob) ? r.uni(em.tempC[0], em.tempC[1]) : null };
        }
        break;
      case 'WARMUP':
        if (f.coldStart.earlyLoadAt && f.Tf >= f.coldStart.earlyLoadAt && this.loadingAllowed(m)) {
          this._closeColdStart(f, m, true);
          this._beginLoading(f, m);
        } else if (f.Tf >= f.sp - 5) {
          this._closeColdStart(f, m, false);
          this._enterIdle(f, m, true);
        }
        break;
      case 'IDLE':
        if (!this.loadingAllowed(m)) {
          const { week } = this.cal(m);
          const hot = this.cfg.waste.leftHotWeekend.some(w => w.furnace === f.id && w.afterWeek === week);
          if (hot && !f.weekend) {
            this._closeIdle(f, m);
            this._startWeekendHold(f, m);
          } else if (!f.weekend) {
            this._closeIdle(f, m);
            this._switchOff(f, m);
          }
        } else if (f.weekend) {
          this._endWeekendHold(f, m);
          this._enterIdle(f, m, true);
        } else if (m >= f.nextLoadAt) {
          this._closeIdle(f, m);
          this._beginLoading(f, m);
        }
        break;
      case 'LOADING':
        f.load.doorElapsed++;
        if (--f.timer <= 0) {
          f.doorOpen = false; f.state = 'HEATING';
          f.load.doorCloseAt = m;
          f.load.snapshot = { Tf: f.Tf, T: f.load.T, I: f.I };
        }
        break;
      case 'HEATING':
        if (f.load.T >= f.sp - 12 && f.Tf >= f.sp - 8) {
          f.state = 'SOAK'; f.load.soakStart = m; f.timer = f.load.soakPlanned; f.load.soakElapsed = 0;
          this._heaterFaultWaste(f, m);
        }
        break;
      case 'SOAK':
        if (!this.gridOff[m]) { f.timer--; f.load.soakElapsed++; }
        if (f.timer <= 0) this._beginUnloading(f, m);
        break;
      case 'UNLOADING':
        if (--f.timer <= 0) { f.doorOpen = false; this._enterIdle(f, m, false); }
        break;
    }
  }

  _switchOff(f, m) {
    f.heaterEnabled = false; f.state = 'OFF'; f.I = 0; f.offAt = m;
    const { week } = this.cal(m);
    const r = this._r('auxon', f.id, week);
    if (r.chance(this.cfg.waste.auxLeftOnWeekend.prob)) {
      f.auxLeftOn = { start: m + this.cfg.aux.offLagMin, end: this.nextMondayStart(m), kWh: 0 };
    }
  }

  _closeColdStart(f, m, early) {
    this.truth.events.push({ type: 'cold_start', target: f.id, start: f.coldStart.start, end: m, minutes: m - f.coldStart.start, wasteKWh: 0, note: early ? `first load at ${f.Tf.toFixed(0)} C, before full temperature` : 'warm-up after shutdown' });
    f.coldStart = null;
  }

  _enterIdle(f, m, normalOnly) {
    const p = this.cfg.process, w = this.cfg.waste;
    const r = this._r('gap', f.id, f.gapIdx++);
    const normal = r.int(p.normalGapMin[0], p.normalGapMin[1]);
    let extra = 0; const causes = [];
    if (!normalOnly) {
      if (r.chance(w.idleHold.prob)) { extra += r.int(w.idleHold.extraMin[0], w.idleHold.extraMin[1]); causes.push('no load ready'); }
      const { day } = this.cal(m);
      const horizon = m + normal + extra + 5;
      const crosses = this.cfg.calendar.shiftChangesMin.some(s => { const b = day * MPD + s; return b >= m && b <= horizon; });
      if (crosses && r.chance(w.shiftChange.prob)) { extra += r.int(w.shiftChange.extraMin[0], w.shiftChange.extraMin[1]); causes.push('shift handover'); }
      const mw = this.materialWait[`${f.id}:${day}`];
      if (mw && !mw.used && m >= mw.at) { mw.used = true; extra += r.int(w.materialWait.extraMin[0], w.materialWait.extraMin[1]); causes.push('waiting for material'); }
    }
    f.state = 'IDLE';
    f.nextLoadAt = m + normal + extra;
    f.idle = { start: m, normalEnd: m + normal, plannedEnd: m + normal + extra, cause: causes.join(' + ') || null, kWh: 0, minutes: 0 };
  }

  _closeIdle(f, m) {
    const id = f.idle;
    if (id && id.minutes > 0) {
      this.truth.events.push({ type: 'idle_hold', target: f.id, start: id.normalEnd, end: m, minutes: id.minutes, wasteKWh: id.kWh, note: id.cause || 'held hot past the normal changeover' });
    }
    f.idle = null;
  }

  _startWeekendHold(f, m) {
    // Counterfactual: what switching off and doing a Monday cold start would have cost.
    const until = this.nextMondayStart(m);
    const cf = this._shadowWeekend(f, m, until);
    f.weekend = { start: m, until, kWh: 0, cfKWh: cf };
  }
  _endWeekendHold(f, m) {
    const wk = f.weekend;
    this.truth.events.push({ type: 'left_hot_weekend', target: f.id, start: wk.start, end: m, minutes: m - wk.start, wasteKWh: Math.max(0, wk.kWh - wk.cfKWh), note: `held at temperature over the weekend (${wk.kWh.toFixed(0)} kWh) instead of a Monday cold start (${wk.cfKWh.toFixed(0)} kWh)` });
    f.weekend = null;
  }

  _beginLoading(f, m) {
    const p = this.cfg.process, w = this.cfg.waste, ctx = this.cfg.context;
    const r = this._r('batch', f.id, f.batchIdx++);
    const { week } = this.cal(m);
    const sku = r.weighted(SKUS, this._weekMix[Math.min(week, this._weekMix.length - 1)]);
    const underload = r.chance(w.underload.prob);
    const kg = underload ? f.cfg.capacityKg * r.uni(w.underload.frac[0], w.underload.frac[1]) : r.uni(sku.packKg[0], sku.packKg[1]);
    const doorNormal = r.int(p.doorMin[0], p.doorMin[1]);
    const doorExtra = r.chance(w.doorOpenLong.prob) ? r.int(w.doorOpenLong.extraMin[0], w.doorOpenLong.extraMin[1]) : 0;
    const soakVar = r.int(p.soakVariationMin[0], p.soakVariationMin[1]);
    const overSoak = r.chance(w.overSoak.prob) ? r.int(w.overSoak.extraMin[0], w.overSoak.extraMin[1]) : 0;
    const qcReject = r.chance(f.faultX > 0.15 ? ctx.qcFaultRejectProb : ctx.qcRejectProb);
    const tapRoll = r.next();
    const tapDelay = r.int(0, 2);
    const wrongSku = r.pick(SKUS.filter(s => s.sku !== sku.sku && Math.abs(SKUS.indexOf(s) - SKUS.indexOf(sku)) === 1));
    const amb = this._ambient(m);
    const batchId = 'B' + String(++this.batchSeq).padStart(4, '0');
    f.sp = sku.sp + (f.spOffset || 0);
    f.load = {
      batchId, sku: sku.sku, family: sku.family, kg, T: amb + r.uni(-1, 3), Tcharge: 0, stdSoak: sku.soakMin, soakVar, overSoak,
      soakPlanned: sku.soakMin + soakVar + overSoak, doorNormal, doorExtra, doorElapsed: 0, underload, qcReject,
      loadStart: m, Tinit: f.Tf, kWh: 0, heatKWh: 0, soakKWh: 0, fixedKWh: 0,
      waste: { over_soak: 0, door_open_long: 0, underload: 0, heater_fault: 0, insulation_wear: 0 },
    };
    f.load.Tcharge = f.load.T;
    f.state = 'LOADING'; f.doorOpen = true; f.timer = doorNormal + doorExtra;

    // observed events: the scale weighs the basket, the operator taps the SKU
    const nz = this.rNoise;
    this._emit({ type: 'weigh', ts: m, station: f.id, batchId, kg: Math.round(kg + nz.normal(0, this.cfg.noise.scaleKg)) });
    if (tapRoll >= ctx.missedTapProb) {
      const wrong = tapRoll < ctx.missedTapProb + ctx.wrongTapProb;
      this._emit({ type: 'sku_tap', ts: m + tapDelay, station: f.id, batchId, sku: wrong ? wrongSku.sku : sku.sku });
      if (wrong) this.truth.events.push({ type: 'wrong_tap', target: f.id, start: m, end: m, minutes: 0, wasteKWh: 0, batchId, note: `operator tapped ${wrongSku.sku}, real ${sku.sku}` });
    } else {
      this.truth.events.push({ type: 'missed_tap', target: f.id, start: m, end: m, minutes: 0, wasteKWh: 0, batchId, note: 'no SKU confirmed' });
    }
  }

  _beginUnloading(f, m) {
    const L = f.load, fc = f.cfg;
    // underload waste: the batch's fixed energy (losses + door) that a full basket would have shared
    const nominalKg = 0.85 * fc.capacityKg;
    if (L.underload) L.waste.underload = L.fixedKWh * Math.max(0, 1 - L.kg / nominalKg);
    const wasteTotal = Object.values(L.waste).reduce((s, x) => s + x, 0);
    const flags = Object.entries(L.waste).filter(([, v]) => v > 0.5).map(([k]) => k);
    this.truth.batches.push({
      batchId: L.batchId, furnace: f.id, sku: L.sku, family: L.family, kg: +L.kg.toFixed(1),
      loadStart: L.loadStart, doorCloseAt: L.doorCloseAt, soakStart: L.soakStart, soakEnd: m,
      TinitC: +L.Tinit.toFixed(1), TchargeC: +L.Tcharge.toFixed(1), spC: f.sp,
      stdSoakMin: L.stdSoak, actualSoakMin: m - L.soakStart, overSoakPlannedMin: L.overSoak, doorExtraMin: L.doorExtra,
      kWh: +L.kWh.toFixed(2), heatUpKWh: +L.heatKWh.toFixed(2), soakKWh: +L.soakKWh.toFixed(2),
      underload: L.underload, loadFraction: +(L.kg / fc.capacityKg).toFixed(3), heaterFaultLoss: +f.faultX.toFixed(3),
      wasteKWh: Object.fromEntries(Object.entries(L.waste).map(([k, v]) => [k, +v.toFixed(2)])), wasteTotalKWh: +wasteTotal.toFixed(2),
      flags, qcPass: !L.qcReject,
    });
    for (const [type, v] of Object.entries(L.waste)) {
      if (v > 0.5 && type !== 'insulation_wear') this.truth.events.push({ type, target: f.id, start: L.loadStart, end: m, minutes: type === 'over_soak' ? Math.max(0, (m - L.soakStart) - L.stdSoak - L.soakVar) : type === 'door_open_long' ? L.doorExtra : m - L.loadStart, wasteKWh: +v.toFixed(2), batchId: L.batchId, note: type === 'underload' ? `basket at ${Math.round(100 * L.kg / fc.capacityKg)}% of capacity` : '' });
    }
    this._emit({ type: 'qc', ts: m + this._r('qc', L.batchId).int(150, 240), batchId: L.batchId, result: L.qcReject ? 'fail' : 'pass' });
    // the batch leaves: quench, wash, then the tempering furnace
    const tr = this.cfg.tempering.transferMin;
    this.T1.queue.push({ batchId: L.batchId, kg: L.kg, enterAt: m + this._r('xfer', L.batchId).int(tr[0], tr[1]) });
    f.boostUntil = m + this.cfg.aux.quenchBoostMin;
    f.washerStart = m + 5; f.washerUntil = m + 5 + this.cfg.aux.washerMin;
    f.load = null; f.state = 'UNLOADING'; f.doorOpen = true; f.timer = this.cfg.process.unloadDoorMin;
  }

  _heaterFaultWaste(f, m) {
    const L = f.load;
    if (f.faultX < 0.01 || !L.snapshot) return;
    // Was there a power cut during heat-up? Then the comparison is not clean; skip.
    for (let i = L.doorCloseAt; i < m; i++) if (this.gridOff[i]) return;
    const full = this._shadowHeatup(f, L, this.voltFactor);   // same supply, healthy element
    L.waste.heater_fault = Math.max(0, L.heatKWh - full);
  }

  // Re-run the heat-up of the current load with a healthy heater bank, from the
  // moment the door closed, to price the energy the fault cost.
  _shadowHeatup(f, L, pmaxFactor) {
    const fc = f.cfg, ctl = this.cfg.control;
    let Tf = L.snapshot.Tf, T = L.snapshot.T, I = L.snapshot.I, kWh = 0;
    const k = fc.loadCouplingKwPerK * Math.pow(L.kg / 500, 0.7), cap = L.kg * fc.cpKJperKgK / 3600;
    for (let mm = L.doorCloseAt; mm < L.doorCloseAt + 600; mm++) {
      if (T >= f.sp - 12 && Tf >= f.sp - 8) break;
      const amb = this._ambient(mm);
      for (let s = 0; s < SUB; s++) {
        const ua = fc.lossKwPerK * f.uaFactor, loss = ua * (Tf - amb), q = k * (Tf - T);
        const err = f.sp - Tf, u = loss + ctl.kp * err + I, pmax = fc.pMaxKw * pmaxFactor;
        const P = clamp(u, 0, pmax);
        if (u > 0 && u < pmax) I = clamp(I + ctl.ki * err * DT_H, -ctl.iMax, ctl.iMax);
        Tf += (P - loss - q) * DT_H / fc.thermalMassKWhPerK; T += q * DT_H / cap; kWh += P * DT_H;
      }
    }
    return kWh;
  }

  // Counterfactual weekend: heater off from `start` until Monday 06:00, then a cold start.
  _shadowWeekend(f, start, until) {
    const fc = f.cfg, ctl = this.cfg.control;
    let Tf = f.Tf, I = 0, kWh = 0;
    for (let mm = start; mm < until + 900; mm++) {
      const amb = this._ambient(mm), on = mm >= until;
      if (on && Tf >= f.sp - 5) break;
      for (let s = 0; s < SUB; s++) {
        const loss = fc.lossKwPerK * f.uaFactor * (Tf - amb);
        let P = 0;
        if (on) { const err = f.sp - Tf, u = loss + ctl.kp * err + I, pmax = fc.pMaxKw * f.pmaxFactor; P = clamp(u, 0, pmax); if (u > 0 && u < pmax) I = clamp(I + ctl.ki * err * DT_H, -ctl.iMax, ctl.iMax); }
        Tf += (P - loss) * DT_H / fc.thermalMassKWhPerK; kWh += P * DT_H;
      }
    }
    return kWh;
  }

  // ---------- tempering furnace (continuous) ----------
  _scheduleT1(m) {
    const t = this.T1;
    const busy = t.loads.length > 0 || t.queue.length > 0;
    if (!t.heaterEnabled && (this.inWorkWindow(m) && this.loadingAllowed(m) || busy)) { t.heaterEnabled = true; t.I = 0; }
    if (t.heaterEnabled && !busy && !this.loadingAllowed(m) && !this.F.some(f => f.state !== 'OFF' && f.state !== 'IDLE')) { t.heaterEnabled = false; t.I = 0; }
    while (t.queue.length && t.queue[0].enterAt <= m) {
      const q = t.queue.shift();
      t.loads.push({ batchId: q.batchId, kg: q.kg, T: t.cfg.entryTempC, leaveAt: m + t.cfg.residenceMin });
    }
    t.loads = t.loads.filter(l => l.leaveAt > m);
  }

  // ---------- physics ----------
  _physics(f, amb, gridOn, minute) {
    const fc = f.cfg, ctl = this.cfg.control;
    let heat = 0, lossE = 0, doorE = 0;
    const k = f.load ? fc.loadCouplingKwPerK * Math.pow(f.load.kg / 500, 0.7) : 0;
    const cap = f.load ? f.load.kg * fc.cpKJperKgK / 3600 : 1;
    for (let s = 0; s < SUB; s++) {
      const ua = fc.lossKwPerK * f.uaFactor;
      const loss = ua * (f.Tf - amb);
      const door = f.doorOpen ? fc.doorLossKwPerK * (f.Tf - amb) : 0;
      const q = f.load ? k * (f.Tf - f.load.T) : 0;
      let P = 0;
      if (f.heaterEnabled && gridOn) {
        const err = f.sp - f.Tf, u = loss + ctl.kp * err + f.I, pmax = fc.pMaxKw * f.pmaxFactor;
        P = clamp(u, 0, pmax);
        if (u > 0 && u < pmax) f.I = clamp(f.I + ctl.ki * err * DT_H, -ctl.iMax, ctl.iMax);
      }
      f.Tf += (P - loss - door - q) * DT_H / fc.thermalMassKWhPerK;
      if (f.load) f.load.T += q * DT_H / cap;
      heat += P * DT_H; lossE += loss * DT_H; doorE += door * DT_H;
    }
    minute.heater[f.id] = heat; minute.loss[f.id] = lossE; minute.door[f.id] = doorE;
    // per-phase split: an element losing output on one phase draws less current there
    const pf = f.phaseFactors;
    const share = f.phaseCap.map((v, i) => v * pf[i]);
    const tot = share.reduce((a, b) => a + b, 0);
    minute.phaseKWh[f.id] = share.map(v => heat * v / tot);
    this.trueKWh[f.id] += heat;
  }

  _physicsT1(amb, gridOn, minute) {
    const t = this.T1, tc = t.cfg, ctl = this.cfg.control;
    let heat = 0;
    for (let s = 0; s < SUB; s++) {
      const loss = tc.lossKwPerK * (t.Tf - amb);
      let q = 0;
      for (const l of t.loads) {
        const k = tc.loadCouplingKwPerK * Math.pow(l.kg / 500, 0.7), cap = l.kg * tc.cpKJperKgK / 3600;
        const ql = k * (t.Tf - l.T); q += ql; l.T += ql * DT_H / cap;
      }
      let P = 0;
      if (t.heaterEnabled && gridOn) {
        const err = tc.sp - t.Tf, u = loss + ctl.kp * err + t.I;
        const pmT = tc.pMaxKw * this.voltFactor;
        P = clamp(u, 0, pmT);
        if (u > 0 && u < pmT) t.I = clamp(t.I + ctl.ki * err * DT_H, -ctl.iMax, ctl.iMax);
      }
      t.Tf += (P - loss - q) * DT_H / tc.thermalMassKWhPerK;
      heat += P * DT_H;
    }
    minute.heater.T1 = heat;
    const v2 = this.vpu.map(v => v * v), sh = t.phaseFactors.map((v, i) => v * v2[i]), tot = sh[0] + sh[1] + sh[2];
    minute.phaseKWh.T1 = sh.map(v => heat * v / tot);
    this.trueKWh.T1 += heat;
  }

  _aux(m, gridOn) {
    const a = this.cfg.aux, e = this.cfg.equipment;
    const out = { F1AUX: 0, F2AUX: 0, CAUX: 0, leftOn: {} };
    if (!gridOn) return out;
    for (const f of this.F) {
      const key = `${f.id}AUX`;
      let wear = 1;
      if (key === e.pumpWear.line) { const d = m / MPD; wear = d < e.pumpWear.startDay ? 1 : 1 + (e.pumpWear.endFactor - 1) * clamp((d - e.pumpWear.startDay) / (this.days - e.pumpWear.startDay), 0, 1); }
      const base = a.agitatorKw * wear + a.fanKw;
      let kw = 0;
      const running = f.heaterEnabled || m - f.offAt < a.offLagMin;
      const leftOn = f.auxLeftOn && m >= f.auxLeftOn.start && m < f.auxLeftOn.end;
      if (running || leftOn) kw += base * (1 + 0.02 * Math.sin(m / 7));
      if (leftOn && !running) out.leftOn[key] = base / 60;
      if (m < f.boostUntil) kw += a.quenchBoostKw;
      if (m >= f.washerStart && m < f.washerUntil) kw += a.washerKw;
      out[key] = kw;
      if (wear > 1 && (running || leftOn)) out[`${key}_wear`] = a.agitatorKw * (wear - 1) / 60;
    }
    if (this.T1.heaterEnabled || this.F.some(f => f.heaterEnabled)) {
      out.CAUX = a.commonBaseKw + ((m % 10) < 10 * a.compressorDuty ? a.compressorKw : 0);
    }
    return out;
  }

  // ---------- waste attribution (answer key) ----------
  _attribute(m, amb, minute, aux) {
    for (const f of this.F) {
      const h = minute.heater[f.id];
      let attributed = false;
      if (f.state === 'IDLE' && f.idle && m >= f.idle.normalEnd && f.heaterEnabled) { f.idle.kWh += h; f.idle.minutes++; attributed = true; }
      if (f.weekend) { f.weekend.kWh += h; attributed = true; }
      const L = f.load;
      if (L) {
        L.kWh += h; L.fixedKWh += minute.loss[f.id] + minute.door[f.id];
        if (f.state === 'HEATING' || f.state === 'LOADING') L.heatKWh += f.state === 'HEATING' ? h : 0;
        if (f.state === 'SOAK') {
          L.soakKWh += h;
          if (L.overSoak > 0 && L.soakElapsed > L.stdSoak + L.soakVar) { L.waste.over_soak += h; attributed = true; }
        }
        if (f.state === 'LOADING' && L.doorExtra > 0 && L.doorElapsed > L.doorNormal) { L.waste.door_open_long += minute.door[f.id]; attributed = true; }
      }
      if (f.uaFactor > 1 && f.heaterEnabled && !attributed) {
        const extra = f.cfg.lossKwPerK * (f.uaFactor - 1) * (f.Tf - amb) / 60;
        if (L) L.waste.insulation_wear += extra;
        this._accumulateWeekly('insulation_wear', f.id, m, extra);
      }
      const key = `${f.id}AUX`;
      if (aux.leftOn[key]) {
        f.auxLeftOn.kWh += aux.leftOn[key];
      } else if (f.auxLeftOn && m >= f.auxLeftOn.end) {
        if (f.auxLeftOn.kWh > 0) this.truth.events.push({ type: 'aux_left_on', target: key, start: f.auxLeftOn.start, end: f.auxLeftOn.end, minutes: f.auxLeftOn.end - f.auxLeftOn.start, wasteKWh: +f.auxLeftOn.kWh.toFixed(2), note: 'quench agitator and fan left running with the furnace off' });
        f.auxLeftOn = null;
      }
      if (aux[`${key}_wear`]) this._accumulateWeekly('pump_wear', key, m, aux[`${key}_wear`]);
    }
  }
  _accumulateWeekly(type, target, m, kWh) {
    const { week } = this.cal(m);
    this._weekly = this._weekly || {};
    const k = `${type}:${target}:${week}`;
    if (!this._weekly[k]) this._weekly[k] = { type, target, start: week * 7 * MPD, end: (week + 1) * 7 * MPD, minutes: 7 * MPD, wasteKWh: 0, note: type === 'insulation_wear' ? 'extra holding loss from worn insulation / door seal' : 'quench pump drawing more power as it wears' };
    this._weekly[k].wasteKWh += kWh;
  }
  _finishOpenEvents() {
    for (const f of this.F) {
      if (f.idle) this._closeIdle(f, this.total);
      if (f.weekend) this._endWeekendHold(f, this.total);
      if (f.auxLeftOn && f.auxLeftOn.kWh > 0) this.truth.events.push({ type: 'aux_left_on', target: `${f.id}AUX`, start: f.auxLeftOn.start, end: this.total, minutes: this.total - f.auxLeftOn.start, wasteKWh: +f.auxLeftOn.kWh.toFixed(2), note: 'quench agitator and fan left running with the furnace off' });
    }
    for (const e of Object.values(this._weekly || {})) this.truth.events.push({ ...e, wasteKWh: +e.wasteKWh.toFixed(2) });
    this.truth.events.sort((a, b) => a.start - b.start);
  }

  // ---------- observed data ----------
  _emit(ev) {
    this.observedEvents.push(ev);
    if (!this._evIndex) this._evIndex = new Map();
    if (!this._evIndex.has(ev.ts)) this._evIndex.set(ev.ts, []);
    this._evIndex.get(ev.ts).push(ev);
  }

  _observe(m, minute, aux, gridOn) {
    const nz = this.rNoise, n = this.cfg.noise, C = this.cols;
    const trueKw = { F1: minute.heater.F1 * 60, F2: minute.heater.F2 * 60, T1: minute.heater.T1 * 60, F1AUX: aux.F1AUX, F2AUX: aux.F2AUX, CAUX: aux.CAUX };
    for (const k of ['F1AUX', 'F2AUX', 'CAUX']) this.trueKWh[k] += aux[k] / 60;
    for (const fd of FEEDERS) {
      const g = this.gap[fd][m];
      const kw = trueKw[fd] > 0 ? Math.max(0, trueKw[fd] * (1 + nz.normal(0, n.powerRel)) + nz.normal(0, n.powerAbsKw)) : 0;
      C[`${fd}_kW`][m] = g ? NaN : Math.round(kw * 100) / 100;
      // PowerTag energy counters keep counting through a data gap; only the log is missing
      C[`${fd}_kWh`][m] = g ? NaN : Math.round(this.trueKWh[fd] * 100) / 100;
    }
    for (const id of ['F1', 'F2', 'T1']) {
      const g = this.gap[id][m];
      const ph = minute.phaseKWh[id];
      ['IA', 'IB', 'IC'].forEach((p, i) => {
        const amps = ph[i] * 60 * 1000 / (this.cfg.supply.nominalV * this.vpu[i]);   // I = P / V per phase
        C[`${id}_${p}`][m] = g ? NaN : Math.round(Math.max(0, amps * (1 + nz.normal(0, n.currentRel))) * 10) / 10;
      });
    }
    for (const f of this.F) {
      const g = this.gap[f.id][m];
      C[`${f.id}_tempC`][m] = g ? NaN : Math.round((f.Tf + nz.normal(0, n.tempC)) * 10) / 10;
      C[`${f.id}_door`][m] = g ? NaN : (f.doorOpen ? 1 : 0);
    }
    C.T1_tempC[m] = this.gap.T1[m] ? NaN : Math.round((this.T1.Tf + nz.normal(0, n.tempC)) * 10) / 10;
    // PowerTag also reports phase voltage (board level; logged with the F1 tag)
    const gv = this.gap.F1[m], sv = this.cfg.supply;
    ['V_A', 'V_B', 'V_C'].forEach((k, i) => { C[k][m] = gv ? NaN : Math.round(sv.nominalV * this.vpu[i] * (1 + this.rVolt.normal(0, sv.noisePu)) * 10) / 10; });
  }
}

// Convenience: build and run a full plant. `controller(row, plant)` may return
// actions such as { type: 'load_next', target: 'F1' } (closed-loop runs only).
export function runPlant(cfg = {}, controller = null) {
  return new Plant(cfg).run(controller);
}
