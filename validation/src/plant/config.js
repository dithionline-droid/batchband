// Fake plant configuration: a two-furnace fastener heat-treatment line in the
// Ludhiana style. Every number here is an ASSUMPTION for simulation, chosen to
// match the deck's reference plant (about 10 t/day of good output, about
// 450 kWh per tonne). The BatchBand app never reads this file.

export const SKUS = [
  // sku, product family, hardening set point (C), standard soak (min), full-load weight range (kg), base share of production
  { sku: 'M6-8.8',   family: 'S',  sp: 850, soakMin: 20, packKg: [540, 640], baseMix: 0.12 },
  { sku: 'M8-8.8',   family: 'S',  sp: 850, soakMin: 20, packKg: [550, 650], baseMix: 0.14 },
  { sku: 'M10-8.8',  family: 'M',  sp: 860, soakMin: 30, packKg: [560, 660], baseMix: 0.16 },
  { sku: 'M12-10.9', family: 'M',  sp: 860, soakMin: 30, packKg: [570, 670], baseMix: 0.16 },
  { sku: 'M14-10.9', family: 'L',  sp: 860, soakMin: 40, packKg: [580, 680], baseMix: 0.13 },
  { sku: 'M16-10.9', family: 'L',  sp: 860, soakMin: 40, packKg: [590, 690], baseMix: 0.13 },
  { sku: 'M20-10.9', family: 'XL', sp: 870, soakMin: 50, packKg: [600, 700], baseMix: 0.10 },
  { sku: 'M24-12.9', family: 'XL', sp: 870, soakMin: 60, packKg: [610, 710], baseMix: 0.06 },
];

// The six circuits a PowerTag sensor reads (three heaters, three auxiliary feeders).
export const FEEDERS = ['F1', 'F2', 'T1', 'F1AUX', 'F2AUX', 'CAUX'];
export const FEEDER_LABELS = {
  F1: 'Hardening furnace 1 heaters', F2: 'Hardening furnace 2 heaters', T1: 'Tempering furnace heaters',
  F1AUX: 'Line 1 auxiliaries (quench agitator, fan, washer)', F2AUX: 'Line 2 auxiliaries (quench agitator, fan, washer)',
  CAUX: 'Common auxiliaries (compressor, belt drive)',
};

export const DEFAULT_CONFIG = {
  seed: 20261121,
  startDate: '2026-09-07',            // a Monday; timestamps are plant local time (IST)
  weeks: 8,
  ambient: { startMeanC: 30, endMeanC: 21, dailySwingC: 5 },
  calendar: {
    mondayStartMin: 360,              // furnaces switched on Monday 06:00 after the Sunday shutdown
    saturdayCutoffMin: 1290,          // no new loads after Saturday 21:30
    shiftChangesMin: [360, 840, 1320] // 06:00, 14:00, 22:00
  },
  hardening: [
    { id: 'F1', capacityKg: 750, pMaxKw: 110, thermalMassKWhPerK: 0.74, lossKwPerK: 0.0265, loadCouplingKwPerK: 0.36, doorLossKwPerK: 0.20, cpKJperKgK: 0.65 },
    { id: 'F2', capacityKg: 750, pMaxKw: 110, thermalMassKWhPerK: 0.74, lossKwPerK: 0.0265, loadCouplingKwPerK: 0.36, doorLossKwPerK: 0.20, cpKJperKgK: 0.65 },
  ],
  tempering: { id: 'T1', sp: 460, pMaxKw: 90, thermalMassKWhPerK: 0.35, lossKwPerK: 0.022, loadCouplingKwPerK: 0.16, cpKJperKgK: 0.50, residenceMin: 60, transferMin: [20, 30], entryTempC: 60 },
  control: { kp: 8, ki: 20, iMax: 30 },
  aux: { agitatorKw: 4.0, fanKw: 1.5, washerKw: 12, washerMin: 12, quenchBoostKw: 4, quenchBoostMin: 10, commonBaseKw: 3, compressorKw: 7.5, compressorDuty: 0.3, offLagMin: 60 },
  process: {
    normalGapMin: [8, 18],            // normal unload-to-next-load changeover
    doorMin: [2, 4],                  // normal loading time with the door open
    unloadDoorMin: 2,
    soakVariationMin: [0, 4],         // normal operator variation on the soak timer
    mixDrift: { fromWeek: 4, multipliers: { S: 1.3, M: 1.1, L: 0.9, XL: 0.55 } }, // lighter mix in weeks 5-8
  },
  // Planted waste: what BatchBand has to find. Probabilities are per event.
  waste: {
    idleHold: { prob: 0.45, extraMin: [25, 120] },     // furnace hot and empty for no reason
    shiftChange: { prob: 0.45, extraMin: [15, 40] },   // loading stalls over a shift handover
    materialWait: { probPerDay: 0.30, extraMin: [120, 300] }, // waiting for parts, furnace kept hot
    overSoak: { prob: 0.20, extraMin: [20, 60] },      // soak left running past the standard
    doorOpenLong: { prob: 0.06, extraMin: [6, 15] },   // slow loading, door open too long
    underload: { prob: 0.08, frac: [0.35, 0.55] },     // basket loaded to 35-55% of capacity
    auxLeftOnWeekend: { prob: 0.5 },                  // quench agitator and fans left on over Sunday
    leftHotWeekend: [{ furnace: 'F2', afterWeek: 2 }], // furnace kept at temperature over one Sunday
  },
  // Equipment decline: what the health signals have to find.
  equipment: {
    heaterFault: { furnace: 'F1', phase: 'B', startDay: 35, rampDays: 21, maxLoss: 0.40 },
    insulationWear: { furnace: 'F2', startDay: 14, endFactor: 1.18 },
    pumpWear: { line: 'F2AUX', startDay: 21, endFactor: 1.10 },
    phaseMismatch: 0.01,
  },
  // Electricity supply at the board (scenario hooks; default is a steady, balanced 240 V).
  // EN 50160 allows +/-10 % on the supply voltage and up to 2 % voltage unbalance.
  supply: {
    nominalV: 240, voltagePu: 1.0, noisePu: 0.002,
    sag: null,         // { fromDay, toDay, pu }: whole board at e.g. 0.90 pu
    unbalance: null,   // { fromDay, toDay, pct, phase }: NEMA unbalance, one phase high
  },
  // Process faults that are about quality, not energy (scenario hooks; off by default).
  processFaults: {
    setpointOffset: null, // { furnace, fromDay, toDay, offsetC }: controller holding the wrong temperature
  },
  // Real-world messiness the app must survive. Not waste.
  context: {
    powerCutProbPerDay: 0.25, powerCutMin: [10, 90],
    dataGapsPerWeek: [1, 3], dataGapMin: [5, 60], gatewayGapShare: 0.2,
    earlyMondayLoad: { prob: 0.5, tempC: [600, 760] },
    missedTapProb: 0.02, wrongTapProb: 0.02,
    qcRejectProb: 0.012, qcFaultRejectProb: 0.06,
  },
  noise: { powerRel: 0.004, powerAbsKw: 0.15, tempC: 1.0, currentRel: 0.004, scaleKg: 2 },
  // How operators respond when an alert reaches them (used only in closed-loop runs).
  response: { compliance: 0.85, responseMin: [2, 8] },
};
