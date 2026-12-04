// Viewer for the fake plant: runs the simulation in the browser and draws one
// day at a time. With the answer key off it shows only what BatchBand could see.

import { Plant, MPD, minuteToIso } from '../plant/plant.js';
import { observedWeeklySEC, truthWeeklyWaste } from '../plant/summary.js';

{
  const $ = id => document.getElementById(id);
  const DOW = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
  const LABEL = { idle_hold: 'Idle hold', over_soak: 'Over-soak', underload: 'Underloaded', door_open_long: 'Door open long', aux_left_on: 'Aux left on', left_hot_weekend: 'Kept hot over weekend', heater_fault: 'Heater fault', insulation_wear: 'Insulation wear', pump_wear: 'Pump wear' };
  const css = n => getComputedStyle(document.documentElement).getPropertyValue(n).trim();
  let plant = null, day = 0, showKey = false, windows = [], sec = [], waste = [], hoverX = null;

  const fmtDate = d => { const iso = minuteToIso(plant.cfg.startDate, d * MPD); const dt = new Date(iso + ':00Z'); return `${DOW[d % 7]} ${dt.getUTCDate()} ${dt.toLocaleString('en-GB', { month: 'short', timeZone: 'UTC' })}`; };
  const hhmm = m => minuteToIso(plant.cfg.startDate, m).slice(11, 16);
  const v = (c, i) => { const x = plant.cols[c][i]; return Number.isNaN(x) ? null : x; };
  const num = (x, d = 0) => x.toLocaleString('en-IN', { maximumFractionDigits: d, minimumFractionDigits: d });

  // Observed batch windows: from the weighing to the next door opening after the load door closes.
  function observedWindows() {
    const out = [];
    for (const e of plant.observedEvents) {
      if (e.type !== 'weigh') continue;
      const door = plant.cols[`${e.station}_door`];
      let i = e.ts, closed = false, end = null;
      for (; i < Math.min(plant.total, e.ts + 720); i++) {
        const d = door[i];
        if (Number.isNaN(d)) continue;
        if (!closed && d === 0) closed = true;
        else if (closed && d === 1) { end = i; break; }
      }
      out.push({ batchId: e.batchId, station: e.station, start: e.ts, end: end ?? Math.min(plant.total, e.ts + 180), kg: e.kg });
    }
    return out;
  }

  function renderFigs() {
    const goodT = sec.reduce((s, w) => s + w.goodTonnes, 0);
    const base = sec.slice(0, 4), secBase = base.reduce((s, w) => s + w.kWh, 0) / base.reduce((s, w) => s + w.goodTonnes, 0);
    const totalKWh = sec.reduce((s, w) => s + w.kWh, 0), wasteKWh = waste.reduce((s, w) => s + w.total, 0);
    const figs = [
      [num(plant.truth.batches.length), 'batches over 8 weeks'],
      [`${num(goodT)} t`, 'good output'],
      [`${num(secBase)}`, 'kWh per good tonne, weeks 1–4'],
      [showKey ? `${num(100 * wasteKWh / totalKWh, 1)}%` : 'Hidden', showKey ? `of energy is planted waste (${num(wasteKWh / 1000, 1)} MWh)` : 'planted waste (answer key off)'],
    ];
    $('figs').innerHTML = figs.map(([n, l]) => `<div><div class="fig-n">${n}</div><div class="fig-l">${l}</div></div>`).join('');
  }

  function fillDaySelect() {
    $('daysel').innerHTML = Array.from({ length: plant.days }, (_, d) => `<option value="${d}">${fmtDate(d)} · week ${Math.floor(d / 7) + 1}</option>`).join('');
  }

  function renderWeeks() {
    const head = `<thead><tr><th>Week</th><th class="n">Batches</th><th class="n">Good t</th><th class="n">kWh</th><th class="n">kWh/t</th><th class="n k">Planted waste</th></tr></thead>`;
    const rows = sec.map((w, i) => {
      const wk = waste[i];
      return `<tr><td>${w.week}</td><td class="n">${w.batches}</td><td class="n">${num(w.goodTonnes, 1)}</td><td class="n">${num(w.kWh)}</td><td class="n">${num(w.secKWhPerT)}</td><td class="n k">${num(100 * wk.total / w.kWh, 1)}%</td></tr>`;
    }).join('');
    $('weeks').innerHTML = head + `<tbody>${rows}</tbody>`;
  }

  function renderBatches() {
    const a = day * MPD, b = a + MPD;
    const qc = new Map(plant.observedEvents.filter(e => e.type === 'qc').map(e => [e.batchId, e.result]));
    const tap = new Map(plant.observedEvents.filter(e => e.type === 'sku_tap').map(e => [e.batchId, e.sku]));
    const truth = new Map(plant.truth.batches.map(t => [t.batchId, t]));
    const list = windows.filter(w => w.start >= a && w.start < b).sort((x, y) => x.start - y.start);
    const head = `<thead><tr><th>Batch</th><th>Furnace</th><th>Loaded</th><th class="n">kg</th><th>SKU tapped</th><th>QC</th><th class="k">True SKU</th><th class="k n">Waste kWh</th><th class="k">Planted</th></tr></thead>`;
    if (!list.length) { $('batches').innerHTML = head + `<tbody><tr><td colspan="9">No loads this day${day % 7 === 6 ? ': Sunday, the plant is shut' : ''}.</td></tr></tbody>`; return; }
    const rows = list.map(w => {
      const t = truth.get(w.batchId), flagged = showKey && t && t.wasteTotalKWh > 0.5;
      const tags = t ? t.flags.map(f => `<span class="tag">${LABEL[f]}</span>`).join('') : '';
      return `<tr class="${flagged ? 'flagged' : ''}"><td>${w.batchId}</td><td>${w.station}</td><td>${hhmm(w.start)}</td><td class="n">${w.kg}</td><td>${tap.get(w.batchId) ?? '<em>not tapped</em>'}</td><td>${qc.get(w.batchId) ?? '…'}</td><td class="k">${t ? t.sku : '…'}</td><td class="k n">${t ? num(t.wasteTotalKWh, 1) : ''}</td><td class="k tags">${tags}</td></tr>`;
    }).join('');
    $('batches').innerHTML = head + `<tbody>${rows}</tbody>`;
  }

  function dayEvents() {
    const a = day * MPD, b = a + MPD;
    return plant.truth.events.filter(e => e.end > a && e.start < b);
  }

  function renderNote() {
    const a = day * MPD, b = a + MPD;
    let kWh = 0;
    for (const f of ['F1', 'F2', 'T1', 'F1AUX', 'F2AUX', 'CAUX']) { const c = plant.cols[`${f}_kW`]; for (let i = a; i < b; i++) if (!Number.isNaN(c[i])) kWh += c[i] / 60; }
    const n = windows.filter(w => w.start >= a && w.start < b).length;
    let s = `${n} batches loaded; the plant drew about ${num(kWh)} kWh.`;
    if (showKey) {
      const ev = dayEvents(), counts = {};
      for (const e of ev) if (LABEL[e.type] && e.type !== 'insulation_wear' && e.type !== 'pump_wear') { counts[e.type] = counts[e.type] || { n: 0, kWh: 0 }; counts[e.type].n++; counts[e.type].kWh += e.wasteKWh; }
      const parts = Object.entries(counts).map(([k, c]) => `${c.n} × ${LABEL[k].toLowerCase()} (${num(c.kWh)} kWh)`);
      const ctx = ev.filter(e => e.type === 'power_cut' || e.type === 'data_gap' || e.type === 'cold_start').map(e => e.type === 'power_cut' ? `power cut ${hhmm(e.start)} for ${e.minutes} min` : e.type === 'data_gap' ? `${e.target === 'gateway' ? 'all sensors' : e.target} offline ${e.minutes} min` : `${e.target} warm-up from ${hhmm(e.start)}`);
      s += ` Answer key: ${parts.length ? parts.join(', ') : 'no planted waste'}${ctx.length ? '; also ' + ctx.join(', ') : ''}.`;
    }
    $('daynote').textContent = s;
  }

  function renderLegend() {
    const items = [['--f1', 'Furnace 1'], ['--f2', 'Furnace 2'], ['--t1', 'Tempering furnace'], ['--aux', 'Auxiliaries (total)'], ['--heat', 'Batch in furnace']];
    if (showKey) items.push(['--soak', 'Soak at standard'], ['--waste', 'Planted waste'], ['--cut', 'Power cut']);
    $('legend').innerHTML = items.map(([c, l]) => `<span><span class="sw" style="background:var(${c})"></span>${l}</span>`).join('');
  }

  // ---------- the day strip ----------
  const svg = $('svg');
  function draw() {
    if (!plant) return;
    const W = svg.clientWidth, H = svg.clientHeight, narrow = W < 520;
    const L = narrow ? 44 : 64, R = 14, T = 10, B = 26;
    const laneH = 26, lanes = ['F1', 'F2', 'AUX'], ganttH = lanes.length * laneH + 6;
    const plotW = W - L - R, rest = H - T - B - ganttH - 24;
    const pH = rest * 0.58, tH = rest - pH;
    const yP0 = T + ganttH + 14, yT0 = yP0 + pH + 10;
    const a = day * MPD, x = i => L + (i - a) / MPD * plotW;
    const yP = kw => yP0 + pH - Math.min(kw, 125) / 125 * pH;
    const yT = c => yT0 + tH - Math.min(c, 900) / 900 * tH;
    const col = { F1: css('--f1'), F2: css('--f2'), T1: css('--t1'), aux: css('--aux'), heat: css('--heat'), soak: css('--soak'), waste: css('--waste'), cut: css('--cut'), rule: css('--rule'), muted: css('--muted') };
    let s = '';
    // power cuts (answer key) as grey bands
    if (showKey) for (const e of dayEvents()) if (e.type === 'power_cut') s += `<rect x="${x(Math.max(e.start, a))}" y="${T}" width="${Math.max(2, x(Math.min(e.end, a + MPD)) - x(Math.max(e.start, a)))}" height="${H - T - B}" fill="${col.cut}" opacity=".55"/>`;
    // hour grid
    for (let h = 0; h <= 24; h += narrow ? 6 : 3) {
      const gx = L + h / 24 * plotW;
      s += `<line x1="${gx}" x2="${gx}" y1="${T}" y2="${H - B}" stroke="${col.rule}"/>`;
      s += `<text x="${gx}" y="${H - 8}" text-anchor="${h === 0 ? 'start' : h === 24 ? 'end' : 'middle'}">${String(h).padStart(2, '0')}:00</text>`;
    }
    // gantt lanes
    lanes.forEach((ln, k) => { s += `<text x="${L - 8}" y="${T + k * laneH + 17}" text-anchor="end">${ln === 'AUX' ? 'Aux' : ln}</text>`; });
    const lane = st => lanes.indexOf(st);
    for (const w of windows) {
      if (w.end < a || w.start > a + MPD) continue;
      const y = T + lane(w.station) * laneH + 3, x0 = x(Math.max(w.start, a)), x1 = x(Math.min(w.end, a + MPD));
      s += `<rect x="${x0}" y="${y}" width="${Math.max(2, x1 - x0)}" height="${laneH - 6}" rx="3" fill="${col.heat}"/>`;
    }
    if (showKey) {
      for (const t of plant.truth.batches) {
        if (t.soakEnd < a || t.loadStart > a + MPD) continue;
        const y = T + lane(t.furnace) * laneH + 3, h = laneH - 6;
        const s0 = t.soakStart, sStd = t.wasteKWh.over_soak > 0 ? t.soakEnd - t.overSoakPlannedMin : t.soakEnd;
        const seg = (p, q, c) => { if (q <= a || p >= a + MPD) return ''; const x0 = x(Math.max(p, a)), x1 = x(Math.min(q, a + MPD)); return `<rect x="${x0}" y="${y}" width="${Math.max(1.5, x1 - x0)}" height="${h}" rx="2" fill="${c}"/>`; };
        s += seg(s0, sStd, col.soak);
        if (t.wasteKWh.over_soak > 0) s += seg(sStd, t.soakEnd, col.waste);
        if (t.wasteKWh.door_open_long > 0) s += seg(t.loadStart, t.doorCloseAt, col.waste);
        if (t.underload) s += `<rect x="${x(Math.max(t.loadStart, a))}" y="${y}" width="${Math.max(2, x(Math.min(t.soakEnd, a + MPD)) - x(Math.max(t.loadStart, a)))}" height="${h}" rx="3" fill="none" stroke="${col.waste}" stroke-width="2.5"/>`;
      }
      for (const e of dayEvents()) {
        const ln = e.type === 'aux_left_on' ? 'AUX' : e.target;
        if (!['idle_hold', 'left_hot_weekend', 'aux_left_on'].includes(e.type) || lane(ln) < 0) continue;
        const y = T + lane(ln) * laneH + 3, x0 = x(Math.max(e.start, a)), x1 = x(Math.min(e.end, a + MPD));
        s += `<rect x="${x0}" y="${y}" width="${Math.max(2, x1 - x0)}" height="${laneH - 6}" rx="3" fill="${col.waste}" opacity=".9"/>`;
        if (x1 - x0 > 70) s += `<text x="${(x0 + x1) / 2}" y="${y + 15}" text-anchor="middle" style="fill:#4a3a00;stroke:none;font-size:12px">${LABEL[e.type]}</text>`;
      }
    }
    // power panel
    s += `<text x="${L - 8}" y="${yP0 + 10}" text-anchor="end">${narrow ? 'kW' : '120 kW'}</text><text x="${L - 8}" y="${yP0 + pH}" text-anchor="end">0</text>`;
    s += `<line x1="${L}" x2="${W - R}" y1="${yP(60)}" y2="${yP(60)}" stroke="${col.rule}" stroke-dasharray="3 4"/>`;
    const path = (fn, yf) => { let d = '', pen = false; for (let i = a; i < a + MPD; i++) { const val = fn(i); if (val === null) { pen = false; continue; } d += `${pen ? 'L' : 'M'}${x(i).toFixed(1)},${yf(val).toFixed(1)}`; pen = true; } return d; };
    // auxiliaries drawn as a 10-minute average so the compressor's on-off cycling does not hide the trend
    const auxAt = i => { const p = v('F1AUX_kW', i), q = v('F2AUX_kW', i), r = v('CAUX_kW', i); return p === null || q === null || r === null ? null : p + q + r; };
    const aux = i => { let sum = 0, n = 0; for (let j = Math.max(0, i - 9); j <= i; j++) { const x = auxAt(j); if (x !== null) { sum += x; n++; } } return auxAt(i) === null ? null : sum / n; };
    s += `<path d="${path(aux, yP)}" fill="none" stroke="${col.aux}" stroke-width="1.2"/>`;
    for (const f of ['T1', 'F2', 'F1']) s += `<path d="${path(i => v(`${f}_kW`, i), yP)}" fill="none" stroke="${col[f]}" stroke-width="1.6"/>`;
    // temperature panel
    s += `<text x="${L - 8}" y="${yT0 + 10}" text-anchor="end">${narrow ? '°C' : '900 °C'}</text><text x="${L - 8}" y="${yT0 + tH}" text-anchor="end">0</text>`;
    s += `<line x1="${L}" x2="${W - R}" y1="${yT(860)}" y2="${yT(860)}" stroke="${col.rule}" stroke-dasharray="3 4"/>`;
    for (const f of ['T1', 'F2', 'F1']) s += `<path d="${path(i => v(`${f}_tempC`, i), yT)}" fill="none" stroke="${col[f]}" stroke-width="1.6"/>`;
    if (!narrow) { s += `<text x="${L + 6}" y="${yP0 + 12}">Heater power</text><text x="${L + 6}" y="${yT0 + 12}">Furnace temperature</text>`; }
    if (hoverX !== null && hoverX >= L && hoverX <= W - R) s += `<line x1="${hoverX}" x2="${hoverX}" y1="${T}" y2="${H - B}" stroke="${col.muted}" stroke-width="1"/>`;
    svg.innerHTML = s;
    svg.dataset.l = L; svg.dataset.pw = plotW;
  }

  function readout(ev) {
    const r = svg.getBoundingClientRect(), px = ev.clientX - r.left, L = +svg.dataset.l, pw = +svg.dataset.pw;
    if (px < L || px > L + pw) { hoverX = null; $('readout').style.display = 'none'; draw(); return; }
    hoverX = px; draw();
    const i = day * MPD + Math.min(MPD - 1, Math.floor((px - L) / pw * MPD));
    const f = (c, d, u) => { const x = v(c, i); return x === null ? 'no data' : `${num(x, d)} ${u}`; };
    const auxv = ['F1AUX_kW', 'F2AUX_kW', 'CAUX_kW'].map(c => v(c, i));
    const box = $('readout');
    box.innerHTML = `<b>${hhmm(i)}</b><br>F1 ${f('F1_kW', 1, 'kW')} · ${f('F1_tempC', 0, '°C')}${v('F1_door', i) === 1 ? ' · door open' : ''}<br>F2 ${f('F2_kW', 1, 'kW')} · ${f('F2_tempC', 0, '°C')}${v('F2_door', i) === 1 ? ' · door open' : ''}<br>T1 ${f('T1_kW', 1, 'kW')} · ${f('T1_tempC', 0, '°C')}<br>Aux ${auxv.includes(null) ? 'no data' : num(auxv[0] + auxv[1] + auxv[2], 1) + ' kW'}`;
    box.style.display = 'block';
    const bw = box.offsetWidth;
    box.style.left = `${px + 14 + bw > r.width ? px - bw - 14 : px + 14}px`;
    box.style.top = '12px';
  }

  function render() {
    $('daysel').value = String(day);
    $('dayname').textContent = fmtDate(day);
    $('prev').disabled = day === 0; $('next').disabled = day === plant.days - 1;
    try { localStorage.setItem('bb-day', String(day)); } catch (e) { /* storage may be blocked */ }
    if (location.hash !== `#day-${day + 1}`) history.replaceState(null, '', `#day-${day + 1}`);
    renderLegend(); renderBatches(); renderNote(); draw();
  }

  function go(d) { day = Math.max(0, Math.min(plant.days - 1, d)); render(); }

  $('prev').addEventListener('click', () => go(day - 1));
  $('next').addEventListener('click', () => go(day + 1));
  $('daysel').addEventListener('change', e => go(+e.target.value));
  $('showkey').addEventListener('change', e => { showKey = e.target.checked; document.body.classList.toggle('showkey', showKey); renderFigs(); render(); });
  svg.addEventListener('pointermove', readout);
  svg.addEventListener('pointerleave', () => { hoverX = null; $('readout').style.display = 'none'; draw(); });
  window.addEventListener('hashchange', () => { const h = location.hash.match(/^#day-(\d+)$/); if (h && plant) go(+h[1] - 1); });
  const ro = new ResizeObserver(() => draw());
  ro.observe(svg);
  matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => draw());

  setTimeout(() => {
    plant = new Plant().run();
    windows = observedWindows();
    sec = observedWeeklySEC(plant);
    waste = truthWeeklyWaste(plant);
    $('seed').textContent = plant.cfg.seed;
    const h = location.hash.match(/^#day-(\d+)$/);
    let start = 15;
    try { const sv = localStorage.getItem('bb-day'); if (sv !== null) start = +sv; } catch (e) { /* ignore */ }
    if (h) start = +h[1] - 1;
    day = Math.max(0, Math.min(plant.days - 1, start));
    renderFigs(); fillDaySelect(); renderWeeks(); render();
  }, 20);
}
