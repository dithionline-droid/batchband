// BatchBand engine. Reads ONLY what a real shop would give it, minute by minute:
// PowerTag power / energy / phase currents, furnace thermocouples, door switches,
// scale weighings and operator SKU taps. Plus the shop's own master data: the
// recipe sheet (set point and standard soak per SKU), furnace nameplates and the
// shift calendar. It never sees the fake plant's answer key.
//
// Per minute it:
//   1. cleans the readings (data-quality checks),
//   2. cuts the stream into batches (door cycles + scale tickets + power signature),
//   3. raises live alerts with a suggested action (idle at temperature, soak overrun,
//      underload, door left open, aux left on, furnace left hot over the weekend),
//   4. tracks equipment health (phase imbalance, holding power, pump power).
// After the training weeks it fits each batch's expected-energy band and scores
// every finished batch against it.

import { robustFit, predict, quantile, median, fitStats } from './stats.js';

const MPD = 1440;

export const DEFAULT_ENGINE = {
  calendar: { mondayStartMin: 360, saturdayCutoffMin: 1290 },
  furnaces: [
    { id: 'F1', capacityKg: 750, pMaxKw: 110, aux: 'F1AUX', meterMaxA: 160 },   // PowerTag Energy F160
    { id: 'F2', capacityKg: 750, pMaxKw: 110, aux: 'F2AUX', meterMaxA: 160 },
  ],
  // Fixes added after the second test round (set to the v1 values to reproduce the original failures):
  cqiToleranceC: 10,        // CQI-9: live alert when a loaded furnace settles more than this far from the recipe (v1: null)
  skuShiftRelearn: true,    // three batches in a row off by the same amount = the furnace moved, not the taps (v1: false)
  calendarFromActivity: true, // loads seen outside the shift calendar mean the shop is working (v1: false)
  trainWeeks: 4,
  refitEveryWeeks: 1,       // refit the band every week on the trailing window (0 = fit once, never refresh)
  refitWindowWeeks: 4,
  skuCheckC: 6,             // furnace holding this far from the tapped recipe's set point (beyond its usual soak offset) = wrong SKU tapped; recipes step by 10 C
  matchTolMin: 15,          // scale ticket must fall within this many minutes of a door opening
  idle: { hotMarginC: 25, startMarginC: 3, alertAfterMin: 20, repeatMin: 30 },
  soak: { tempMarginC: 10, powerMarginKw: 6, alertMarginMin: 7, repeatMin: 15 },   // 7 min: smallest margin with zero early-unload advice in testing
  underloadFrac: 0.6,
  doorOpenAlertMin: 6,
  aux: { furnaceOffMin: 90, onKw: 3, repeatMin: 180 },
  weekend: { graceMin: 60, repeatMin: 120 },
  dq: {
    spikeC: 40, stuckMin: 10, doorStuckMin: 60,
    // a furnace thermocouple in an Indian shop never reads below 0 C: anything lower is a transmitter
    // fault signal (NAMUR NE43 under-range 3.8 mA on a 0-1200 C span is -15 C). v1: [-20, 1200]
    tempRange: [0, 1200],
    stuckMinTempC: -Infinity, // flat-line check at any temperature (v1: 100)
    // Type K standard tolerance: the larger of 2.2 C or 0.75 % of reading
    tcTolerance: T => Math.max(2.2, 0.0075 * T),
    powerScaleLow: 0.8, powerScaleHigh: 1.15,
  },
  health: {
    imbalanceEarlyPp: 1.5, imbalanceCriticalPct: 5, holdingRise: 0.10, pumpRise: 0.05,
    baselineDays: 14,
    // 'current': unbalance of phase currents (NEMA definition).
    // 'conductance': unbalance of I/V per phase, so a lopsided SUPPLY (which moves
    // current and voltage together on a resistive heater) is not mistaken for a failing element.
    phaseMethod: 'conductance', // v1: 'current'
  },
};

const ALL_FEEDERS = ['F1', 'F2', 'T1', 'F1AUX', 'F2AUX', 'CAUX'];

function merge(base, over) {
  if (!over) return base;
  const out = { ...base };
  for (const [k, v] of Object.entries(over)) out[k] = v && typeof v === 'object' && !Array.isArray(v) && typeof base[k] === 'object' ? merge(base[k], v) : v;
  return out;
}

export class BatchBand {
  constructor(cfg = {}) {
    this.cfg = merge(DEFAULT_ENGINE, cfg);
    if (!this.cfg.recipes) throw new Error('BatchBand needs the shop recipe sheet (cfg.recipes)');
    this.recipes = this.cfg.recipes;
    this.i = -1;
    this.alerts = [];
    this.dq = [];
    this.batches = [];
    this.pendingWeigh = {};       // station -> [{ts, batchId, kg}]
    this.taps = {};               // batchId -> sku
    this.qc = {};                 // batchId -> pass/fail
    this.model = null;
    this.counter = Object.fromEntries(ALL_FEEDERS.map(f => [f, { i: -1, v: NaN }]));
    this.daily = [];
    this.dqState = {};
    this.F = this.cfg.furnaces.map(fc => ({
      id: fc.id, fc, mode: 'empty', door: 0, doorOpenAt: -1, doorCloseAt: -1, cycle: null, batch: null,
      lastT: NaN, tHist: [], kwHist: [], spLast: null, idleSince: null, lastIdleAlert: -1e9,
      offSince: null, lastAuxAlert: -1e9, lastWeekendAlert: -1e9, lastSoakAlert: -1e9,
      holdSamples: [], phaseDaily: [], phaseToday: [], holdDaily: [], pumpDaily: [], pumpToday: [], holdToday: [],
      heatMaxToday: 0, heatedToday: false, tcOffsetToday: [], stuck: { v: NaN, n: 0 }, doorOpenAlerted: false,
      health: { imbalanceEarlyDay: null, imbalanceCriticalDay: null, holdingDay: null, pumpDay: null },
    }));
  }

