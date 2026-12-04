# BatchBand validation kit

**Independent, physics-based tests of the BatchBand method.** This folder is separate from the app in the repo root on purpose. It has its own plant simulator: a minute-by-minute thermal model of two hardening furnaces and a tempering furnace, with waste planted in it and a hidden answer key. It also has its own JavaScript implementation of the engine, which reads only what the shop's meters would give it. Everything is scored against the answer key using published methods.

The app's simulator assumes how much behaviour changes once alerts are live. This kit measures it: operators act on 85% of alerts, 2–8 minutes late, and the plant is compared with itself running on the same seed with nobody acting.

Run it with Node 18 or later (no installs):

```
cd validation
npm test                      # 36 quick checks
node tools/run-tests.mjs      # full programme, about 2 minutes; writes results/ (shown by tests.html)
npm run export-data           # optional: writes the observed CSVs to data/observed/ (about 15 MB, not committed)
```

`tests.html` is the test report and `index.html` is the fake-plant viewer. Both need to be served over http (GitHub Pages, or `npx serve`), not opened as files.

This kit has three parts:

1. **The fake plant.** A simulated two-furnace fastener heat-treatment line. It produces the same data BatchBand would receive from Schneider PowerTag sensors and an EcoStruxure Panel Server, plus a hidden answer key of every piece of waste planted in it.
2. **The BatchBand engine** (`src/engine/`). It reads the observed stream minute by minute and does four jobs:
   - cuts it into batches;
   - fits each batch's expected-energy band;
   - raises live alerts with a suggested action;
   - tracks equipment health and data quality.

   It reads only observed data plus the shop's own master data: the recipe sheet, furnace nameplates and the shift calendar.
3. **The test programme** (`tools/run-tests.mjs`, report in `tests.html` and `results/REPORT.md`). It scores the engine against the answer key using published methods (ASHRAE Guideline 14, the Numenta Anomaly Benchmark, NEMA MG-1 unbalance, ISO 50006 SEC). It also runs 25 failure scenarios.

All data here is **simulated**. Nothing comes from a real plant.

## Run it

- **In a browser:** open `index.html` through any web server (GitHub Pages works as-is). Locally: `python3 -m http.server` in this folder, then go to `http://localhost:8000`. The page simulates all eight weeks in about a second and lets you step through any day, with an answer-key switch.
- **Tests:** `npm test` (Node 18 or later, no installs needed). 36 checks (21 plant, 15 engine), all passing.
- **Full test programme:** `node tools/run-tests.mjs` (about two minutes). Writes `results/results.json` and `results/REPORT.md`; `tests.html` shows them.
- **Data files:** `npm run export-data` rewrites the CSVs in `data/`. Add a number for another plant, e.g. `node tools/export-data.mjs 7`.

## The fake plant at a glance (default seed 20261121)

| Measure | Value |
|---|---|
| Simulated period | 8 weeks, Mon 7 Sep to Sun 1 Nov 2026, minute by minute |
| Equipment | 2 batch hardening furnaces (750 kg, 110 kW), 1 continuous tempering furnace, 3 auxiliary circuits |
| Operation | 3 shifts Monday 06:00 to Saturday 21:30; shut on Sunday |
| Batches | 681 (about 14 per working day) |
| Good output | 400 t (about 8.3 t per working day) |
| Energy | 179.8 MWh |
| Specific energy, weeks 1–4 | 445 kWh per good tonne |
| Planted waste | 17.8 MWh, 9.9% of all energy |

The deck's reference line is 10 t a day at 450 kWh/t. The fake plant matches the energy intensity; it is a little smaller because its furnaces are sized so each heater circuit stays within a PowerTag F160's 160 A rating (110 kW is about 154 A per phase).

### What is planted (the answer key)

