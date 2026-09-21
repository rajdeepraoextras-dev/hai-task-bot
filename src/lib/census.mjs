// A census of every task the portal has ever shown us.
//
// The bot reads the full claimable listing on every poll, hands the ids to the
// claim path and throws the rest away. So after weeks of running there was no
// way to answer the most basic question about the work pool: are these the same
// tasks coming round again?
//
// The hypothesis worth testing is that a batch is not fresh work. If a hundred
// tasks are released and thirty are never completed, those thirty come back in
// a later batch alongside some new ones. If that is what happens, a "36 new
// tasks" drop may be mostly recycled, the real supply is far smaller than the
// drop sizes suggest, and a task that keeps reappearing is one other taskers
// keep declining - which is worth knowing before racing for it.
//
// Nothing here decides anything. It only records, because acting on an untested
// theory is how you end up with a confident bot that is wrong.
//
// Cost: an in-memory Map update per sighting (boards are non-empty about 0.1%
// of the time), and a debounced write. Never synchronous on the claim path.
import { readFile, writeFile, rename } from 'node:fs/promises';
import path from 'node:path';
import { DATA_DIR } from './paths.mjs';
import { log } from './log.mjs';

const CENSUS_PATH = path.join(DATA_DIR, 'task-census.json');

// A sighting is "the same visit" if it is within this of the last one, so a
// board that stays up across several polls counts once, not once per poll.
const SAME_VISIT_MS = 60 * 1000;
// Keep the file bounded. Oldest-last-seen are dropped first.
const MAX_TASKS = 20_000;
// Never write more often than this.
const FLUSH_EVERY_MS = 30 * 1000;

/** taskId -> { first, last, visits, title } */
let census = new Map();
let loaded = false;
let dirty = false;
let lastFlush = 0;

export async function loadCensus() {
  if (loaded) return;
  loaded = true;
  try {
    const raw = JSON.parse(await readFile(CENSUS_PATH, 'utf8'));
    for (const [id, v] of Object.entries(raw.tasks || {})) census.set(id, v);
  } catch {
    // No census yet is the normal first-run case.
  }
}

/**
 * Record that these tasks were on the board.
 *
 * @param {Array<{id?:string,title?:string}>} tasks raw listing objects
 * @param {(t:any)=>string} keyOf how to get the id (hai.taskKey)
 * @param {number} nowMs
 */
export function recordSighting(tasks, keyOf, nowMs) {
  if (!Array.isArray(tasks) || !tasks.length) return;
  for (const t of tasks) {
    const id = keyOf(t);
    if (!id) continue;
    const prev = census.get(id);
    if (!prev) {
      census.set(id, { first: nowMs, last: nowMs, visits: 1, title: t?.title ? String(t.title).slice(0, 120) : '' });
    } else {
      // Only count a new visit if the task went away and came back.
      if (nowMs - prev.last > SAME_VISIT_MS) prev.visits += 1;
      prev.last = nowMs;
      if (!prev.title && t?.title) prev.title = String(t.title).slice(0, 120);
    }
  }
  dirty = true;
}

/** Write at most every FLUSH_EVERY_MS. Safe to call from the poll loop. */
export async function flushCensus(nowMs = Date.now(), force = false) {
  if (!dirty) return;
  if (!force && nowMs - lastFlush < FLUSH_EVERY_MS) return;
  lastFlush = nowMs;
  dirty = false;

  // Bound the file: drop the tasks we have not seen for longest.
  if (census.size > MAX_TASKS) {
    const sorted = [...census.entries()].sort((a, b) => b[1].last - a[1].last).slice(0, MAX_TASKS);
    census = new Map(sorted);
  }

  const body = JSON.stringify({ updated: new Date(nowMs).toISOString(), tasks: Object.fromEntries(census) });
  try {
    const tmp = CENSUS_PATH + '.tmp';
    await writeFile(tmp, body);
    await rename(tmp, CENSUS_PATH);
  } catch (e) {
    log('census: could not write', String(e?.message || e));
  }
}

/**
 * What the census can say so far.
 *
 * `recycled` is the whole point: tasks seen on more than one separate visit.
 * A high share means batches are largely the same work coming round again.
 */
export function censusSummary(nowMs = Date.now()) {
  const all = [...census.entries()];
  if (!all.length) return { total: 0, recycled: 0, recycledPct: null, samples: 0, since: null, top: [], gaps: null };

  const recycled = all.filter(([, v]) => v.visits > 1);
  // Average time between first and last sighting, for tasks that came back.
  const spans = recycled.map(([, v]) => (v.last - v.first) / (v.visits - 1)).sort((a, b) => a - b);
  const med = spans.length ? spans[Math.floor(spans.length / 2)] : null;

  const top = recycled
    .sort((a, b) => b[1].visits - a[1].visits || b[1].last - a[1].last)
    .slice(0, 12)
    .map(([id, v]) => ({
      id,
      visits: v.visits,
      title: v.title || '',
      first: v.first,
      last: v.last,
      ageSec: Math.round((nowMs - v.last) / 1000),
    }));

  let since = Infinity;
  for (const [, v] of all) since = Math.min(since, v.first);

  return {
    total: all.length,
    recycled: recycled.length,
    recycledPct: Math.round((recycled.length / all.length) * 1000) / 10,
    since: Number.isFinite(since) ? since : null,
    medianReturnMs: med,
    top,
  };
}

/** Test hook. */
export function _resetCensusForTests() {
  census = new Map();
  loaded = false;
  dirty = false;
  lastFlush = 0;
}