  // ---------- calendar ----------
  cal(i) { const day = Math.floor(i / MPD), mod = i % MPD; return { day, mod, dow: day % 7, week: Math.floor(day / 7) }; }
  loadingAllowed(i) {
    const { dow, mod } = this.cal(i), c = this.cfg.calendar;
    if (dow === 6) return false;
    if (dow === 0 && mod < c.mondayStartMin) return false;
    return !(dow === 5 && mod >= c.saturdayCutoffMin);
  }
  minutesSinceCutoff(i) {
    const { dow, mod, day } = this.cal(i), c = this.cfg.calendar;
    if (dow === 5 && mod >= c.saturdayCutoffMin) return mod - c.saturdayCutoffMin;
    if (dow === 6) return MPD - c.saturdayCutoffMin + mod;
    if (dow === 0 && mod < c.mondayStartMin) return 2 * MPD - c.saturdayCutoffMin + mod;
    return -1;
  }

  // ---------- main entry ----------
  ingest(row) {
    const i = row.i;
    this.i = i;
    const out = [];
    const { day, mod } = this.cal(i);
    if (mod === 0 && i > 0) this._closeDay(day - 1);
    const wk = this.cal(i).week;
    if (mod === 0 && this.cal(i).dow === 0 && wk >= this.cfg.trainWeeks && (!this.model || (this.cfg.refitEveryWeeks > 0 && (wk - this.cfg.trainWeeks) % this.cfg.refitEveryWeeks === 0))) this._fitModel(wk);

    const clean = this._dataQuality(row);
    for (const ev of row.events || []) this._onEvent(ev, i);
    for (const f of this.F) this._furnace(f, clean, i, out);
    this._dailyAccumulate(clean, i);
    for (const a of out) this.alerts.push(a);
    return out;
  }

  finish() {
    const { day } = this.cal(this.i);
    this._closeDay(day);
    for (const f of this.F) if (f.batch) { f.batch.flags.push('open_at_end'); this._finalizeBatch(f.batch); f.batch = null; }
    if (!this.model) this._fitModel();
    for (const b of this.batches) this._scoreBatch(b);
    this.model.history = (this.modelHistory || []).map(m => ({ weeks: m.weeks, n: m.n, cvrmse: m.trainStats?.cvrmse, b: m.b }));
    return this.report();
  }

  report() {
    return {
      batches: this.batches, alerts: this.alerts, dq: this.dq, daily: this.daily, model: this.model,
      health: Object.fromEntries(this.F.map(f => [f.id, { ...f.health, phaseDaily: f.phaseDaily, holdDaily: f.holdDaily, pumpDaily: f.pumpDaily, hotDaily: f.hotDaily || [] }])),
    };
  }

  // ---------- data quality ----------
  _flag(type, target, i, note) {
    const k = `${type}:${target}`, st = this.dqState[k];
    if (st && i - st.last <= 1) { st.last = i; st.rec.end = i; st.rec.minutes++; return; }
    const rec = { type, target, start: i, end: i, minutes: 1, note };
    this.dq.push(rec);
    this.dqState[k] = { last: i, rec };
  }

  _dataQuality(row) {
    const i = row.i, c = { ...row }, d = this.cfg.dq;
    for (const fd of ALL_FEEDERS) {
      const kw = row[`${fd}_kW`], kwh = row[`${fd}_kWh`];
      if (kw === null || kwh === null) { this._flag('missing', fd, i, 'no reading'); c[`${fd}_kW`] = null; continue; }
      if (kw < -0.5) { this._flag('negative_power', fd, i, 'power reads negative: CT reversed?'); c[`${fd}_kW`] = Math.abs(kw); }
      const prev = this.counter[fd];
      if (!Number.isNaN(prev.v) && kwh < prev.v - 0.05) {
        this._flag('counter_reset', fd, i, `energy counter went backwards ${prev.v.toFixed(1)} -> ${kwh.toFixed(1)}`);
        this.counter[fd] = { i, v: kwh, offset: (prev.offset || 0) + prev.v - kwh };
      } else this.counter[fd] = { i, v: kwh, offset: prev.offset || 0 };
    }
    for (const f of this.F) {
      const key = `${f.id}_tempC`; let T = row[key];
      if (T === null) { this._flag('missing', key, i, 'no temperature'); c[key] = null; f.lastT = NaN; f.stuck = { v: NaN, n: 0 }; continue; }   // after a gap, compare afresh
      if (T < d.tempRange[0] || T > d.tempRange[1]) { this._flag('temp_out_of_range', f.id, i, `${T} C`); c[key] = null; continue; }
      if (!Number.isNaN(f.lastT) && Math.abs(T - f.lastT) > d.spikeC && (f.spikeRun || 0) < 2) {
        // a one-minute jump no furnace can make; two in a row means the level really moved
        f.spikeRun = (f.spikeRun || 0) + 1;
        this._flag('temp_spike', f.id, i, `jump ${(T - f.lastT).toFixed(0)} C in a minute`); c[key] = f.lastT; continue;
      }
      f.spikeRun = 0;
      if (T === f.stuck.v && T > d.stuckMinTempC) { if (++f.stuck.n >= d.stuckMin) this._flag('temp_stuck', f.id, i, `reading frozen at ${T} C`); }
      else f.stuck = { v: T, n: 1 };
      if (f.stuck.n >= d.stuckMin) c[key] = null;   // a frozen reading is treated as missing
      else f.lastT = T;
    }
    return c;
  }

