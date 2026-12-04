// CSV export of a finished plant run. Observed files are what a Schneider
// Panel Server log export would look like; answer-key files are kept apart.

import { MPD, OBS_COLUMNS, minuteToIso } from './plant.js';

const fmt = (c, v) => {
  if (Number.isNaN(v)) return '';
  if (c.endsWith('_door')) return String(v);
  if (c.includes('_I')) return v.toFixed(1);
  if (c.endsWith('_tempC')) return v.toFixed(1);
  return v.toFixed(2);
};

// Minute-level sensor log for one week (1-based week number).
export function observedWeekCsv(plant, week) {
  const a = (week - 1) * 7 * MPD, b = Math.min(plant.total, week * 7 * MPD);
  const lines = ['timestamp,' + OBS_COLUMNS.join(',')];
  for (let i = a; i < b; i++) {
    lines.push(minuteToIso(plant.cfg.startDate, i) + ',' + OBS_COLUMNS.map(c => fmt(c, plant.cols[c][i])).join(','));
  }
  return lines.join('\n') + '\n';
}

// Scale weighings, operator SKU taps and QC results.
export function observedEventsCsv(plant) {
  const lines = ['timestamp,type,station,batch_id,kg,sku,qc_result'];
  const evs = [...plant.observedEvents].sort((x, y) => x.ts - y.ts);
  for (const e of evs) {
    if (e.ts >= plant.total) continue;
    lines.push([minuteToIso(plant.cfg.startDate, e.ts), e.type, e.station ?? '', e.batchId, e.kg ?? '', e.sku ?? '', e.result ?? ''].join(','));
  }
  return lines.join('\n') + '\n';
}

// ---------------- answer key ----------------
export function truthBatchesCsv(plant) {
  const t = m => (m === undefined || m === null ? '' : minuteToIso(plant.cfg.startDate, m));
  const cols = ['batch_id', 'furnace', 'true_sku', 'family', 'kg', 'load_start', 'door_close', 'soak_start', 'soak_end', 'furnace_temp_at_load_C', 'charge_temp_C', 'set_point_C', 'std_soak_min', 'actual_soak_min', 'heater_kWh', 'heat_up_kWh', 'soak_kWh', 'load_fraction', 'heater_fault_loss', 'qc_pass', 'flags', 'waste_over_soak_kWh', 'waste_door_open_long_kWh', 'waste_underload_kWh', 'waste_heater_fault_kWh', 'waste_insulation_wear_kWh', 'waste_total_kWh'];
  const lines = [cols.join(',')];
  for (const b of [...plant.truth.batches].sort((x, y) => x.batchId.localeCompare(y.batchId))) {
    lines.push([b.batchId, b.furnace, b.sku, b.family, b.kg, t(b.loadStart), t(b.doorCloseAt), t(b.soakStart), t(b.soakEnd), b.TinitC, b.TchargeC, b.spC, b.stdSoakMin, b.actualSoakMin, b.kWh, b.heatUpKWh, b.soakKWh, b.loadFraction, b.heaterFaultLoss, b.qcPass, b.flags.join('|'), b.wasteKWh.over_soak, b.wasteKWh.door_open_long, b.wasteKWh.underload, b.wasteKWh.heater_fault, b.wasteKWh.insulation_wear, b.wasteTotalKWh].join(','));
  }
  return lines.join('\n') + '\n';
}

export function truthEventsCsv(plant) {
  const t = m => minuteToIso(plant.cfg.startDate, Math.min(m, plant.total));
  const lines = ['type,target,start,end,minutes,waste_kWh,batch_id,note'];
  for (const e of plant.truth.events) {
    lines.push([e.type, e.target, t(e.start), t(e.end), e.minutes, (+e.wasteKWh).toFixed(2), e.batchId ?? '', `"${(e.note || '').replace(/"/g, "'")}"`].join(','));
  }
  return lines.join('\n') + '\n';
}

// Minimal CSV parser for the round-trip test and for loading files back in.
export function parseCsv(text) {
  const [head, ...rows] = text.trim().split('\n');
  const cols = head.split(',');
  return rows.map(r => {
    const v = r.split(',');
    return Object.fromEntries(cols.map((c, i) => [c, v[i]]));
  });
}
