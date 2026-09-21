// Reconcile the bot's local files into Postgres, on a timer.
//
// Deliberately a RECONCILER rather than a set of write hooks scattered through
// the claim path. Three reasons:
//
//   1. Nothing in claim.mjs, check.mjs or hai.mjs changes. The path that earns
//      the money is not touched to add telemetry, which is exactly the sort of
//      change that has gone wrong on this project before.
//   2. It backfills for free. Whatever is already on disk - 56 drops, 91 claim
//      entries, the census - lands on the first run.
//   3. It is idempotent. Every write is an upsert on a natural key, so a failed
//      flush, a restart or a double-run costs nothing. If Supabase is down for
//      an hour the next cycle simply catches up.
//
// It runs on its own interval, never from the poll loop, and every failure is
// logged and swallowed. The local files remain the source of truth.
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { DATA_DIR, STATE_PATH, LOG_PATH } from './paths.mjs';
import { log } from './log.mjs';
import { enqueue, flushSupabase, supabaseEnabled } from './supabase.mjs';

const CENSUS_PATH = path.join(DATA_DIR, 'task-census.json');
const SYNC_EVERY_MS = 60_000;
// How much log to re-read for volleys and events. Comfortably more than one
// interval, so nothing is missed, and small enough not to be felt.
const LOG_TAIL_BYTES = 512 * 1024;
// Volleys are rare - roughly ten a day - so a 512KB tail covers minutes of
// polling but can easily contain none. The FIRST pass reads far wider so the
// existing history lands; after that the watermark makes the narrow tail
// sufficient, because anything new is by definition at the end of the file.
const LOG_FIRST_BYTES = 6 * 1024 * 1024;

const IST_MIN = 330;
const istDay = (ms) => new Date(ms + IST_MIN * 60_000).toISOString().slice(0, 10);
const iso = (ms) => new Date(ms).toISOString();

const LINE = /^\[([0-9T:.Z-]+)\]\s+([\s\S]*)$/;
const VOLLEY = /autoclaim: volley of (\d+) on ([^—]*?)\s*—\s*(\d+) won, (\d+) lost/;
const THROTTLED_N = /(\d+) throttled/;
const ERRORS_N = /(\d+) server error/;
const TIMINGS = /"tasks":(\d+),"listMs":(\d+)(?:,"listWaitMs":(\d+))?(?:,"heldMs":(\d+))?(?:,"claimMs":(\d+))?/;

// Only lines worth keeping. Routine polls are explicitly not stored: at ~30 a
// minute they are 43k rows a day and answer nothing the aggregates do not.
const NOTABLE =
  /rate limited|throttled|REFUSED|watch started|shutting down|session|could not|crashed|unreadable|tunnel: (up|probe)|alert window|blind: (CLAIMED|throttled)/i;

let timer = null;
// Only send log-derived rows newer than this, so each cycle sends the delta.
let logWatermark = 0;

async function readJson(p, fallback) {
  try {
    return JSON.parse(await readFile(p, 'utf8'));
  } catch {
    return fallback;
  }
}

/** On the first pass, include the rotated previous log so history is complete. */
async function firstPassLines() {
  const prev = await tail(LOG_PATH + '.1', LOG_FIRST_BYTES);
  const cur = await tail(LOG_PATH, LOG_FIRST_BYTES);
  return [...prev, ...cur];
}

async function tail(file, bytes) {
  try {
    const { open } = await import('node:fs/promises');
    const fh = await open(file, 'r');
    try {
      const { size } = await fh.stat();
      const start = Math.max(0, size - bytes);
      const buf = Buffer.alloc(size - start);
      await fh.read(buf, 0, buf.length, start);
      const lines = buf.toString('utf8').split('\n').filter(Boolean);
      if (start > 0) lines.shift(); // a sliced first line is not a record
      return lines;
    } finally {
      await fh.close();
    }
  } catch {
    return [];
  }
}

/** Everything the census knows: the drops, and the per-task sighting record. */
function fromCensus(census) {
  const drops = Array.isArray(census?.drops) ? census.drops : [];
  const tasks = census?.tasks && typeof census.tasks === 'object' ? census.tasks : {};

  enqueue(
    'hai_drops',
    drops
      .filter((d) => d && Number.isFinite(d.at) && Number.isFinite(d.n) && d.n > 0)
      .map((d) => ({ at: iso(d.at), tasks: d.n })),
  );

  enqueue(
    'hai_tasks_seen',
    Object.entries(tasks)
      .filter(([, v]) => v && Number.isFinite(v.first) && Number.isFinite(v.last))
      .map(([task_id, v]) => ({
        task_id,
        first_seen: iso(v.first),
        last_seen: iso(v.last),
        visits: v.visits || 1,
        title: v.title || '',
        updated_at: iso(Date.now()),
      })),
  );

  return drops;
}

/** The claim ledger, collapsed so a multi-win volley is one row with a count. */
function fromClaims(state) {
  const byInstant = new Map();
  for (const t of state?.claimLog || []) {
    const ms = new Date(t).getTime();
    if (!Number.isFinite(ms) || ms <= 0) continue;
    byInstant.set(ms, (byInstant.get(ms) || 0) + 1);
  }
  const rows = [...byInstant.entries()].map(([ms, count]) => ({ at: iso(ms), count, route: 'unknown' }));
  enqueue('hai_claims', rows);
  return byInstant;
}

