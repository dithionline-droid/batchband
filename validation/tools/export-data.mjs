// Writes the fake plant's data to data/ as CSV files.
//   node tools/export-data.mjs            (default seed)
//   node tools/export-data.mjs 7          (another seed)
import { mkdirSync, writeFileSync } from 'node:fs';
import { runPlant } from '../src/plant/plant.js';
import { observedWeekCsv, observedEventsCsv, truthBatchesCsv, truthEventsCsv } from '../src/plant/csv.js';
import { observedWeeklySEC, truthWeeklyWaste } from '../src/plant/summary.js';

const seed = process.argv[2] ? Number(process.argv[2]) : undefined;
const plant = runPlant(seed === undefined ? {} : { seed });
mkdirSync('data/observed', { recursive: true });
mkdirSync('data/answer_key', { recursive: true });
for (let w = 1; w <= plant.cfg.weeks; w++) {
  writeFileSync(`data/observed/sensors_week${String(w).padStart(2, '0')}.csv`, observedWeekCsv(plant, w));
}
writeFileSync('data/observed/events.csv', observedEventsCsv(plant));
writeFileSync('data/answer_key/batches_truth.csv', truthBatchesCsv(plant));
writeFileSync('data/answer_key/events_truth.csv', truthEventsCsv(plant));
const sec = observedWeeklySEC(plant), waste = truthWeeklyWaste(plant);
writeFileSync('data/answer_key/weekly_summary.json', JSON.stringify({ seed: plant.cfg.seed, weeks: sec.map((s, i) => ({ ...s, plantedWasteKWh: waste[i] })) }, null, 2));
console.log(`Exported seed ${plant.cfg.seed}: ${plant.truth.batches.length} batches, ${plant.truth.events.length} answer-key events.`);
