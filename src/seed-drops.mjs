/**
 * Seed state.dropLog from the historical bot.log.
 *
 * The schedule only locks after MIN_SAMPLES drops, which live polling would
 * take the better part of an hour to gather — during which the bot keeps
 * losing races it now knows how to win. The log already contains months of
 * evidence, so mine it once.
 *
 * Read-only against the portal; the only write is to state.json.
 *
 *   npm run seed-drops -- --dry
 */
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadState, saveState } from './lib/state.mjs';
import { DATA_DIR } from './lib/paths.mjs';
import { recordDrop, inferSchedule, describeSchedule } from './lib/schedule.mjs';

const LOG_PATH = path.join(DATA_DIR, 'bot.log');
const LINE = /^\[([0-9T:.Z-]+)\]\s+poll\s+(\{.*)$/;

/**
 * A drop is a transition from "board empty" to "board has tasks". Parsed from
 * the JSON payload rather than by regexing for `"tasks":N`, so a nested field
 * of the same name elsewhere in the summary cannot be mistaken for the count.
 */
export function extractDrops(logText) {
  const drops = [];
  let wasEmpty = true;
  let lastEmptyAt = 0;
  for (const line of logText.split(/\r?\n/)) {
    const m = LINE.exec(line);
    if (!m) continue;
    const at = Date.parse(m[1]);
    if (!Number.isFinite(at)) continue;

    let payload;
    try {
      payload = JSON.parse(m[2]);
    } catch {
      continue; // a torn write mid-append; skip it rather than guessing
    }
    const projects = payload?.projects;
    if (!projects || typeof projects !== 'object') continue;

    const total = Object.values(projects).reduce(
      (n, p) => n + (p && typeof p === 'object' && Number.isFinite(p.tasks) ? p.tasks : 0),
      0,
    );
    // Midpoint of the bracketing polls, not the detection instant: this
    // history was gathered at 10s polling, so detection times run about 5s
    // late and a phase fitted to them aims the burst past the drop.
    if (total > 0 && wasEmpty) drops.push(lastEmptyAt ? (lastEmptyAt + at) / 2 : at);
    if (total === 0) lastEmptyAt = at;
    wasEmpty = total === 0;
  }
  return drops;
}

async function main() {
  const dry = process.argv.includes('--dry');
  let raw;
  try {
    // latin1, not utf8: an unclean shutdown left a run of NUL bytes in this
    // file, and strict decoding of the whole thing is not worth risking for a
    // line-oriented parse that skips anything unparseable anyway.
    raw = await readFile(LOG_PATH, 'latin1');
  } catch (e) {
    console.error(`cannot read ${LOG_PATH}: ${e.message}`);
    process.exit(1);
  }

  const found = extractDrops(raw);
  console.log(`parsed ${found.length} batch arrivals from ${path.basename(LOG_PATH)}`);
  if (!found.length) process.exit(1);

  let series = [];
  for (const at of found) series = recordDrop(series, at);
  const schedule = inferSchedule(series);
  console.log(`kept ${series.length} (deduped), schedule: ${describeSchedule(schedule)}`);
  if (schedule.locked) {
    console.log(`  period ${schedule.periodMs / 60000}m, phase +${(schedule.phaseMs / 1000).toFixed(1)}s, r=${schedule.r.toFixed(4)}`);
  }

  if (dry) {
    console.log('dry run, state not written');
    return;
  }

  const state = await loadState();
  if (state.loadFailed) {
    console.error('state.json is unreadable — refusing to overwrite it');
    process.exit(1);
  }
  state.dropLog = series;
  await saveState(state);
  console.log(`wrote ${series.length} drops to state.json`);
}

// Only run when invoked as a script. Without this guard, importing the module
// to test extractDrops would rewrite state.json as a side effect.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
