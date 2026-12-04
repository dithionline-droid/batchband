# BatchBand

An energy budget for every furnace batch. Built for the Yuva Yodha Energy Tech Hackathon 2026, Smart Manufacturing track, by team Sigma Squad.

Indian fastener makers heat-treat steel in electric furnaces and see energy only as a monthly bill. BatchBand meters each furnace with Schneider PowerTag sensors and an EcoStruxure Panel Server. It gives every batch its own kWh budget, based on load, starting temperature and soak time. And it sounds a hooter on the shop floor when a furnace sits hot and empty past its normal changeover.

**Headline (simulated): 452.7 → 411.3 kWh per good tonne, a 9.2% ± 1.1% saving, with quality held.** An independent physics-based test plant agrees: 9.6% against the same plant with no alerts, and 7.6% ± 2.7% as the shop's own meters would measure it. All plant data is synthetic; a pilot replaces it with metering.

**Open it:** `dist/index.html` (the app; works offline) · `validation/tests.html` (test report, needs http) · `docs/architecture.png` (system diagram)

## What is in here

```
batchband/            Python engine behind the app
  config.py           plant, SKU master, behaviour rates, tariff, meter sizing (all stated assumptions)
  simulator.py        seeded synthetic plant: 8-week trial, replay day, 12-week health series, test sets
  band_model.py       per-family regression budget, band, red/amber/green verdict with a reason
  rules.py            edge idle-hold rule (20 min after unload) and alert text (English, Hindi, Punjabi)
  mv.py               ISO 50006 kWh per good tonne, SEC baseline, ASHRAE G14 uncertainty, quality guardrails
  health.py           phase-imbalance and holding-power drift alerts
  exports.py          TallyPrime journal XML, CBAM lot ledger, energy cost by SKU
  economics.py        annual saving, payback, CO2
  edge_agent.py       floor-terminal loop: polls readings, runs rules offline, queues for cloud
  build.py            runs everything, writes data/ and web/data.json
web/index.html        the prototype app (reads web/data.json; serve over http)
dist/index.html       same app with data inlined; open directly or host anywhere
index.html            redirect to dist/ for GitHub Pages
validation/           independent test kit (JavaScript): physics-based plant, answer key, 33 tests, 37 failure scenarios
docs/                 architecture diagram (PNG, PDF, HTML) and screenshots
config/               Modbus point map template for the Panel Server
tests/                the app's headline claims as tests
```

## Run it

```
pip install -r requirements.txt          # Python 3.10+
python -m batchband.build                # regenerate data and results
python scripts/build_web.py              # rebuild dist/index.html
python -m pytest -q                      # 11 tests
python -m batchband.edge_agent --minutes 600 --lang pa

cd validation && npm test                # 36 checks (Node 18+, no installs)
node tools/run-tests.mjs                 # full validation programme, about 2 min
```

**GitHub Pages:** push the repo and enable Pages from the root of the main branch. The root `index.html` opens the app, which links to the validation report. Opening `web/index.html` straight from a folder shows "Loading plant data…" because browsers block it from reading `data.json`; use `dist/index.html` instead.

## The model

For each batch:

```
Expected kWh = b0[family] + b1[family] * W(t) * (T_target - T_charge)
             + b2 * (T_target - T_init) + b3 * soak_standard
```

Load and base terms are fitted per SKU family; reheat and soak terms are shared. The model trains on the soak that actually happened (logged by the controller) and budgets on the standard soak, so over-soak shows up as excess instead of being learned into the budget. One trimming pass drops outliers beyond 3 robust sigma.

A batch's verdict:
- **Red:** more than 8% over its budget.
- **Amber:** 5–8% over, underloaded below 70% of a full load, or soak 10 minutes over standard.

## Results

### App simulator (seed 2026)

| Test | Result |
|---|---|
| 40-batch test day, 6 planted wastes | Band caught 6/6 with 0 false alarms; a fixed 215 kWh limit caught 1/6 |
| 50 test days, 2,000 batches, 300 planted | Band 297/300 (99%), 2 false alarms; fixed limit 58/300 (19%), 44 false alarms |
| 8-week trial, weeks 1–4 baseline, 5–8 live | 452.7 → 411.3 kWh per good tonne: 9.2% ± 1.1% (G14 fractional savings uncertainty 12%, limit 50%); rejection, output and soak guardrails held |
| Replay day, 8 idle holds, 15 changeovers | 20-min hooter: 183 → 65 kWh idle, 118 kWh saved, 0 alarms on normal changeovers. A 5-min hooter saves 152 kWh but sounds 8 times a day on normal changeovers |
| 12-week health series, heater fault from week 8 | Phase-imbalance alert in week 9; F2 insulation drift alert in week 10 |

### Validation kit (independent physics-based plant, 681 batches)

29 of 33 tests pass; all 37 failure scenarios behave as predicted (5 of them after fixes it found). Each failure states why it failed and how to correct it. See `validation/README.md` and `validation/tests.html`.

## What is simulated, and what is assumed

Read this before quoting numbers.

1. **The batch part of the saving is an assumption.** The idle-hold cut (22.0 kWh/t, including auxiliaries left running) comes from applying the hooter rule to each hold. The batch cut (19.4 kWh/t) comes from stated behaviour rates in `config.py`:
   - over-soak 55% → 30% of batches
   - extra losses 7% → 3%
   - underloading 20% → 12%
   - cold restarts 18% → 12%

   The validation kit measures the effect of the alerts instead of assuming it (operators act on 85% of alerts), and lands at 9.6%.
2. **The detection test shows the band's floor, not its ceiling.** The app's simulator uses the same equation the band model fits. The planted waste is +11–24% against a ±8% band with 2.5% batch scatter. So the scores show the band catches waste above roughly 8% of a batch. The validation kit tests the harder cases: sensor faults, wrong SKU taps, equipment wear and short over-soaks.
3. **Baseline:** SEC over the monitor-only weeks, adjusted for reporting-period output. A straight-line kWh-vs-tonnes fit is not used, because output only varies 10 ± 0.5 t a day and that fit gives a negative intercept.

## Hardware

Each furnace heater draws about 167 A per phase at full power (120 kW, 415 V). That is above the PowerTag Energy F160's 160 A range, so heater feeders use the **PowerTag Energy M250** (for Compact NSX 100–250 A breakers). The rest of the hardware:
- **PowerTag Energy M250 3P (LV434020) ×2:** heater feeders, ₹43,906 MRP each.
- **PowerTag Energy F160:** tempering furnace.
- **PowerTag Energy M63:** auxiliaries.
- **EcoStruxure Panel Server Advanced (PAS800L).**
- A Modbus relay for the hooter, an IP65 touch terminal and a 4G router.

Installed cost is ₹4,06,043 at MRP (itemised in `config.py`). The M250 price is the MRP on an Indian distributor listing (ElectriHub, December 2026). The same listing sells it at ₹26,344, 40% below MRP, which would bring payback from 7.6 to 6.9 months. Each ₹10,000 of installed cost adds about 0.2 months.

Register addresses in `config/modbus_map.example.yaml` are left blank on purpose: they come from the Panel Server register table for the installed firmware.

## Licence

MIT