/** Volleys, latency samples and notable events, from the log delta. */
function fromLog(lines) {
  const volleys = [];
  const latency = [];
  const events = [];
  let newest = logWatermark;

  for (const line of lines) {
    const m = LINE.exec(line);
    if (!m) continue;
    const at = Date.parse(m[1]);
    if (!Number.isFinite(at) || at <= logWatermark) continue;
    if (at > newest) newest = at;
    const rest = m[2];

    const v = VOLLEY.exec(rest);
    if (v) {
      volleys.push({
        at: iso(at),
        project: v[2].trim() || 'Project Dynamo',
        posts: Number(v[1]) || 0,
        won: Number(v[3]) || 0,
        lost: Number(v[4]) || 0,
        throttled: Number((THROTTLED_N.exec(rest) || [])[1]) || 0,
        errors: Number((ERRORS_N.exec(rest) || [])[1]) || 0,
        duration_ms: Number((/in (\d+)ms/.exec(rest) || [])[1]) || null,
      });
      continue;
    }

    const t = TIMINGS.exec(rest);
    if (t) {
      // Timings are only attached when the board was non-empty, which is
      // exactly when they matter.
      latency.push({ at: iso(at), kind: 'list', net_ms: Number(t[2]), wait_ms: t[3] ? Number(t[3]) : null });
      if (t[4]) latency.push({ at: iso(at), kind: 'held', net_ms: Number(t[4]), wait_ms: null });
      if (t[5]) latency.push({ at: iso(at), kind: 'claim', net_ms: Number(t[5]), wait_ms: null });
      continue;
    }

    if (NOTABLE.test(rest)) {
      events.push({ at: iso(at), kind: rest.split(':')[0].slice(0, 40), text: rest.slice(0, 500) });
    }
  }

  enqueue('hai_volleys', volleys);
  enqueue('hai_latency', latency);
  enqueue('hai_events', events);
  logWatermark = newest;
  return volleys;
}

/** What we hold right now, so rework spells and deadline pressure survive. */
function fromHeld(state) {
  const rows = [];
  for (const [, ps] of Object.entries(state?.projects || {})) {
    const h = ps?.held;
    if (!h || !Number.isFinite(h.at)) continue;
    rows.push({
      at: iso(h.at),
      held: h.count || 0,
      rework: (h.reworkIds || []).length,
      tasks: Array.isArray(h.tasks) ? h.tasks : [],
    });
  }
  enqueue('hai_held_snapshots', rows);
}

/** One row per IST day, rebuilt from whatever is on disk. */
function rollUp(drops, claimsByInstant, volleys) {
  const day = new Map();
  const bump = (k, f, n) => {
    const d = day.get(k) || { day: k, tasks_appeared: 0, drops: 0, big_drops: 0, claims: 0, volleys: 0, posts: 0, won: 0, lost: 0 };
    d[f] += n;
    day.set(k, d);
  };
  for (const d of drops) {
    if (!Number.isFinite(d?.at)) continue;
    const k = istDay(d.at);
    bump(k, 'drops', 1);
    bump(k, 'tasks_appeared', d.n || 0);
    if ((d.n || 0) >= 20) bump(k, 'big_drops', 1);
  }
  for (const [ms, n] of claimsByInstant) bump(istDay(ms), 'claims', n);
  for (const v of volleys) {
    const ms = Date.parse(v.at);
    if (!Number.isFinite(ms)) continue;
    const k = istDay(ms);
    bump(k, 'volleys', 1);
    bump(k, 'posts', v.posts);
    bump(k, 'won', v.won);
    bump(k, 'lost', v.lost);
  }
  enqueue('hai_daily', [...day.values()].map((d) => ({ ...d, updated_at: iso(Date.now()) })));
}

/** One reconciliation pass. Never throws. */
export async function syncOnce() {
  try {
    const [census, state, lines] = await Promise.all([
      readJson(CENSUS_PATH, { drops: [], tasks: {} }),
      readJson(STATE_PATH, {}),
      logWatermark ? tail(LOG_PATH, LOG_TAIL_BYTES) : firstPassLines(),
    ]);

    const drops = fromCensus(census);
    const claims = fromClaims(state);
    const volleys = fromLog(lines);
    fromHeld(state);
    // The rollup only sees volleys from this pass, so it is a running total
    // rather than a rebuild. The upsert means a later pass corrects it.
    rollUp(drops, claims, volleys);

    await flushSupabase();
  } catch (e) {
    log('supabase: sync pass failed', String(e?.message || e));
  }
}

/**
 * Begin reconciling. Own timer, never the poll loop. Returns a handle with
 * stop(); returns null when Supabase is not configured.
 */
export function startSync(config) {
  if (!supabaseEnabled(config)) return null;
  clearInterval(timer);
  // First pass shortly after start, so a restart shows up quickly without
  // competing with the browser launch.
  setTimeout(() => syncOnce().catch(() => {}), 10_000).unref?.();
  timer = setInterval(() => {
    syncOnce().catch(() => {});
  }, SYNC_EVERY_MS);
  if (timer.unref) timer.unref();
  return {
    stop() {
      clearInterval(timer);
      timer = null;
    },
  };
}

/** Test hook. */
export function _resetSyncForTests() {
  clearInterval(timer);
  timer = null;
  logWatermark = 0;
}
