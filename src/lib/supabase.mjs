// Durable copy of the bot's telemetry, in Postgres.
//
// The bot's own files stay the source of truth. This is not a dependency: if
// Supabase is slow, unreachable, or misconfigured, the bot claims exactly as it
// did before and the only consequence is a gap in the history.
//
// That is the whole design constraint. Claiming is decided in about a second
// and the portal throttles the read path at ~27-29 requests a minute, so a
// telemetry write must never sit in front of a poll or a claim. Hence:
//
//   * enqueue() is synchronous and in-memory - one array push, no I/O.
//   * the flush runs on its OWN timer, not from the poll loop, so a slow
//     round trip to Singapore cannot stall a cycle.
//   * every request carries an abort deadline.
//   * every failure is logged and swallowed. Rows are kept for one retry and
//     then dropped rather than growing without bound.
//
// Why this exists: bot.log rotates at 8MB (~35 hours) and the JSON files are
// capped, so the answer to "does a big release repeat at the same hour" was
// being destroyed on a rolling basis. One fully-watched day is not enough to
// answer it; a month is.
import { log } from './log.mjs';

const FLUSH_EVERY_MS = 20_000;
const REQUEST_TIMEOUT_MS = 8_000;
// A long outage must not eat memory. Oldest rows are dropped first: recent
// telemetry is worth more than a backlog nobody will read.
const MAX_QUEUED_PER_TABLE = 2_000;

// Tables whose rows are upserts rather than appends, and the column to match on.
const UPSERT_ON = {
  hai_tasks_seen: 'task_id',
  hai_daily: 'day',
  hai_drops: 'project,at',
  hai_volleys: 'project,at',
  // Both of these are re-sent every pass by the reconciler, so they need a
  // conflict target too or the second pass 409s on its own first pass.
  hai_claims: 'project,at',
  hai_held_snapshots: 'project,at',
};

let cfg = null;
let timer = null;
let queues = new Map(); // table -> rows[]
let dropped = 0;
let lastErrorAt = 0;

/** True when a url and key are configured and syncing is switched on. */
export function supabaseEnabled(config) {
  const s = config?.supabase;
  return Boolean(s && s.enabled !== false && s.url && s.key);
}

/**
 * Queue rows for the next flush. Synchronous and cheap - safe to call from
 * anywhere, including the poll loop.
 */
export function enqueue(table, rows) {
  if (!cfg || !table) return;
  const list = Array.isArray(rows) ? rows : [rows];
  if (!list.length) return;
  const q = queues.get(table) || [];
  q.push(...list);
  if (q.length > MAX_QUEUED_PER_TABLE) {
    dropped += q.length - MAX_QUEUED_PER_TABLE;
    q.splice(0, q.length - MAX_QUEUED_PER_TABLE);
  }
  queues.set(table, q);
}

async function postBatch(table, rows) {
  const on = UPSERT_ON[table];
  const url = `${cfg.url.replace(/\/+$/, '')}/rest/v1/${table}` + (on ? `?on_conflict=${encodeURIComponent(on)}` : '');
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), REQUEST_TIMEOUT_MS);
  try {
    const r = await fetch(url, {
      method: 'POST',
      signal: ac.signal,
      headers: {
        apikey: cfg.key,
        authorization: `Bearer ${cfg.key}`,
        'content-type': 'application/json',
        // merge-duplicates makes this an upsert; minimal keeps the response empty.
        prefer: on ? 'resolution=merge-duplicates,return=minimal' : 'return=minimal',
      },
      body: JSON.stringify(rows),
    });
    if (!r.ok) {
      const body = await r.text().catch(() => '');
      return { ok: false, status: r.status, body: body.slice(0, 200) };
    }
    return { ok: true };
  } catch (e) {
    return { ok: false, status: 0, body: String(e?.name === 'AbortError' ? 'timed out' : e?.message || e) };
  } finally {
    clearTimeout(t);
  }
}

/** Send whatever is queued. Never throws. */
export async function flushSupabase() {
  if (!cfg || !queues.size) return;
  for (const [table, rows] of [...queues.entries()]) {
    if (!rows.length) {
      queues.delete(table);
      continue;
    }
    // Take the batch out first: a failure must not block later rows behind a
    // row the server will never accept.
    queues.set(table, []);
    const res = await postBatch(table, rows);
    if (!res.ok) {
      const now = Date.now();
      // One line a minute at most; a sustained outage should not flood the log.
      if (now - lastErrorAt > 60_000) {
        lastErrorAt = now;
        log(`supabase: ${table} write failed (${res.status}) ${res.body} — telemetry only, claiming is unaffected`);
      }
    }
  }
  if (dropped) {
    log(`supabase: dropped ${dropped} queued row(s) to stay under the memory cap`);
    dropped = 0;
  }
}

/**
 * Begin syncing. Runs on its own timer so the poll loop never waits on it.
 * Returns a handle with stop(); returns null when not configured.
 */
export function startSupabase(config) {
  if (!supabaseEnabled(config)) return null;
  cfg = { url: String(config.supabase.url), key: String(config.supabase.key) };
  queues = new Map();
  clearInterval(timer);
  timer = setInterval(() => {
    flushSupabase().catch(() => {});
  }, FLUSH_EVERY_MS);
  if (timer.unref) timer.unref();
  log(`supabase: syncing telemetry to ${cfg.url.replace(/^https?:\/\//, '')} every ${FLUSH_EVERY_MS / 1000}s`);
  return {
    stop() {
      clearInterval(timer);
      timer = null;
      return flushSupabase().catch(() => {});
    },
  };
}

/** What is waiting to be sent, for the dashboard. */
export function supabaseStatus() {
  if (!cfg) return { enabled: false };
  let queued = 0;
  for (const rows of queues.values()) queued += rows.length;
  return { enabled: true, queued, lastErrorAt: lastErrorAt || null };
}

/** Test hook. */
export function _resetSupabaseForTests() {
  cfg = null;
  clearInterval(timer);
  timer = null;
  queues = new Map();
  dropped = 0;
  lastErrorAt = 0;
}