| Type | Count | Energy wasted | Share of all energy |
|---|---|---|---|
| Idle holds: furnace hot and empty (no load ready, shift handovers, material waits) | 339 | 11,024 kWh | 6.1% |
| Over-soak: soak left past the SKU standard | 151 | 2,154 kWh | 1.2% |
| Underloaded baskets (35–55% full) | 52 | 1,187 kWh | 0.7% |
| Insulation / door-seal wear on F2 (from day 15) | 6 weekly entries | 1,122 kWh | 0.6% |
| Auxiliaries left on over Sunday | 6 | 1,025 kWh | 0.6% |
| Door open too long while loading | 32 | 784 kWh | 0.4% |
| Furnace kept hot over a weekend (F2, week 3) | 1 | 243 kWh net | 0.1% |
| Quench pump wear on line 2 (from day 22) | 5 weekly entries | 143 kWh | 0.1% |
| Heater element failing on F1, phase B (from day 36) | 87 batches | 140 kWh | 0.1% |

The heater fault wastes little energy but shows up clearly as phase imbalance: it is there to test the equipment-health signal, not the energy savings.

### What makes it messy

- 10 power cuts, during which every circuit reads zero
- 17 data gaps (one sensor, or the whole gateway, offline for 5–60 minutes)
- 23 missed and 11 wrong SKU taps by operators
- 15 Monday warm-ups, 5 of them with the first basket loaded before full temperature
- Ambient temperature falling from about 30 °C to 21 °C, with a daily swing
- A lighter product mix in weeks 5–8, so raw energy per tonne is not a fair before/after comparison

## How the simulation works

Each hardening furnace is a lumped thermal mass (0.74 kWh/K) that loses heat to the room (0.0265 kW/K, about 22 kW when empty at 860 °C), loses more with the door open (0.20 kW/K), and passes heat into a steel load through a coupling that grows with basket size. A PI temperature controller with a feed-forward on losses drives the heaters up to 110 kW. Physics runs four sub-steps a minute.

Each batch: weigh and load (door open 2–4 minutes), heat until the load is within 12 °C of set point, soak for the SKU's standard time, unload, quench, wash, then on to the tempering furnace. Product families run at 850–870 °C with 20–60 minute soaks.

Waste is priced from the simulation itself: an idle hold costs the heater energy drawn past the normal changeover, an over-soak the energy drawn past the standard soak, and so on. The heater fault and the weekend hold are priced against a "shadow" re-run of the same furnace without the fault, or switched off over the weekend.

Every random draw comes from a seeded generator keyed to the batch or event, so the same seed always gives the same plant.

## Observed data (what BatchBand gets)

`data/observed/sensors_weekNN.csv`, one row a minute:

| Column | Meaning |
|---|---|
| `timestamp` | Plant local time (IST) |
| `F1_kW`, `F2_kW`, `T1_kW` | Heater power: hardening furnaces 1 and 2, tempering furnace |
| `F1AUX_kW`, `F2AUX_kW`, `CAUX_kW` | Auxiliaries: line 1, line 2 (quench agitator, fan, washer) and common (compressor, belt drive) |
| `*_kWh` | PowerTag energy counters; keep counting through data gaps |
| `F1_IA` … `T1_IC` | Phase currents (A) on the three heater circuits |
| `F1_tempC`, `F2_tempC`, `T1_tempC` | Furnace temperatures from the controllers (Modbus) |
| `F1_door`, `F2_door` | Door limit switches (1 = open) on a Panel Server digital input |
| `V_A`, `V_B`, `V_C` | Phase-to-neutral voltage at the board (V), as PowerTag reports it. Used to tell a lopsided supply from a failing heater element |

A blank cell means the reading is missing (a data gap).

`data/observed/events.csv`: scale weighings (`weigh`), operator SKU confirmations (`sku_tap`) and QC results (`qc`).

## The answer key

`data/answer_key/` holds the truth: every batch's real SKU, soak and waste (`batches_truth.csv`), every planted event (`events_truth.csv`) and weekly totals (`weekly_summary.json`). **The BatchBand engine must never read these files.** They exist only to score it. In code, the simulator keeps them in `plant.truth`, apart from `plant.cols` and `plant.observedEvents`.

## Test results (default seed)

**29 of 33 tests pass. All 37 failure scenarios behave as predicted, 5 of them only after a fix found by the second round.** Every failure carries why it failed and how to correct it. Full table: [`results/REPORT.md`](results/REPORT.md); page: `tests.html`.