  // corrected cumulative energy (survives counter resets)
  _energy(fd) { const c = this.counter[fd]; return { i: c.i, v: c.v + (c.offset || 0) }; }

  // Inside the shift calendar, or (if enabled) loads seen in the last 3 h say the shop is working.
  _working(f, i) {
    if (this.loadingAllowed(i)) return true;
    // only a load that STARTED outside the calendar proves an extra shift
    if (!this.cfg.calendarFromActivity || f.lastOffCalLoadAt == null || i - f.lastOffCalLoadAt > 180) return false;
    if (!f.calendarNoted) { f.calendarNoted = true; this.alerts.push({ i, type: 'calendar_check', target: f.id, action: null, msg: `${f.id} being loaded outside the shift calendar: treating it as a working shift. Update the calendar in BatchBand` }); }
    return true;
  }

  // ---------- events ----------
  _onEvent(ev, i) {
    if (ev.type === 'weigh') {
      const f = this.F.find(x => x.id === ev.station);
      // late ticket: the batch may already exist without a weight
      if (f && f.batch && f.batch.kg == null && Math.abs(ev.ts - f.batch.openAt) <= this.cfg.matchTolMin) { this._attachWeigh(f.batch, ev); return; }
      (this.pendingWeigh[ev.station] ||= []).push(ev);
    } else if (ev.type === 'sku_tap') {
      this.taps[ev.batchId] = ev.sku;
      for (const f of this.F) if (f.batch && f.batch.batchId === ev.batchId) this._setSku(f, f.batch, ev.sku);
    } else if (ev.type === 'qc') {
      this.qc[ev.batchId] = ev.result;
      const b = this.batches.find(x => x.batchId === ev.batchId);
      if (b) b.qc = ev.result;
    }
  }
  _attachWeigh(b, ev) {
    b.kg = ev.kg; b.batchId = ev.batchId; b.weighTs = ev.ts;
    if (this.taps[ev.batchId]) this._setSku(this.F.find(x => x.id === b.furnace), b, this.taps[ev.batchId]);
  }
  _setSku(f, b, sku) {
    b.sku = sku;
    const r = this.recipes[sku];
    if (!r) { if (!b.flags.includes('unknown_sku')) b.flags.push('unknown_sku'); return; }
    b.family = r.family; b.sp = r.sp; b.stdSoak = r.soakMin;
    f.spLast = r.sp;
  }
  _takeWeigh(station, openAt) {
    const q = this.pendingWeigh[station] || [];
    // drop stale tickets
    while (q.length && q[0].ts < openAt - this.cfg.matchTolMin) { q.shift(); this._flag('unmatched_ticket', station, openAt, 'scale ticket with no door opening near it'); }
    const k = q.findIndex(e => Math.abs(e.ts - openAt) <= this.cfg.matchTolMin);
    return k >= 0 ? q.splice(k, 1)[0] : null;
  }

