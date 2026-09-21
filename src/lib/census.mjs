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
  //
  // The lower bound matters as much as the upper one. Without it, a timestamp
  // EARLIER than the last entry gives a negative gap, which is trivially under
  // the window, so an unrelated older drop is swallowed into the newest one and
  // its tasks vanish from the day they belong to. The poll loop always moves
  // forward, but the backfill replays log history into an existing file and a
  // clock correction can do it too.
  const gap = last ? atMs - last.at : Infinity;
  if (last && gap >= 0 && gap < SAME_VISIT_MS) {
    last.n = Math.max(last.n, n);
    last.at = Math.min(last.at, atMs);
  } else {
    drops.push({ at: atMs, n });
    // Out-of-order arrivals are rare; keeping the list sorted is cheaper than
    // every reader having to cope with an unsorted one.
    if (gap < 0) drops.sort((a, b) => a.at - b.at);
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

// --- forecast ---------------------------------------------------------------
//
// How many more tasks should appear today?
//
// This is NOT a model. With one fully-watched day and 1-3 observations per hour
// of day, fitting anything would be overfitting noise and reporting the result
// as insight. It is an hour-of-day average with the observed range around it,
// and it ships its own sample size so the number can be discounted properly.
//
// It gets better on its own: every day watched adds an observation to all 24
// hours, and `daysObserved` in the output is what says whether to believe it.

/** Hours of the local day that were fully watched, per hour index. */
function coverageByHour(drops, tzOffsetMin, nowMs) {
  const first = drops.length ? drops[0].at : nowMs;
  const dayStartUtc = (dayKey) => Date.parse(dayKey + 'T00:00:00Z') - tzOffsetMin * 60_000;
  const local = (t) => new Date(t + tzOffsetMin * 60_000);
  const days = [...new Set(drops.map((d) => local(d.at).toISOString().slice(0, 10)))].sort();

  // tasks[day][hour], and whether that hour was fully inside the watched span.
  const tasks = {};
  for (const d of drops) {
    const k = local(d.at).toISOString().slice(0, 10);
    const h = local(d.at).getUTCHours();
    tasks[k] = tasks[k] || {};
    tasks[k][h] = (tasks[k][h] || 0) + d.n;
  }

  const samples = Array.from({ length: 24 }, () => []);
  for (const k of days) {
    for (let h = 0; h < 24; h++) {
      const start = dayStartUtc(k) + h * 3_600_000;
      if (start < first || start + 3_600_000 > nowMs) continue; // not fully watched
      samples[h].push(tasks[k]?.[h] || 0);
    }
  }
  return { samples, days };
}

/**
 * Expected tasks for the rest of the local day, with the observed range.
 *
 * `confidence` is deliberately blunt. Anything under a handful of fully watched
 * days is a guess dressed as arithmetic, and the dashboard says so in words
 * rather than letting a tidy number imply more than it should.
 */
export function forecastRemaining(nowMs = Date.now(), tzOffsetMin = 330) {
  if (!drops.length) return { expected: null, lo: null, hi: null, daysObserved: 0, hoursLeft: null, confidence: 'none' };

  const { samples, days } = coverageByHour(drops, tzOffsetMin, nowMs);
  const local = new Date(nowMs + tzOffsetMin * 60_000);
  const hourNow = local.getUTCHours();
  const minuteNow = local.getUTCMinutes();

  let expected = 0;
  let lo = 0;
  let hi = 0;
  let thinnest = Infinity;
  let hoursLeft = 0;

  for (let h = hourNow; h < 24; h++) {
    const s = samples[h];
    // The current hour only counts for the fraction still to come.
    const frac = h === hourNow ? Math.max(0, 1 - minuteNow / 60) : 1;
    hoursLeft += frac;
    if (!s.length) {
      thinnest = 0;
      continue;
    }
    thinnest = Math.min(thinnest, s.length);
    const mean = s.reduce((a, b) => a + b, 0) / s.length;
    expected += mean * frac;
    lo += Math.min(...s) * frac;
    hi += Math.max(...s) * frac;
  }

  // Fully watched days: the honest denominator for all of the above.
  const first = drops[0].at;
  const daysObserved = days.filter((k) => {
    const s = Date.parse(k + 'T00:00:00Z') - tzOffsetMin * 60_000;
    return s >= first && s + 86_400_000 <= nowMs;
  }).length;

  const confidence = daysObserved >= 14 ? 'fair' : daysObserved >= 5 ? 'weak' : 'guess';

  return {
    expected: Math.round(expected),
    lo: Math.round(lo),
    hi: Math.round(hi),
    hoursLeft: Math.round(hoursLeft * 10) / 10,
    daysObserved,
    minSamplesPerHour: thinnest === Infinity ? 0 : thinnest,
    confidence,
  };
}

/** Tasks that appeared so far in the local day. */
export function tasksToday(nowMs = Date.now(), tzOffsetMin = 330) {
  const local = (t) => new Date(t + tzOffsetMin * 60_000).toISOString().slice(0, 10);
  const key = local(nowMs);
  const today = drops.filter((d) => local(d.at) === key);
  return {
    tasks: today.reduce((n, d) => n + d.n, 0),
    drops: today.length,
    big: today.filter((d) => d.n >= 20).length,
    lastAt: today.length ? today[today.length - 1].at : null,
  };
}
