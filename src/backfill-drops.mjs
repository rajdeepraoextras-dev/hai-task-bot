/**
 * Seed the drop history from the log files.
 *
 *   node src/backfill-drops.mjs
 *
 * The logs carry every drop and its size but rotate at 8MB (~35 hours), so the
 * "does a big release recur at the same time each day" question would otherwise
 * start from zero today and need a week before it could be asked. This reads
 * what is still on disk and writes it into the census file, once.
 *
 * Safe to re-run: drops already recorded at the same instant are not duplicated.
 */
import { readFile, writeFile, rename } from 'node:fs/promises';
import path from 'node:path';
import { DATA_DIR, LOG_PATH } from './lib/paths.mjs';

const CENSUS_PATH = path.join(DATA_DIR, 'task-census.json');
const LINE = /^\[([0-9T:.Z-]+)\] notified: .*? (\d+) new task\(s\)/;

const read = async (p) => {
  try {
    return await readFile(p, 'utf8');
  } catch {
    return '';
  }
};

const logs = (await read(LOG_PATH + '.1')) + (await read(LOG_PATH));
const found = [];
for (const line of logs.split('\n')) {
  const m = LINE.exec(line);
  if (!m) continue;
  const at = Date.parse(m[1]);
  const n = Number(m[2]);
  if (Number.isFinite(at) && n > 0) found.push({ at, n });
}
found.sort((a, b) => a.at - b.at);

let existing = { tasks: {}, drops: [] };
try {
  existing = JSON.parse(await readFile(CENSUS_PATH, 'utf8'));
} catch {
  /* first run */
}
const drops = Array.isArray(existing.drops) ? existing.drops : [];
const seen = new Set(drops.map((d) => d.at));

let added = 0;
for (const d of found) {
  if (seen.has(d.at)) continue;
  drops.push(d);
  seen.add(d.at);
  added += 1;
}
drops.sort((a, b) => a.at - b.at);

const body = JSON.stringify({ ...existing, drops, tasks: existing.tasks || {} });
const tmp = CENSUS_PATH + '.tmp';
await writeFile(tmp, body);
await rename(tmp, CENSUS_PATH);

const span = drops.length ? (drops[drops.length - 1].at - drops[0].at) / 3.6e6 : 0;
console.log(`found ${found.length} drop(s) in the logs, added ${added}, history now ${drops.length} over ${span.toFixed(1)}h`);