  // ---------- furnace tracking ----------
  _furnace(f, c, i, out) {
    const T = c[`${f.id}_tempC`], kw = c[`${f.id}_kW`], door = c[`${f.id}_door`];
    f.tHist.push(T); f.kwHist.push(kw);
    if (f.tHist.length > 15) { f.tHist.shift(); f.kwHist.shift(); }

    if (door === null) this._flag('missing', `${f.id}_door`, i, 'no door signal');
    // blind spells: without the door switch we cannot see baskets go in or out
    if (door === null) { if (f.blindSince == null) f.blindSince = i; }
    else if (f.blindSince != null) { this._resync(f, f.blindSince, i, door); f.blindSince = null; }

    // door cycles
    if (door !== null) {
      if (door === 1 && f.door === 0) this._doorOpened(f, i, T);
      if (door === 0 && f.door === 1) this._doorClosed(f, i);
      if (door === 1 && f.doorOpenAt >= 0 && i - f.doorOpenAt >= this.cfg.dq.doorStuckMin) this._flag('door_stuck', f.id, i, 'door switch open for over an hour');
      f.door = door;
    }
    if (f.cycle && f.cycle.closeAt >= 0 && !f.cycle.classified && i >= f.cycle.closeAt + 6) this._classifyCycle(f, i);

    // door left open during loading
    if (f.door === 1 && f.mode === 'empty' && !f.doorOpenAlerted && i - f.doorOpenAt >= this.cfg.doorOpenAlertMin && this.loadingAllowed(i)) {
      f.doorOpenAlerted = true;
      out.push({ i, type: 'door_open', target: f.id, action: null, msg: `${f.id} door open ${i - f.doorOpenAt} min during loading` });
    }

    const hot = T !== null && T >= (f.spLast || 860) - this.cfg.idle.hotMarginC;
    const working = this._working(f, i);
    const heating = kw !== null && kw > 1;

    // idle at temperature. The clock starts when the empty furnace closes after an
    // unload, or (after a warm-up) when it reaches set point.
    if (f.mode === 'empty' && f.door === 0 && hot && heating && !f.cycle?.pending && f.blindSince == null) {
      if (f.idleSince === null && T >= (f.spLast || 860) - this.cfg.idle.startMarginC) f.idleSince = i;
      // waiting over the weekend is not a changeover: the clock restarts when the shift does
      if (f.idleSince !== null && working && !this._working(f, f.idleSince)) f.idleSince = i;
      if (f.idleSince !== null) {
        const idleMin = i - f.idleSince;
        if (working) {
          if (idleMin >= this.cfg.idle.alertAfterMin && i - f.lastIdleAlert >= this.cfg.idle.repeatMin) {
            f.lastIdleAlert = i;
            out.push({ i, type: 'idle_hot', target: f.id, action: 'load_next', minutes: idleMin, msg: `${f.id} hot and empty for ${idleMin} min: load the next basket` });
          }
        } else {
          const since = this.minutesSinceCutoff(i);
          // while baskets are still going in, the shop is plainly still working (calendar out of date?)
          const recentLoad = this.cfg.calendarFromActivity && f.lastLoadAt != null && i - f.lastLoadAt < 150;
          if (since >= this.cfg.weekend.graceMin && !recentLoad && i - f.lastWeekendAlert >= this.cfg.weekend.repeatMin) {
            f.lastWeekendAlert = i;
            out.push({ i, type: 'left_hot', target: f.id, action: 'switch_off', minutes: since, msg: `${f.id} still at temperature ${since} min after the last shift: switch off` });
          }
        }
        // holding-power samples for the health check: steady, closed, empty
        if (idleMin >= 10 && i - f.doorCloseAt >= 10) this._holdSample(f, T, kw);
      }
    } else if (f.mode !== 'empty' || f.door === 1 || !hot) {
      f.idleSince = null;
    }

    // soak tracking
    const b = f.batch;
    if (b && f.mode === 'loaded' && f.door === 0 && b.closeAt >= 0 && b.soakAlertStop == null && f.blindSince == null) {
      if (b.soakStartEst == null && b.sp && T !== null && kw !== null) {
        const kw3 = f.kwHist.slice(-3).filter(x => x !== null);
        const avg = kw3.reduce((s, x) => s + x, 0) / kw3.length;
        // heaters back near holding power (but on: zero power is a power cut, not a soak)
        // a light basket absorbs less power for the same temperature lag, so its margin shrinks
        const margin = this.cfg.soak.powerMarginKw * Math.pow((b.kg || 600) / 600, 0.7);
        // judge "at temperature" on the reading corrected by any shift BatchBand has learned
        // for this furnace (a thermocouple reading 20 C high would otherwise start the soak clock early)
        if (T - this._tempShift(f) >= b.sp - this.cfg.soak.tempMarginC && kw3.length === 3 && Math.min(...kw3) > 1 && avg <= this._holdKw(f, b.sp) + margin && i - b.closeAt >= 5) b.soakStartEst = i;
      }
      // the controller holds the REAL recipe's set point; if that is not the tapped
      // recipe's, the operator tapped the wrong SKU and the soak time cannot be trusted
      if (b.soakStartEst != null && b.sp && !b.skuChecked && i - b.soakStartEst >= 8) {
        const ts = f.tHist.slice(-8).filter(x => x !== null);
        if (ts.length >= 6) {
          b.skuChecked = true;
          const hold = median(ts), dev = hold - b.sp;
          // each furnace sits a little off set point during soak (and its thermocouple
          // may read a few degrees off): learn that offset, judge only the remainder
          const offs = (f.soakOffsets ||= []);
          let learned = offs.length >= 10 ? median(offs.slice(-40)) : null;
          offs.push(dev); (f.allOffsets ||= []).push(dev);
          // the same offset on three batches in a row (different SKUs) is the furnace, not the operator
          const recent = (f.offRun ||= []);
          if (learned !== null && Math.abs(dev - learned) > this.cfg.skuCheckC) recent.push(dev); else recent.length = 0;
          if (this.cfg.skuShiftRelearn && recent.length >= 3 && Math.max(...recent) - Math.min(...recent) < 4) {
            out.push({ i, type: 'temp_shift', target: f.id, action: null, msg: `${f.id} now holds ${median(recent).toFixed(0)} °C off its usual soak temperature on every batch: furnace or thermocouple has shifted. Check it; BatchBand has re-learned the offset` });
            f.soakOffsets = recent.slice(); recent.length = 0; learned = dev;
            f.tcSuspect = true;   // until the daily check says the reading is back in line
          }
          if (learned !== null && Math.abs(dev - learned) > this.cfg.skuCheckC && Math.abs(dev - learned) < 25) {
            // safety: a deviation the furnace's known offset does not explain = no soak advice for this batch
            b.flags.push('sku_mismatch'); b.soakAlertStop = i;
            if (!b.flags.includes('out_of_tolerance')) out.push({ i, type: 'sku_check', target: f.id, action: null, batchId: b.batchId, msg: `${f.id} holding ${hold.toFixed(0)} °C but tapped SKU ${b.sku} is a ${b.sp} °C recipe: check the job card (or the controller set point)` });
          }
        }
      }
      // CQI-9: furnace settled (steady temperature, heaters back near holding power) but
      // outside the recipe tolerance. The parts are being treated at the wrong temperature.
      const tol = this.cfg.cqiToleranceC;
      if (tol && b.sp && !b.tolChecked && T !== null && kw !== null && i - b.closeAt >= 20) {
        const ts = f.tHist.slice(-10).filter(x => x !== null), kw5 = f.kwHist.slice(-5).filter(x => x !== null);
        const steady = ts.length >= 8 && Math.max(...ts) - Math.min(...ts) < 3 && kw5.length >= 4 && Math.max(...kw5) <= this._holdKw(f, b.sp) + 15 && Math.min(...kw5) > 1;
        if (steady) {
          b.tolChecked = true;
          const dev = median(ts) - b.sp;
          if (Math.abs(dev) > tol) {
            b.flags.push('out_of_tolerance');
            f.tolRun = (f.tolRun || 0) + 1;
            // settled exactly on ANOTHER recipe's temperature? then the tap is suspect and so is the soak time
            const hold = median(ts) - (f.soakOffsets?.length >= 10 ? median(f.soakOffsets.slice(-40)) : 0);
            const otherRecipe = Object.values(this.recipes).some(r => r.sp !== b.sp && Math.abs(r.sp - hold) <= 4);
            // after three in a row it is the furnace, not the batch: one furnace-level alert, then flag batches quietly
            if (f.tolRun <= 3) out.push({ i, type: 'temp_tolerance', target: f.id, action: null, batchId: b.batchId, msg: f.tolRun === 3 ? `${f.id}: third batch in a row outside the CQI-9 ±${tol} °C band (${dev > 0 ? '+' : ''}${dev.toFixed(0)} °C). Stop and check the controller and thermocouple; later batches are flagged in the report without further alerts` : `${f.id} settled at ${median(ts).toFixed(0)} °C for a ${b.sp} °C recipe (${dev > 0 ? '+' : ''}${dev.toFixed(0)} °C, outside the CQI-9 ±${tol} °C band): ${otherRecipe ? 'that is another recipe’s temperature, so check the job card first; ' : ''}check the controller set point and thermocouple before releasing the parts` });
            if (otherRecipe) b.soakAlertStop = i;               // safety first: no soak advice on a suspect recipe
            else if (b.soakStartEst == null) b.soakStartEst = i; // keep the soak clock running at the temperature it actually reached
          } else f.tolRun = 0;
        }
      }
      // the soak clock stops while the heaters have no power
      if (b.soakStartEst != null && kw !== null && kw < 1) b.pausedMin = (b.pausedMin || 0) + 1;
      if (b.soakStartEst != null && b.stdSoak) {
        const due = b.soakStartEst + b.stdSoak + (b.pausedMin || 0) + this.cfg.soak.alertMarginMin;
        // no timing advice from a thermometer already known to be out of tolerance
        if (i >= due && !f.tcSuspect && i - f.lastSoakAlert >= this.cfg.soak.repeatMin) {
          f.lastSoakAlert = i;
          out.push({ i, type: 'soak_overrun', target: f.id, action: 'end_soak', minutes: i - b.soakStartEst - b.stdSoak, batchId: b.batchId, msg: `${f.id} batch ${b.batchId || '?'} past its ${b.stdSoak}-min soak: unload` });
        }
      }
      if (b.closeAt >= 0 && kw !== null && i - b.closeAt <= 60) f.heatMaxToday = Math.max(f.heatMaxToday, kw), f.heatedToday = true;
    }

    // aux left on with the furnace off
    const auxKw = c[`${f.fc.aux}_kW`];
    if (kw !== null) {
      if (kw < 1) { if (f.offSince === null) f.offSince = i; }
      else if (kw >= 1) f.offSince = null;
    }
    if (f.offSince !== null && f.blindSince == null && i - f.offSince >= this.cfg.aux.furnaceOffMin && auxKw !== null && auxKw > this.cfg.aux.onKw && i - f.lastAuxAlert >= this.cfg.aux.repeatMin) {
      f.lastAuxAlert = i;
      out.push({ i, type: 'aux_on', target: f.fc.aux, action: 'aux_off', msg: `${f.fc.aux} drawing ${auxKw.toFixed(1)} kW with ${f.id} off for ${i - f.offSince} min: switch off quench agitator and fan` });
    }

    // health samples
    const ia = c[`${f.id}_IA`], ib = c[`${f.id}_IB`], ic = c[`${f.id}_IC`];
    const mmax = f.fc.meterMaxA;
    const clipped = mmax && [ia, ib, ic].some(x => x !== null && x >= 0.99 * mmax);
    if (clipped) this._flag('meter_over_range', f.id, i, `phase current at the meter's ${mmax} A rating: readings saturate`);
    if (ia !== null && ib !== null && ic !== null && Math.min(ia, ib, ic) > 50 && !clipped) {
      let x = [ia, ib, ic];
      const va = c.V_A, vb = c.V_B, vc = c.V_C;
      if (this.cfg.health.phaseMethod === 'conductance' && va && vb && vc) x = [ia / va, ib / vb, ic / vc];
      const avg = (x[0] + x[1] + x[2]) / 3;
      f.phaseToday.push(Math.max(...x.map(v => Math.abs(v - avg))) / avg * 100);
    }
    if (auxKw !== null && (heating || (T !== null && T > 700)) && auxKw > 3 && auxKw < 8) f.pumpToday.push(auxKw);
    if (heating && T !== null && T > 700) f.hotMinToday = (f.hotMinToday || 0) + 1;
  }

