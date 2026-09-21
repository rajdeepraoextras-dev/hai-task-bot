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
    if (Array.isArray(raw.drops)) drops = raw.drops.filter((d) => d && Number.isFinite(d.at));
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

  const body = JSON.stringify({ updated: new Date(nowMs).toISOString(), drops, tasks: Object.fromEntries(census) });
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
  drops = [];
  loaded = false;
  dirty = false;
  lastFlush = 0;
}

// --- drop history -----------------------------------------------------------
//
// state.dropLog keeps bare timestamps for the schedule inference, and the log
// files carry the sizes but rotate every ~35 hours. So the question "does a big
// release recur at the same time each day" could only ever be asked about the
// last day and a half, which is not long enough to answer it.
//
// This keeps {at, n} for far longer, separately, so the scheduler's own input
// is left exactly as it is.

const MAX_DROPS_KEPT = 4000;
let drops = [];

export function loadedDrops() {
  return drops;
}

/** Record that a batch of `n` tasks appeared at `atMs`. */
export function recordDropSize(atMs, n) {
  if (!Number.isFinite(atMs) || !Number.isFinite(n) || n <= 0) return;
  const last = drops[drops.length - 1];
  // Same visit: a board polled repeatedly is one drop, whose size is its peak.
  if (last && atMs - last.at < SAME_VISIT_MS) {
    last.n = Math.max(last.n, n);
    last.at = Math.min(last.at, atMs);
  } else {
    drops.push({ at: atMs, n });
    if (drops.length > MAX_DROPS_KEPT) drops = drops.slice(-MAX_DROPS_KEPT);
  }
  dirty = true;
}

/**
 * Is there a daily rhythm, and does a big release repeat at the same hour?
 *
 * `bigRatio` is the honest test: how many cross-day pairs of big drops land at
 * the same clock time, against how many would by chance. Above 1 means a real
 * slot; it is reported alongside the pair count because a ratio computed from
 * two pairs is a hint, not a finding.
 *
 * @param {number} tzOffsetMin minutes to add to UTC for the local clock
 */
export function dropRhythm(nowMs = Date.now(), tzOffsetMin = 330, bigMin = 20, tolMin = 15) {
  if (!drops.length) return { total: 0, big: 0, byHour: [], bigRatio: null, bigPairs: 0, bigHits: 0, slots: [] };

  const local = (t) => new Date(t + tzOffsetMin * 60_000);
  const minOfDay = (t) => local(t).getUTCHours() * 60 + local(t).getUTCMinutes();
  const dayOf = (t) => local(t).toISOString().slice(0, 10);

  const byHour = Array.from({ length: 24 }, () => ({ drops: 0, tasks: 0, big: 0 }));
  for (const d of drops) {
    const h = local(d.at).getUTCHours();
    byHour[h].drops += 1;
    byHour[h].tasks += d.n;
    if (d.n >= bigMin) byHour[h].big += 1;
  }

  const big = drops.filter((d) => d.n >= bigMin);
  let pairs = 0;
  let hits = 0;
  for (let i = 0; i < big.length; i++) {
    for (let j = i + 1; j < big.length; j++) {
      if (dayOf(big[i].at) === dayOf(big[j].at)) continue;
      pairs += 1;
      let gap = Math.abs(minOfDay(big[i].at) - minOfDay(big[j].at));
      gap = Math.min(gap, 1440 - gap);
      if (gap <= tolMin) hits += 1;
    }
  }
  const expected = pairs * ((2 * tolMin + 1) / 1440);

  // The clock slots where big drops have actually landed, most recent first.
  const slots = big
    .slice()
    .sort((a, b) => b.at - a.at)
    .slice(0, 10)
    .map((d) => ({ at: d.at, n: d.n, hhmm: local(d.at).toISOString().slice(11, 16) }));

  return {
    total: drops.length,
    big: big.length,
    byHour,
    bigPairs: pairs,
    bigHits: hits,
    bigRatio: expected > 0 ? Math.round((hits / expected) * 10) / 10 : null,
    slots,
    since: drops[0].at,
  };
}