| Area | Result |
|---|---|
| Batch segmentation | 681/681 batches found; batch energy within 0.4% (median), inside PowerTag's Class 1 |
| Energy band (ASHRAE G14) | CV(RMSE) 2.9%, NMBE 1.6% on unseen weeks (limits 30% / ±10%); passes on SKUs it never saw |
| Live alerts (NAB, all three profiles) | Idle 337/339, soak overrun 143/151, door 32/32, aux 6/6, weekend 1/1, underload 52/52; no false alarms |
| Alarm load (EEMUA 191 / ISA-18.2) | 0.20 alerts per 10 min for the whole line (target under 1), peak 3, no floods |
| Equipment health | Heater fault day 39 (QC suffers day 43); insulation day 39; pump day 47; no false alarms |
| Closed loop vs true counterfactual | 9.6% lower kWh per good tonne, 23% more output. Shop's own estimate 7.6% ± 2.7% |
| Fake plant vs real plants | Hardening 0.31 kWh/kg, inside the Chalmers audit range (0.26–0.71) and under the ~1 kWh/kg industry figure |

The four failing tests, and why:
- **C02:** 2 early-unload alerts in 3,448 batches on other seeds. Both came from a wrong SKU tap between products with the same set point, which temperature cannot reveal. Fix: scan the job card.
- **E02:** the fake tempering furnace uses 0.077 kWh/kg against 0.10–0.23 in the real audit. It is loaded almost continuously and has no retort, so the simulator *understates* tempering waste. Hardening, where BatchBand acts, is realistic.
- **F04:** range-based recall with front-end bias is 0.56 for soak and 0.50 for door alerts. The alerts wait 7 and 6 minutes on purpose so they never push parts out early. That trade-off is kept.
- **F06:** the shop's savings uncertainty contained the true saving on only 4 of 8 plants. This matches LBNL's finding that standard M&V understates uncertainty. Here the cause is a bias: equipment wear during the reporting weeks is charged to BatchBand. **F07** shows the fix: an IPMVP non-routine adjustment using BatchBand's own wear measurement brings it to 8 of 8.

Failures found in round 2 and fixed (each is re-run on both the original and the fixed engine):

| ID | Scenario (standard) | Why it failed | Fix |
|---|---|---|---|
| D28 | 4% supply unbalance (EN 50160 / NEMA) | Current follows voltage on a resistive heater, so a lopsided supply looked like a failing element | Judge phases on current ÷ voltage (conductance) |
| D31 | Transmitter at 3.8 mA (NAMUR NE43) | −15 °C was inside the plausibility range, and the flat-line check only ran above 100 °C | Readings below 0 °C are rejected; flat lines are checked at any temperature |
| D32 | Furnace 15 °C off recipe (CQI-9 ±10 °C) | Caught only at day end, blamed on the thermocouple; the soak clock never started | Live CQI-9 tolerance alert; soak clock runs at the reached temperature |
| D33 | Furnace 8 °C off (legal under CQI-9) | Every batch was flagged as a wrong SKU tap, with its soak alert switched off | Same offset on 3 batches in a row means the furnace moved, so re-learn the offset |
| D34 | 130 kW heater on a meter that saturates at 160 A | Clipped currents hid the failing heater until after QC impact | Flag over-range; leave clipped minutes out of the phase check; size meters for the feeder (PowerTag M250 above 160 A) |

The fixes also exposed one regression of their own: under a biased thermocouple, re-learning the offset let early soak starts through (3 early-unload alerts). Rule added: no soak-timing advice from a thermometer known to be out of tolerance. That gives 0 early alerts, at the cost of soak recall while the thermometer is bad.

Known limits, measured, with the cause and the correction (the full set of 27, with each step marked done or next, is in `results/REPORT.md` and on `tests.html`):