  // learned soak offset now, minus the furnace's normal soak offset from its first batches
  _tempShift(f) {
    const o = f.soakOffsets || [];
    if (!f.normalSoakOffset && (f.allOffsets || []).length >= 15) f.normalSoakOffset = median(f.allOffsets.slice(0, 15));
    if (f.normalSoakOffset == null || o.length < 3) return 0;
    const now = median(o.slice(-40));
    return Math.abs(now - f.normalSoakOffset) > this.cfg.skuCheckC ? now - f.normalSoakOffset : 0;
  }

  _holdKw(f, sp) {
    if (f.holdSamples.length < 20) return 25;
    return median(f.holdSamples.slice(-200)) * (sp - 25);
  }
  _holdSample(f, T, kw) {
    const ts = f.tHist.filter(x => x !== null);
    if (ts.length < 10 || Math.max(...ts) - Math.min(...ts) > 4) return;
    const g = kw / (T - 25);
    f.holdSamples.push(g); f.holdToday.push(g);
    if (f.spLast) f.tcOffsetToday.push(T - f.spLast);
  }

  // Data came back after a blind spell. A scale ticket stamped during it means a
  // basket went in unseen: close the old batch, open the new one from the ticket.
  // No ticket: we cannot tell whether the batch in the furnace left, so stop
  // alerting on it rather than guess.
  _resync(f, g0, g1, door) {
    if (g1 - g0 < 1) return;
    const q = this.pendingWeigh[f.id] || [];
    const k = q.findIndex(e => e.ts >= g0 - this.cfg.matchTolMin && e.ts <= g1);
    if (door === 1 && f.cycle?.pending === false) { /* door open now: the normal cycle logic takes over */ }
    if (k >= 0 && door === 0) {
      const t = q.splice(k, 1)[0];
      if (f.mode === 'loaded' && f.batch) { f.batch.flags.push('end_missed'); this._finalizeBatch(f.batch); }
      const b = { furnace: f.id, batchId: null, kg: null, sku: null, family: null, sp: null, stdSoak: null,
        openAt: t.ts, closeAt: g1, endAt: null, Tinit: null, eStart: null, soakStartEst: null, flags: ['door_unseen', 'energy_start_approx'], qc: null };
      f.batch = b; f.mode = 'loaded'; f.lastSoakAlert = -1e9; f.cycle = null; f.idleSince = null;
      this._attachWeigh(b, t);
      if (b.kg < this.cfg.underloadFrac * f.fc.capacityKg) this.alerts.push({ i: g1, type: 'underload', target: f.id, action: null, batchId: b.batchId, kg: b.kg, msg: `${f.id} basket only ${b.kg} kg` });
    } else if (f.mode === 'loaded' && f.batch) {
      f.batch.flags.push('end_uncertain'); f.batch.soakAlertStop = g1;
    } else {
      f.idleSince = null;
    }
  }

  _doorOpened(f, i, T) {
    f.doorOpenAt = i; f.doorOpenAlerted = false;
    const e = this._energy(f.id);
    if (f.mode === 'loaded' && f.batch && f.batch.closeAt >= 0) f.batch.soakAlertStop = i;
    f.cycle = { openAt: i, closeAt: -1, classified: false, pending: true, Topen: T, eOpen: e, weigh: null };
  }
  _doorClosed(f, i) {
    f.doorCloseAt = i;
    if (!f.cycle) return;
    f.cycle.closeAt = i;
    f.cycle.weigh = this._takeWeigh(f.id, f.cycle.openAt);
  }

  // Decide whether a door cycle was a load or an unload. A scale ticket says
  // load. Without one, the power signature after the door closes decides: a cold
  // basket pulls the heaters to full power, an empty furnace only recovers.
  _classifyCycle(f, i) {
    const cy = f.cycle; cy.classified = true; cy.pending = false;
    if (!cy.weigh) cy.weigh = this._takeWeigh(f.id, cy.openAt);
    const kws = f.kwHist.slice(-5).filter(x => x !== null);
    const meanKw = kws.length ? kws.reduce((s, x) => s + x, 0) / kws.length : NaN;
    const powerSaysLoad = meanKw > 0.7 * f.fc.pMaxKw;
    let isLoad;
    if (cy.weigh) isLoad = true;
    else if (f.mode === 'empty') isLoad = Number.isNaN(meanKw) ? true : powerSaysLoad;
    else isLoad = powerSaysLoad;

    if (isLoad) {
      if (f.mode === 'loaded' && f.batch) {             // never saw the unload
        f.batch.flags.push('end_missed'); this._finalizeBatch(f.batch);
      }
      const b = {
        furnace: f.id, batchId: null, kg: null, sku: null, family: null, sp: null, stdSoak: null,
        openAt: cy.openAt, closeAt: cy.closeAt, endAt: null, Tinit: cy.Topen, eStart: cy.eOpen,
        soakStartEst: null, flags: [], qc: null,
      };
      if (!cy.weigh) b.flags.push('no_ticket');
      if (cy.eOpen.i < cy.openAt - 5) b.flags.push('energy_start_approx');
      f.batch = b; f.mode = 'loaded'; f.lastSoakAlert = -1e9; f.lastLoadAt = cy.openAt;
      if (!this.loadingAllowed(cy.openAt)) f.lastOffCalLoadAt = cy.openAt;
      if (cy.weigh) this._attachWeigh(b, cy.weigh);
      if (b.kg != null && b.kg < this.cfg.underloadFrac * f.fc.capacityKg) {
        this.alerts.push({ i, type: 'underload', target: f.id, action: null, batchId: b.batchId, kg: b.kg, msg: `${f.id} basket only ${b.kg} kg (${Math.round(100 * b.kg / f.fc.capacityKg)}% of capacity): top up next time` });
      }
    } else if (f.mode === 'loaded' && f.batch) {
      const b = f.batch;
      b.endAt = cy.openAt; b.eEnd = cy.eOpen;
      if (cy.eOpen.i < cy.openAt - 5) b.flags.push('energy_end_approx');
      this._finalizeBatch(b);
      f.batch = null; f.mode = 'empty';
      f.idleSince = cy.closeAt;          // the changeover clock starts when the empty furnace closed
    } else {
      this._flag('unexplained_door', f.id, cy.openAt, 'door opened with no basket in or out');
    }
  }