| Limit | Why | How to correct it |
|---|---|---|
| 10% CT error undetected (D06) | Power and energy come from the same CT, so they agree | Compare all PowerTags with the incomer meter at commissioning and every quarter |
| Scale reading light (D10) | Nothing cross-checks the weight | Weekly test weight logged in the app; flag a sudden jump in energy per kg |
| Over-soaks under 7 min (D18) | Safety margin so parts are never under-soaked | Shown afterwards in the band; weekly soak-discipline line per shift |
| Short idle delays (D19) | Alert sits above the normal 8–18 min changeover | Daily changeover-time total per shift; learn the normal per SKU |
| Tablet offline (D16) | Soak alerts need the tapped recipe | Tablet heartbeat alert; SKU barcode on the scale ticket |
| Low compliance (D22) | Savings need people to act | Response rate per shift, escalation, andon light, incentive on kWh/t |
| Calendar change (D36) | Calendar still says the shift ended | Supervisor sets extra shifts; auto-propose from observed loads |
| Material shortages (D37) | "Load next" assumes material is there | "Waiting for material" button that switches advice to set-back or switch-off |
| Avoided-kWh M&V (D24) | Output rose beyond the baseline range | Report kWh per good tonne (ISO 50006) |

## Folder structure

```
index.html            fake plant viewer
tests.html            test report (reads results/results.json)
src/rng.js            seeded random numbers
src/plant/config.js   every simulation assumption
src/plant/plant.js    the simulator
src/plant/summary.js  weekly energy, tonnes and waste
src/plant/csv.js      CSV export
src/ui/viewer.js      viewer logic
src/engine/           BatchBand engine (batchband.js) and statistics (stats.js)
src/testkit/          observed stream, fault injection, scoring, test suite
tools/run-tests.mjs   full test programme -> results/
tests/                node:test suite
tools/export-data.mjs writes data/
data/observed/        sensor log and events (what BatchBand sees)
data/answer_key/      the truth (for scoring only)
```

## Tests

| ID | Checks that |
|---|---|
| P01–P02 | The same seed gives identical data; a different seed gives a different plant |
| P03 | Observed data carries no answer-key fields |
| P04 | Energy counters never fall and match the integrated power within 1% |
| P05–P06 | Temperatures and power stay physical; an empty hot furnace draws 20–24 kW |
| P07–P08 | Monday warm-ups from well below working temperature; no loads before Monday 06:00, after Saturday 21:30, or on Sunday |
| P09–P10 | Output of 7–11 good t per working day; 420–480 kWh/t in weeks 1–4 |
| P11–P14 | Every waste type is planted, totals 6–15% of energy, and each flagged batch really is over-soaked or underloaded |
| P15–P16 | The failing heater shows as phase imbalance above 5% by week 8; worn insulation raises holding power by over 10% |
| P17–P19 | Lighter mix in weeks 5–8; power cuts, data gaps and bad taps are present and look right |
| P20 | The CSV export round-trips |
| P21 | Closed loop: when idle alerts are acted on, idle waste falls by over 40% with no loss of output |

P21 uses an "oracle" that reads the answer key, only to prove the simulator responds to operator actions. Part B of the test programme uses the real engine instead. An alert to load the next basket cannot be acted on while the furnace is waiting for material.

Engine tests (`tests/engine.test.mjs`):

| ID | Checks that |
|---|---|
| E01 | The engine holds no reference to the answer key |
| E02 | Batches found ≥ 98% and batch energy within PowerTag Class 1 (±1%) |
| E03–E04 | Band meets ASHRAE Guideline 14 limits in and out of sample, including on an SKU it never saw |
| E05–E06 | Every live alert has recall and precision ≥ 90% and NAB ≥ 80; no soak alert before the real soak ends |
| E07 | Heater fault caught before QC suffers; wear alerts only on the worn assets |
| E08 | Closed loop lowers SEC ≥ 5% vs the true counterfactual, measurable with FSU < 50% |
| E09–E10 | Six sensor faults are flagged after (never before) they start; no false flags on clean data or a thermocouple within Type K tolerance |
| E11 | A 10% CT error on its own is NOT detected (a known limit, kept honest) |
| E12 | NAMUR NE43 under-range signal (3.8 mA = −15 °C) is flagged |
| E13 | A 4% supply unbalance does not raise a false heater alarm |
| E14 | A furnace 15 °C off recipe (outside CQI-9 ±10 °C) raises a live alert the same day |
| E15 | No early-unload advice while a thermocouple is known to be out of tolerance |

## Licence

MIT. See `LICENSE`.