  _finalizeBatch(b) {
    if (b.endAt != null && b.eEnd && b.eStart && !Number.isNaN(b.eEnd.v) && !Number.isNaN(b.eStart.v)) b.kWh = b.eEnd.v - b.eStart.v;
    else b.kWh = null;
    if (b.batchId && this.qc[b.batchId]) b.qc = this.qc[b.batchId];
    if (b.kg == null && !b.flags.includes('no_ticket')) b.flags.push('no_ticket');
    if (!b.sku && b.batchId) b.flags.push('no_sku');
    b.soakMinEst = b.soakStartEst != null && b.endAt != null ? b.endAt - b.soakStartEst : null;
    b.week = Math.floor(b.openAt / (7 * MPD));
    this.batches.push(b);
    if (this.model) this._scoreBatch(b);
  }

  // ---------- band model ----------
  _features(b) {
    const furnaceIdx = this.cfg.furnaces.findIndex(x => x.id === b.furnace);
    const x = [1, b.kg * (b.sp - 25) / 1e4, (b.sp - b.Tinit) / 10, b.stdSoak];
    for (let k = 1; k < this.cfg.furnaces.length; k++) x.push(furnaceIdx === k ? 1 : 0);
    return x;
  }
  usable(b) {
    return b.kWh != null && b.kg != null && b.sp != null && b.stdSoak != null && b.Tinit != null &&
      !b.flags.some(f => ['sku_mismatch', 'end_missed', 'energy_start_approx', 'energy_end_approx', 'open_at_end', 'unknown_sku'].includes(f));
  }
  _fitModel(wk = this.cfg.trainWeeks) {
    const from = this.cfg.refitEveryWeeks > 0 ? Math.max(0, wk - this.cfg.refitWindowWeeks) : 0;
    const train = this.batches.filter(b => b.week >= from && b.week < wk && this.usable(b));
    if (train.length < 20) { this.model = { ok: false, n: train.length }; return; }
    const X = train.map(b => this._features(b)), y = train.map(b => b.kWh);
    const fit = robustFit(X, y);
    const kept = fit.residuals.filter((_, k) => fit.keep[k]);
    const pk = X[0].length;
    const st = fitStats(y.filter((_, k) => fit.keep[k]), X.filter((_, k) => fit.keep[k]).map(x => predict(fit.b, x)), pk);
    this.model = {
      ok: true, b: fit.b, n: train.length, nKept: kept.length, p: pk,
      bandLo: quantile(kept, 0.10), bandHi: quantile(kept, 0.90), alertHi: quantile(kept, 0.975),
      trainStats: st, fittedAt: this.i, weeks: [from, wk - 1],
    };
    (this.modelHistory ||= []).push(this.model);
  }
  _scoreBatch(b) {
    if (!this.model?.ok || !this.usable(b) || b.pred != null) return;
    b.pred = predict(this.model.b, this._features(b));
    b.bandLo = b.pred + this.model.bandLo; b.bandHi = b.pred + this.model.bandHi;
    b.excessKWh = b.kWh - b.pred;
    b.aboveBand = b.kWh > b.bandHi;
    b.aboveAlert = b.kWh > b.pred + this.model.alertHi;
  }

  // ---------- daily roll-up and health ----------
  _dailyAccumulate(c, i) {
    const { day } = this.cal(i);
    if (!this._day || this._day.day !== day) {
      this._day = { day, eStart: this._carry || Object.fromEntries(ALL_FEEDERS.map(fd => [fd, this._energy(fd)])) };
    }
  }
  _closeDay(day) {
    const d = this._day;
    if (d && d.day === day) {
      let kWh = 0, approx = false;
      for (const fd of ALL_FEEDERS) {
        const e0 = d.eStart[fd], e1 = this._energy(fd);
        if (Number.isNaN(e0.v) || Number.isNaN(e1.v)) { approx = true; continue; }
        kWh += e1.v - e0.v;
      }
      const bs = this.batches.filter(b => Math.floor(b.openAt / MPD) === day && b.kg != null);
      const byFam = {};
      for (const b of bs) byFam[b.family || 'unknown'] = (byFam[b.family || 'unknown'] || 0) + b.kg / 1000;
      this._carry = Object.fromEntries(ALL_FEEDERS.map(fd => [fd, this._energy(fd)]));
      this.daily.push({ day, dow: day % 7, week: Math.floor(day / 7), kWh, tonnes: bs.reduce((s, b) => s + b.kg, 0) / 1000, tonnesByFamily: byFam, batches: bs.length, approx });
    }
    for (const f of this.F) this._healthDay(f, day);
  }
  _healthDay(f, day) {
    const h = this.cfg.health;
    if (f.phaseToday.length >= 30) f.phaseDaily.push({ day, pct: median(f.phaseToday) });
    if (f.holdToday.length >= 20) f.holdDaily.push({ day, g: median(f.holdToday) });
    if (f.pumpToday.length >= 60) f.pumpDaily.push({ day, kw: median(f.pumpToday) });
    (f.hotDaily ||= []).push({ day, min: f.hotMinToday || 0, sp: f.spLast || 860 }); f.hotMinToday = 0;
    // thermocouple vs the controller's set point while holding steady
    if (f.tcOffsetToday.length >= 20) {
      const off = median(f.tcOffsetToday);
      f.tcSuspect = Math.abs(off) > this.cfg.dq.tcTolerance(f.spLast || 860);
      if (f.tcSuspect) this.dq.push({ type: 'tc_offset', target: f.id, start: day * MPD, end: (day + 1) * MPD, minutes: MPD, note: `holding ${off.toFixed(1)} C away from the recipe set point: beyond Type K tolerance. Check the thermocouple and the controller set point` });
    }
    // heaters never reach nameplate power (or exceed it): CT ratio or scaling wrong
    if (f.heatedToday) {
      const r = f.heatMaxToday / f.fc.pMaxKw;
      if (r < this.cfg.dq.powerScaleLow || r > this.cfg.dq.powerScaleHigh) this.dq.push({ type: 'power_scale', target: f.id, start: day * MPD, end: (day + 1) * MPD, minutes: MPD, note: `peak heat-up power ${f.heatMaxToday.toFixed(0)} kW vs ${f.fc.pMaxKw} kW nameplate` });
    }
    f.phaseToday = []; f.holdToday = []; f.pumpToday = []; f.tcOffsetToday = []; f.heatMaxToday = 0; f.heatedToday = false;

    const base = (arr, key) => { const b = arr.filter(x => x.day < h.baselineDays).map(x => x[key]); return b.length >= 5 ? median(b) : null; };
    const roll = (arr, key) => { const r = arr.filter(x => x.day > day - 7 && x.day <= day).map(x => x[key]); return r.length >= 3 ? median(r) : null; };
    if (day < h.baselineDays) return;
    const pb = base(f.phaseDaily, 'pct'), last2 = f.phaseDaily.slice(-2);
    if (pb !== null && last2.length === 2 && last2[1].day === day) {
      if (f.health.imbalanceEarlyDay === null && last2.every(x => x.pct > pb + h.imbalanceEarlyPp)) { f.health.imbalanceEarlyDay = day; this.alerts.push({ i: (day + 1) * MPD - 1, type: 'phase_imbalance', target: f.id, action: null, severity: 'early', msg: `${f.id} phase current unbalance ${last2[1].pct.toFixed(1)}% (baseline ${pb.toFixed(1)}%): inspect heater elements` }); }
      if (f.health.imbalanceCriticalDay === null && last2[1].pct > h.imbalanceCriticalPct) { f.health.imbalanceCriticalDay = day; this.alerts.push({ i: (day + 1) * MPD - 1, type: 'phase_imbalance', target: f.id, action: null, severity: 'critical', msg: `${f.id} phase current unbalance ${last2[1].pct.toFixed(1)}%, over 5%` }); }
    }
    const hb = base(f.holdDaily, 'g'), hr = roll(f.holdDaily, 'g');
    if (hb && hr && f.health.holdingDay === null && hr > hb * (1 + h.holdingRise)) { f.health.holdingDay = day; this.alerts.push({ i: (day + 1) * MPD - 1, type: 'holding_power', target: f.id, action: null, msg: `${f.id} needs ${Math.round(100 * (hr / hb - 1))}% more power to hold temperature than in its first two weeks: check door seal and insulation` }); }
    const aux = this.cfg.furnaces.find(x => x.id === f.id).aux;
    const ub = base(f.pumpDaily, 'kw'), ur = roll(f.pumpDaily, 'kw');
    if (ub && ur && f.health.pumpDay === null && ur > ub * (1 + h.pumpRise)) { f.health.pumpDay = day; this.alerts.push({ i: (day + 1) * MPD - 1, type: 'pump_power', target: aux, action: null, msg: `${aux} running ${Math.round(100 * (ur / ub - 1))}% above its baseline: check quench pump and agitator bearings` }); }
  }
}

// Recipe sheet from the plant's SKU list (only the fields a shop would have on paper).
export function recipeSheet(skus) {
  return Object.fromEntries(skus.map(s => [s.sku, { family: s.family, sp: s.sp, soakMin: s.soakMin }]));
}
