import http from 'node:http';
import { readFile, stat, open } from 'node:fs/promises';
import path from 'node:path';
import { timingSafeEqual } from 'node:crypto';
import { STATE_PATH, LOG_PATH, DATA_DIR, CONFIG_PATH } from './paths.mjs';
import { log } from './log.mjs';
import { PAGE } from './dashboard-page.mjs';
import { requestBudget } from './hai.mjs';
import { readPause, setPause } from './pause.mjs';
import { claimTuning, peakClaimsInWindow } from './claim.mjs';
import { censusSummary, dropRhythm, forecastRemaining, tasksToday } from './census.mjs';
import { runtimeSnapshot } from './runtime.mjs';
import { netSnapshot, startNetcheck } from './netcheck.mjs';
import { statusOf } from './project-status.mjs';
import { loadProjects, projectsSnapshot } from './projects-watch.mjs';
import { publishStatus, pagesConfigured } from './pages.mjs';
import { inferSchedule, nextDropAt, describeSchedule } from './schedule.mjs';
// Defined here rather than imported from claim.mjs: the panel only reports the
// allowance, and coupling it to the claimer's internals meant a change there
// stopped the whole bot from starting.
const CLAIM_WINDOW_MS = 24 * 60 * 60 * 1000;

/** When the oldest claim still inside the window ages out, freeing a slot. */
function nextSlotFreesAt(claimLog, now = new Date()) {
  const cutoff = now.getTime() - CLAIM_WINDOW_MS;
  const live = (claimLog || [])
    .map((ts) => Date.parse(ts))
    .filter((t) => Number.isFinite(t) && t > cutoff)
    .sort((a, b) => a - b);
  return live.length ? live[0] + CLAIM_WINDOW_MS : null;
}
import { getCiFor, refreshCi } from './github.mjs';
import { buildPrs, warmPrs, getPrPage, getLabels, putLabels } from './prs.mjs';

const LOCK_PATH = path.join(DATA_DIR, 'claim.lock');
const TASK_URL = (id) => `https://ai.joinhandshake.com/annotations/fellow/task/${id}/continue`;

// Day boundaries in IST, not in whatever the host's timezone happens to be.
// The fellow, the portal's drop grid and every time shown on the dashboard are
// IST, so grouping claims by the host's local day would put a claim under the
// wrong heading the moment the machine's timezone differed.
const IST_TZ = 'Asia/Kolkata';
const IST_DAY = new Intl.DateTimeFormat('en-CA', {
  timeZone: IST_TZ,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

function localDayKey(ms) {
  // en-CA gives YYYY-MM-DD directly, which is the key format the page expects.
  return IST_DAY.format(new Date(ms));
}

// Volleys are rare, so the race tally needs a much wider slice of the log
// than the per-poll tail. Recomputed at most once a minute: a browser
// polling every few seconds must not drag megabytes off disk each time.
const RACE_TTL_MS = 60_000;
const RACE_BYTES = 3 * 1024 * 1024;
let raceCache = { at: 0, value: null };

const VOLLEY_RE = /volley of (\d+) on .*?— (\d+) won, (\d+) lost/;
const THROTTLE_RE = /(\d+) of (\d+) posts throttled|every post throttled/;

function pct(sorted, p) {
  if (!sorted.length) return null;
  return sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * p))];
}

/** Posts fired vs races won, over as much log as we can cheaply read. */
async function raceStats(now) {
  if (raceCache.value && now - raceCache.at < RACE_TTL_MS) return raceCache.value;
  const lines = await tailLines(LOG_PATH, RACE_BYTES, 200_000);
  const r = { volleys: 0, posts: 0, won: 0, lost: 0, throttledVolleys: 0, winRate: null, lastWinAt: null, since: null, lastRefusedAt: null, refusals: 0 };
  for (const line of lines) {
    const m = LINE_RE.exec(line);
    if (!m) continue;
    const t = Date.parse(m[1]) || 0;
    if (r.since === null && t) r.since = t;
    const v = VOLLEY_RE.exec(m[2]);
    if (v) {
      r.volleys += 1;
      r.posts += Number(v[1]) || 0;
      r.won += Number(v[2]) || 0;
      r.lost += Number(v[3]) || 0;
      if (Number(v[2]) > 0 && t) r.lastWinAt = t;
      if (THROTTLE_RE.test(m[2])) r.throttledVolleys += 1;
    } else if (THROTTLE_RE.test(m[2])) {
      r.throttledVolleys += 1;
    }
    // The portal saying no on its OWN rules - the only real evidence that a
    // ceiling exists. Our allowance figure is a guess; this is not.
    if (/autoclaim: the portal REFUSED/.test(m[2])) {
      r.refusals += 1;
      if (t) r.lastRefusedAt = t;
    }
  }
  const decided = r.won + r.lost;
  r.winRate = decided ? Math.round((r.won / decided) * 1000) / 10 : null;
  raceCache = { at: now, value: r };
  return r;
}

async function tailLines(file, maxBytes = 256 * 1024, maxLines = 1500) {
  let fh;
  try {
    fh = await open(file, 'r');
    const { size } = await fh.stat();
    const start = Math.max(0, size - maxBytes);
    const buf = Buffer.alloc(size - start);
    await fh.read(buf, 0, buf.length, start);
    const lines = buf.toString('utf8').split('\n').filter(Boolean);
    // A partial first line is likely sliced mid-record; drop it.
    if (start > 0) lines.shift();
    return lines.slice(-maxLines);
  } catch {
    return [];
  } finally {
    await fh?.close();
  }
}

const LINE_RE = /^\[([^\]]+)\]\s+([\s\S]*)$/;

/** Classify a log line so the UI can colour it. */
export function classify(rest) {
  if (/^poll \{/.test(rest)) return 'poll';
  if (/rate limited|429/i.test(rest)) return 'ratelimit';
  // Losing races is normal contention, not a fault. Classify it BEFORE the
  // error rule, because a lost-race line mentions any stray "server error(s)"
  // it saw and would otherwise be counted as a failure on the health panel.
  if (/^autoclaim: (lost|\d+ volley)|race\(s\)/i.test(rest)) return 'blocked';
  // Claim diagnostics quote the server's JSON verbatim, which contains an
  // "error" key even when the outcome is an ordinary lost race. They were
  // being counted as bot failures, inflating the error tally and hiding real
  // ones behind noise.
  if (/^autoclaim: (sample response|volley won nothing)/i.test(rest)) return 'blocked';
  if (/error|failed|crash|could not|unreadable|stuck|EPERM/i.test(rest)) return 'error';
  if (/^autoclaim: claimed|auto-claimed/i.test(rest)) return 'claim';
  if (/already-held|re-affirmed|needs attention|flagged for rework/i.test(rest)) return 'held';
  if (/watch started|shutting down|replacement page|recovered|dashboard:/i.test(rest)) return 'lifecycle';
  if (/blocked:|DRY RUN|uncertain|no claim|falling back|no targetable/i.test(rest)) return 'blocked';
  if (/^notified:/i.test(rest)) return 'notify';
  return 'info';
}

function parseEvents(lines, { includePolls = false } = {}) {
  const events = [];
  for (const line of lines) {
    const m = LINE_RE.exec(line);
    if (!m) continue;
    const [, ts, rest] = m;
    const kind = classify(rest);
    if (kind === 'poll' && !includePolls) continue;
    events.push({ ts, kind, text: rest.length > 600 ? rest.slice(0, 600) + '…' : rest });
  }
  return events.reverse();
}

function safeJson(s) {
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
}

const hrsAgo = (now, ms, h) => ms && now - ms < h * 3600 * 1000;

/** Read every source and assemble the status object. */
export async function buildStatus(config) {
  const now = Date.now();
  const out = { now, ok: true };

  // --- config summary (NEVER expose the telegram token or the dash token) ---
  out.config = {
    pollIntervalSeconds: config?.pollIntervalSeconds ?? null,
    taskDeadlineHours: config?.taskDeadlineHours ?? 24,
    projects: (config?.projects ?? []).map((p) => ({ id: p.id, name: p.name })),
    autoClaim: config?.autoClaim
      ? {
          enabled: config.autoClaim.enabled,
          dryRun: config.autoClaim.dryRun,
          maxClaimsPerDay: config.autoClaim.maxClaimsPerDay,
          maxConcurrentClaimed: config.autoClaim.maxConcurrentClaimed,
          allowancePer24h: config.autoClaim.allowancePer24h ?? null,
          volleySize: config.autoClaim.volleySize ?? null,
          strikePolling: config.autoClaim.strikePolling !== false,
          minSecondsBetweenClaims: config.autoClaim.minSecondsBetweenClaims,
          activeHours: config.autoClaim.activeHours,
          projects: config.autoClaim.projects,
        }
      : null,
  };
  if (!config) {
    try {
      const raw = JSON.parse(await readFile(CONFIG_PATH, 'utf8'));
      out.config.pollIntervalSeconds ??= raw.pollIntervalSeconds ?? null;
      out.config.autoClaim ??= raw.autoClaim ?? null;
      out.config.projects = out.config.projects.length ? out.config.projects : raw.projects || [];
    } catch {
      /* ignore */
    }
  }

  // --- state.json ---
  let state = null;
  try {
    state = JSON.parse(await readFile(STATE_PATH, 'utf8'));
  } catch (e) {
    out.state = { error: String(e).slice(0, 200) };
  }

  if (state) {
    const claimLog = Array.isArray(state.claimLog) ? state.claimLog : [];
    const today = localDayKey(now);
    const byDay = {};
    for (const iso of claimLog) {
      const t = Date.parse(iso);
      if (Number.isNaN(t)) continue;
      (byDay[localDayKey(t)] ||= []).push(iso);
    }
    const cap = out.config.autoClaim?.maxClaimsPerDay;
    out.claims = {
      total: claimLog.length,
      today: (byDay[today] || []).length,
      last24h: claimLog.filter((i) => hrsAgo(now, Date.parse(i), 24)).length,
      last7d: claimLog.filter((i) => hrsAgo(now, Date.parse(i), 24 * 7)).length,
      remainingToday: Number.isFinite(cap) && cap > 0 ? Math.max(0, cap - (byDay[today] || []).length) : null,
      byDay: Object.entries(byDay)
        .sort((a, b) => (a[0] < b[0] ? 1 : -1))
        .slice(0, 30)
        .map(([day, list]) => ({ day, count: list.length, times: list.slice(-30) })),
      recent: claimLog.slice(-25).reverse(),
      last: claimLog[claimLog.length - 1] || null,
    };
    // Inferred drop grid — what the watch loop aims its request budget at.
    const sched = inferSchedule(Array.isArray(state.dropLog) ? state.dropLog : []);
    const nextAt = nextDropAt(sched, now);
    out.schedule = {
      locked: !!sched.locked,
      summary: describeSchedule(sched, now),
      periodMin: sched.locked ? Math.round(sched.periodMs / 60000) : null,
      phaseSec: sched.locked ? Math.round(sched.phaseMs / 100) / 10 : null,
      spreadSec: sched.locked ? Math.round(sched.spreadMs / 100) / 10 : null,
      samples: sched.samples || 0,
      inliers: sched.inliers ?? null,
      nextDropAt: nextAt,
      nextDropInSec: nextAt ? Math.round((nextAt - now) / 1000) : null,
      observed: (Array.isArray(state.dropLog) ? state.dropLog : []).slice(-24),
    };

    // The portal's allowance is per rolling 24h, not per calendar day, so this
    // is the number that decides whether a claim can succeed at all.
    const inWindow = claimLog.filter((i) => now - Date.parse(i) < CLAIM_WINDOW_MS).length;
    const freesAt = nextSlotFreesAt(claimLog, new Date(now));
    // What the portal is believed to allow per rolling 24h (informational;
    // nothing is gated on it locally). A local per-day gate, if one is set at
    // all, is reported separately.
    const allowanceRaw = Number(out.config?.autoClaim?.allowancePer24h);
    const claimCap = Number.isFinite(allowanceRaw) && allowanceRaw > 0 ? allowanceRaw : null;
    const localDailyCap =
      Number(out.config?.autoClaim?.maxClaimsPerDay) > 0 ? Number(out.config.autoClaim.maxClaimsPerDay) : null;
    // Two independent ceilings: 10 claims per rolling 24h, and 10 held at once.
    // Submitting a task frees a concurrent slot but NOT a 24h claim slot, so
    // either one alone can stop a claim and both need showing.
    const concurrentCap =
      Number(out.config?.autoClaim?.maxConcurrentClaimed) > 0 ? Number(out.config.autoClaim.maxConcurrentClaimed) : null;
    // Read from `state`, not `out.projects`: this block runs before out.projects
    // is built, so reducing over it silently yielded zero - the panel reported
    // "0 held, blind claim ready" while a rework task was in fact held and
    // blocking it.
    const heldSnapshots = Object.values(state.projects || {}).map((p) => p?.held).filter(Boolean);
    const heldNow = heldSnapshots.reduce((n, h) => n + (Number(h.count) || 0), 0);
    // Rework tasks occupy claim slots until they are submitted, so they are
    // worth reporting separately from the plain held count.
    const reworkHeld = heldSnapshots.reduce((n, h) => n + ((h.reworkIds || []).length || 0), 0);
    // The most claims ever achieved in any rolling 24h. This is measured, so
    // it is the honest yardstick for whether the believed allowance is real.
    const observedMax = peakClaimsInWindow(state.claimLog, CLAIM_WINDOW_MS);

    // Only the portal can tell us we are capped. It never has: zero REFUSED
    // lines in the retained log, against 31 occasions above the believed 10.
    const refusedAt = raceCache.value?.lastRefusedAt || null;
    const refusedRecently = refusedAt != null && now - refusedAt < 86400000;

    out.claimWindow = {
      reworkHeld,
      used: inWindow,
      cap: claimCap,
      believedCap: claimCap,
      observedMax24h: observedMax || null,
      capConfirmed: refusedRecently,
      lastRefusedAt: refusedAt,
      // Evidence, not arithmetic against a number we invented.
      atCap: refusedRecently,
      held: heldNow,
      concurrentCap,
      atConcurrentCap: concurrentCap != null && heldNow >= concurrentCap,
      nextSlotAt: freesAt,
      nextSlotInSec: freesAt ? Math.max(0, Math.round((freesAt - now) / 1000)) : null,
      // Local gates: null means switched off (the portal decides).
      localDailyCap,
      localConcurrentCap: concurrentCap,
    };

    out.lastClaimAttemptAt = state.lastClaimAttemptAt || 0;
    out.lastHeartbeatAt = state.lastHeartbeatAt || 0;
    out.sessionExpiredAlert = (state.lastSessionAlertAt || 0) > 0;
    out.stateLoadFailed = !!state.loadFailed;
    out.pause = await readPause();

    // GitHub CI for the repos behind the held tasks. Cached with a background
    // refresh, so a dashboard load never waits on the GitHub API.
    const repoUrls = Object.values(state.projects || {})
      .flatMap((ps) => (ps.held?.tasks || []).map((t) => t.repoUrl))
      .filter(Boolean);
    refreshCi(config, repoUrls);
    const ci = getCiFor(repoUrls);
    out.ciKnown = Object.keys(ci).length;
    out.ciTracked = new Set(repoUrls).size;

    out.projects = (out.config.projects || []).map((p) => {
      const ps = (state.projects || {})[p.id] || {};
      const checkedAt = ps.checkedAt ? Date.parse(ps.checkedAt) : 0;
      const av = ps.availability || {};
      const windows = (Array.isArray(av.windows) ? av.windows : []).slice(-40).reverse();
      const openWindow = av.windowStart
        ? { start: av.windowStart, peak: av.peak || 0, openMs: now - av.windowStart }
        : null;

      // Claims that landed inside each window make the history genuinely useful:
      // "50 tasks were up for 56 minutes and we got 1" is the story that matters.
      const claimTimes = (state.claimLog || []).map((i) => Date.parse(i)).filter((n) => !Number.isNaN(n));
      const withClaims = windows.map((w) => ({
        ...w,
        durationMs: Math.max(0, (w.end || 0) - (w.start || 0)),
        claims: claimTimes.filter((t) => t >= w.start && t <= w.end + 60000).length,
      }));

      const held = ps.held || null;
      return {
        id: p.id,
        name: p.name,
        hasClaimable: !!ps.hasClaimable,
        tasksListed: ps.tasksListed ?? 0,
        newTaskCount: ps.count || 0,
        lastCheckedAt: checkedAt || null,
        lastCheckedAgoSec: checkedAt ? Math.round((now - checkedAt) / 1000) : null,
        lastNotifyAt: ps.lastNotifyAt || 0,
        lastHeldNagAt: ps.lastHeldNagAt || 0,
        lastClaimVerdict: ps.lastClaimVerdict || null,
        availability: {
          lastAvailableAt: av.lastAvailableAt || 0,
          lastAvailableAgoSec: av.lastAvailableAt ? Math.round((now - av.lastAvailableAt) / 1000) : null,
          open: openWindow,
          windows: withClaims,
          windows24h: withClaims.filter((w) => hrsAgo(now, w.end, 24)).length,
          uptimePct24h: (() => {
            const cutoff = now - 24 * 3600 * 1000;
            let ms = 0;
            for (const w of withClaims) if (w.end > cutoff) ms += Math.min(w.end, now) - Math.max(w.start, cutoff);
            if (openWindow) ms += now - Math.max(openWindow.start, cutoff);
            return Math.round((ms / (24 * 3600 * 1000)) * 1000) / 10;
          })(),
        },
        held: held
          ? {
              count: held.count,
              at: held.at,
              ageSec: held.at ? Math.round((now - held.at) / 1000) : null,
              tasks: (held.ids || []).map((id) => {
                const t = (held.tasks || []).find((x) => x.id === id) || {};
                const since = t.firstSeenAt || null;
                const heldMs = since ? now - since : null;
                // The fellow's own deadline, not the stage's. The stage
                // limit is still reported below, because it is real data and
                // worth seeing - it is just not what runs out.
                const deadlineH = Number(out.config.taskDeadlineHours) || 24;
                const limitMs = deadlineH * 3600 * 1000;
                return {
                  id,
                  short: String(id).slice(0, 8),
                  rework: (held.reworkIds || []).includes(id),
                  url: TASK_URL(id),
                  status: t.status ?? null,
                  // Nothing sitting in activeTasks has been submitted by you —
                  // submitting moves it out of the active list entirely.
                  submitted: false,
                  build: t.buildStatus ?? null,
                  stage: t.stageName ?? null,
                  priority: t.priority ?? null,
                  heldSince: since,
                  heldMs,
                  heldExact: !!t.seenExact,
                  // What the portal says about the pipeline stage itself.
                  stageTimeLimitSec: t.timeLimitSec ?? null,
                  timeLimitSec: limitMs / 1000,
                  remainingMs: heldMs != null ? limitMs - heldMs : null,
                  repoUrl: t.repoUrl ?? null,
                  category: t.category ?? null,
                  ci: t.repoUrl ? ci[t.repoUrl] || null : null,
                };
              }),
              reworkCount: (held.reworkIds || []).length,
              freeSlots:
                Number(out.config.autoClaim?.maxConcurrentClaimed) > 0
                  ? Math.max(0, out.config.autoClaim.maxConcurrentClaimed - held.count)
                  : null,
            }
          : null,
      };
    });
  }

  // --- claim.lock ---
  try {
    const raw = await readFile(LOCK_PATH, 'utf8');
    let lock;
    try {
      lock = JSON.parse(raw);
    } catch {
      lock = { pid: Number(raw) || 0, ts: 0 };
    }
    out.lock = {
      pid: Number(lock.pid) || 0,
      ts: Number(lock.ts) || 0,
      ageSec: lock.ts ? Math.round((now - Number(lock.ts)) / 1000) : null,
    };
  } catch {
    out.lock = null;
  }

  // --- log tail: events, liveness, health counters ---
  const lines = await tailLines(LOG_PATH);
  out.events = parseEvents(lines).slice(0, 120);

  let lastPollAt = 0;
  const pollTimes = [];
  // Only present on non-empty boards - which is exactly when they matter.
  const listMs = [];
  const listWaitMs = [];
  const claimMs = [];
  // pollsFailed is counted separately from `errors` on purpose.
  //
  // On 2026-09-24 a thunderstorm made the wifi drop repeatedly. The bot kept
  // polling at a full 28/min and kept writing a log line for every poll, but
  // every one came back `"Project Dynamo":"error 0"` from a `Failed to fetch`.
  // Three separate health checks counted poll LINES, saw 28/min, and reported
  // the bot healthy while it was blind for 40 minutes. Counting lines is not
  // counting polls: what matters is how many of them came back with a board.
  const health = { polls: 0, pollsFailed: 0, errors: 0, rateLimited: 0, claims: 0, restarts: 0, notifies: 0 };
  const hourAgo = now - 3600 * 1000;
  for (const line of lines) {
    const m = LINE_RE.exec(line);
    if (!m) continue;
    const t = Date.parse(m[1]) || 0;
    const kind = classify(m[2]);
    if (kind === 'poll') {
      pollTimes.push(t);
      if (t > lastPollAt) {
        lastPollAt = t;
        out.lastPollSummary = safeJson(m[2].slice(5));
      }
      const lm = /"listMs":(\d+)/.exec(m[2]);
      if (lm) listMs.push(Number(lm[1]));
      // Time queued behind OUR OWN rate limiter before the request left the
      // machine. It has the opposite fix to network time: waitMs means poll
      // less, netMs means move closer. Without splitting them, the ~1s
      // reaction time cannot be attributed, and the wrong fix is expensive.
      const lw = /"listWaitMs":(\d+)/.exec(m[2]);
      if (lw) listWaitMs.push(Number(lw[1]));
      const cm = /"claimMs":(\d+)/.exec(m[2]);
      if (cm) claimMs.push(Number(cm[1]));
    }
    if (t < hourAgo) continue;
    if (kind === 'poll') {
      health.polls += 1;
      // The poll ran, reached the portal and got nothing usable back. This is
      // what a flaky link looks like from in here, and it is invisible if you
      // only count that a poll happened.
      if (/"error \d+"|"error":\s*\d+/.test(m[2])) health.pollsFailed += 1;
    }
    else if (kind === 'error') health.errors += 1;
    else if (kind === 'ratelimit') health.rateLimited += 1;
    else if (kind === 'claim') health.claims += 1;
    else if (kind === 'notify') health.notifies += 1;
    if (/watch started/i.test(m[2])) health.restarts += 1;
  }

  // Median gap between polls tells you the real cadence, not the configured one.
  const gaps = [];
  for (let i = 1; i < pollTimes.length; i++) {
    const g = pollTimes[i] - pollTimes[i - 1];
    if (g > 0 && g < 10 * 60 * 1000) gaps.push(g);
  }
  gaps.sort((a, b) => a - b);
  health.medianPollGapSec = gaps.length ? Math.round(gaps[Math.floor(gaps.length / 2)] / 100) / 10 : null;
  health.pollsOk = health.polls - health.pollsFailed;
  health.pollFailPct = health.polls ? Math.round((health.pollsFailed / health.polls) * 1000) / 10 : 0;
  // Blind means: polling, authenticated, and seeing nothing anyway.
  health.blind = health.polls >= 20 && health.pollFailPct >= 50;
  health.windowLabel = 'last hour';
  health.budget = requestBudget(); // portal requests used in the trailing minute
  out.health = health;

  // The listing read, not the claim, is what loses races: 3096ms on the
  // 2026-09-21T21:00 drop against a ~450ms median, on a board that cleared
  // in about a second.
  listMs.sort((a, b) => a - b);
  claimMs.sort((a, b) => a - b);
  out.latency = {
    listP50: pct(listMs, 0.5), listP95: pct(listMs, 0.95), listMax: listMs[listMs.length - 1] ?? null,
    claimP50: pct(claimMs, 0.5), claimMax: claimMs[claimMs.length - 1] ?? null,
    samples: listMs.length,
    // Self-inflicted queueing. check.mjs attaches this only when it exceeds
    // 5ms, so an empty sample means the limiter never made us wait.
    waitP50: pct(listWaitMs.slice().sort((a, b) => a - b), 0.5),
    waitMax: listWaitMs.length ? Math.max(...listWaitMs) : null,
    waitSamples: listWaitMs.length,
  };

  // What the poll loop is doing right now, and the portal's own cooldown on
  // the blind path - which silently makes it return 'miss' while in force.
  out.runtime = runtimeSnapshot(now);
  const blindOkAt = Number(state.claimNextOkAt) || 0;
  out.runtime.blindCooldownSec = blindOkAt > now ? Math.ceil((blindOkAt - now) / 1000) : 0;
  out.runtime.blindOkAt = blindOkAt || null;

  // In-memory claim state: a standoff the portal asked for otherwise looks
  // exactly like a quiet board.
  try {
    const t = claimTuning();
    out.tuning = {
      ...t,
      cooldownSecLeft: t.cooldownUntil > now ? Math.ceil((t.cooldownUntil - now) / 1000) : 0,
    };
  } catch {
    out.tuning = null;
  }

  out.race = await raceStats(now);

  // Is a batch fresh work, or the same tasks coming round again? Recorded on
  // the poll path; this only reads what is already in memory.
  try {
    out.census = censusSummary(now);
    // IST: the clock the operator actually thinks in.
    out.rhythm = dropRhythm(now, 330);

    // Forecast and capture. The bottom line is not how many tasks appeared or
    // how many we claimed, but the ratio: everything else is an input to it.
    const td = tasksToday(now, 330);
    const IST_DAY = (t) => new Date(t + 330 * 60_000).toISOString().slice(0, 10);
    const claimedToday = (state.claimLog || [])
      .map((t) => new Date(t).getTime())
      .filter((t) => Number.isFinite(t) && t > 0 && IST_DAY(t) === IST_DAY(now)).length;
    out.forecast = {
      ...forecastRemaining(now, 330),
      appearedToday: td.tasks,
      dropsToday: td.drops,
      bigToday: td.big,
      claimedToday,
      capturePct: td.tasks > 0 ? Math.round((claimedToday / td.tasks) * 1000) / 10 : null,
      lastDropAt: td.lastAt,
      sinceLastDropSec: td.lastAt ? Math.round((now - td.lastAt) / 1000) : null,
    };
  } catch {
    out.census = null;
  }

  // Uptime since the most recent "watch started".
  let startedAt = 0;
  for (const line of lines) {
    const m = LINE_RE.exec(line);
    if (m && /watch started/i.test(m[2])) startedAt = Date.parse(m[1]) || startedAt;
  }
  // The log tail holds ~25 minutes, so on a long-lived process the
  // "watch started" line has scrolled away and this used to report 0m.
  // The dashboard runs inside the bot, so its own uptime is the answer.
  out.uptimeSec = Math.round(process.uptime());
  out.startedAt = startedAt || now - out.uptimeSec * 1000;

  out.lastPollAt = lastPollAt;
  out.lastPollAgoSec = lastPollAt ? Math.round((now - lastPollAt) / 1000) : null;

  const poll = out.config.pollIntervalSeconds || 90;
  const lockFresh = out.lock && out.lock.ageSec != null && out.lock.ageSec < 120;
  const pollFresh = out.lastPollAgoSec != null && out.lastPollAgoSec < Math.max(30, poll * 4);
  out.alive = !!(pollFresh && (lockFresh || out.lock == null));

  try {
    out.logSizeBytes = (await stat(LOG_PATH)).size;
  } catch {
    out.logSizeBytes = null;
  }

  // Link health right now. Measured by our own probe rather than read out of
  // the poll log, because listMs only exists on a non-empty board and the
  // board is empty most of the time.
  out.net = netSnapshot(now);

  // What the portal says about the project itself. PROJECT_PAUSED keeps tasks
  // listed while refusing every claim, so without this a paused project looks
  // exactly like an unlucky day.
  //
  // Every project the sweep has ever seen, not just the configured ones. Four
  // projects on this account had never been looked at, and with the card
  // driven off config.projects they were invisible - the dashboard showed one
  // paused project and gave no hint the others existed.
  const cfgIds = (config?.projects || []).map((p) => p.id);
  const cfgNames = new Map((config?.projects || []).map((p) => [p.id, p.name]));
  const discovered = projectsSnapshot(await loadProjects(), cfgIds, now);
  const byId = new Map();
  for (const p of discovered.projects) {
    byId.set(p.id, { id: p.id, name: p.name, configured: p.configured, firstSeen: p.firstSeen, ...statusOf(state, p.id, now) });
  }
  // A configured project the sweep has not seen still belongs on the list.
  for (const id of cfgIds) {
    if (!byId.has(id)) byId.set(id, { id, name: cfgNames.get(id) || id.slice(0, 8), configured: true, ...statusOf(state, id, now) });
  }
  out.projectStatus = [...byId.values()].sort((a, b) => Number(b.configured) - Number(a.configured));
  out.projectSweep = { sweptAt: discovered.sweptAt, sweptAgoSec: discovered.sweptAgoSec, count: discovered.count };

  return out;
}

/** Raw-ish log tail for the live log panel. */
export async function buildLogs({ limit = 400, includePolls = false, q = '' } = {}) {
  const lines = await tailLines(LOG_PATH);
  let events = parseEvents(lines, { includePolls });
  if (q) {
    const needle = q.toLowerCase();
    events = events.filter((e) => e.text.toLowerCase().includes(needle));
  }
  return { lines: events.slice(0, Math.min(2000, Math.max(1, limit))), total: events.length };
}

// --- auth -------------------------------------------------------------------

const COOKIE = 'hai_dash';

function safeEq(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  if (x.length !== y.length) return false;
  return timingSafeEqual(x, y);
}

function presentedToken(req, url) {
  const fromQuery = url.searchParams.get('k');
  if (fromQuery) return fromQuery;
  const auth = req.headers['x-dash-token'];
  if (auth) return String(auth);
  const raw = req.headers.cookie || '';
  for (const part of raw.split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === COOKIE) return decodeURIComponent(v.join('='));
  }
  return '';
}

const LOGIN_PAGE = `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">
<title>HAI Task Bot</title>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link href="https://fonts.googleapis.com/css2?family=Poppins:wght@400;500;600&display=swap" rel="stylesheet">
<style>
:root{color-scheme:dark}
body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0c1017;
 font:15px/1.5 Poppins,system-ui,-apple-system,Segoe UI,sans-serif;color:#f2f5fa}
form{background:#131a26;border:1px solid #2d3a52;border-radius:16px;padding:28px;width:min(360px,92vw)}
h1{margin:0 0 4px;font-size:18px;font-weight:600}p{margin:0 0 18px;color:#8892a3;font-size:13px}
input{width:100%;box-sizing:border-box;padding:11px 13px;border-radius:10px;border:1px solid #243044;
 background:#0f1520;color:#f2f5fa;font-size:15px;font-family:Poppins,system-ui,sans-serif}
button{margin-top:12px;width:100%;padding:11px;border:0;border-radius:10px;background:linear-gradient(135deg,#3987e5,#9085e9);color:#fff;
 font-size:15px;font-weight:600;cursor:pointer;font-family:Poppins,system-ui,sans-serif}
</style>
<form method="GET"><h1>HAI Task Bot</h1><p>Enter the dashboard access token.</p>
<input name="k" type="password" placeholder="Access token" autofocus autocomplete="current-password">
<button>Open dashboard</button></form>`;

/**
 * Start the status dashboard.
 *
 * Binds to config.dashboardHost (loopback by default). When a dashboardToken is
 * set every request must present it, as `?k=`, an `x-dash-token` header, or the
 * cookie a successful `?k=` sets. That token is the only thing standing between
 * the public internet and this page once a tunnel is pointed at it, so the
 * server refuses to bind to a non-loopback address without one.
 *
 * Non-blocking; never throws. Returns the server, or null if disabled.
 */
// Snapshot the status to GitHub Pages on a timer, so the dashboard has
// something to render when the tunnel is not answering.
//
// The tunnel is the weakest link here: over one run it flapped 22 times that
// self-rescued before the recycle threshold and 11 times that recycled. While
// it is flapping roughly one request in five hangs outright, which the user
// sees as a completely blank page even though the bot is polling normally.
//
// Cadence is a compromise. Each publish is two GitHub API calls, so 60s costs
// ~120/hour against a 5000/hour quota - negligible. The real constraint is the
// SECONDARY rate limit, which is about burst and repetition rather than volume
// and which this account has tripped once already; repeatedly rewriting one
// file is exactly the shape that triggers it. Hence a minute, not seconds, and
// a hard backoff whenever GitHub pushes back.
const STATUS_PUBLISH_MS = 60_000;
const STATUS_BACKOFF_MS = 10 * 60_000;
let statusTimer = null;
let statusMutedUntil = 0;
let statusLoggedFail = 0;

export function startStatusPublish(config) {
  if (statusTimer || !pagesConfigured(config)) return null;
  const tick = async () => {
    if (Date.now() < statusMutedUntil) return;
    try {
      const res = await publishStatus(config, await buildStatus(config));
      if (!res.ok && !res.skipped) {
        // Back right off: a failing publish on a timer is how a secondary
        // rate limit turns into a sustained one.
        statusMutedUntil = Date.now() + STATUS_BACKOFF_MS;
        if (Date.now() - statusLoggedFail > 60 * 60_000) {
          statusLoggedFail = Date.now();
          log(`pages: status snapshot failed (${res.error}) — backing off ${STATUS_BACKOFF_MS / 60000}min`);
        }
      }
    } catch {
      statusMutedUntil = Date.now() + STATUS_BACKOFF_MS;
    }
  };
  statusTimer = setInterval(() => { tick().catch(() => {}); }, STATUS_PUBLISH_MS);
  if (statusTimer.unref) statusTimer.unref();
  tick().catch(() => {});
  log(`pages: publishing a status snapshot every ${STATUS_PUBLISH_MS / 1000}s`);
  return { stop() { clearInterval(statusTimer); statusTimer = null; } };
}

export function startDashboard(config) {
  const port = config?.dashboardPort ?? 7878;
  if (!port) return null;
  const host = config?.dashboardHost || '127.0.0.1';
  const token = config?.dashboardToken || '';
  const loopback = host === '127.0.0.1' || host === 'localhost' || host === '::1';
  startNetcheck(); // own timer, neutral endpoint, never touches the portal budget
  startStatusPublish(config); // snapshot to Pages so a flaky tunnel cannot blank the dashboard
  const allowOrigins = Array.isArray(config?.dashboardAllowOrigins) ? config.dashboardAllowOrigins : [];

  if (!loopback && !token) {
    log(`dashboard: REFUSING to bind ${host}:${port} with no dashboardToken set — staying on 127.0.0.1`);
    return startDashboard({ ...config, dashboardHost: '127.0.0.1' });
  }

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');

      // Cross-origin access for the GitHub Pages copy of the dashboard. Only
      // origins named in config get the headers, and the token is still
      // required on every request; the preflight itself carries no token.
      const origin = String(req.headers.origin || '');
      const corsOk = Boolean(origin) && allowOrigins.includes(origin);
      const cors = corsOk
        ? {
            'access-control-allow-origin': origin,
            'access-control-allow-headers': 'x-dash-token, content-type',
            'access-control-allow-methods': 'GET, POST, OPTIONS',
            'access-control-max-age': '600',
            vary: 'origin',
          }
        : {};
      if (req.method === 'OPTIONS') {
        res.writeHead(corsOk ? 204 : 403, cors);
        res.end();
        return;
      }

      if (token && !safeEq(presentedToken(req, url), token)) {
        // JSON for API callers (the Pages copy reads the status code); the
        // token prompt for a browser landing on the page itself.
        if (url.pathname.startsWith('/api/')) {
          res.writeHead(401, { ...cors, 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
          res.end('{"error":"unauthorized"}');
        } else {
          res.writeHead(401, { ...cors, 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
          res.end(LOGIN_PAGE);
        }
        return;
      }

      const headers = { 'cache-control': 'no-store', ...cors };
      // A correct ?k= gets remembered so refreshes and the API calls work.
      if (token && url.searchParams.get('k')) {
        headers['set-cookie'] =
          `${COOKIE}=${encodeURIComponent(token)}; Path=/; Max-Age=31536000; HttpOnly; SameSite=Lax`;
      }

      if (url.pathname === '/api/status') {
        const body = JSON.stringify(await buildStatus(config));
        res.writeHead(200, { ...headers, 'content-type': 'application/json; charset=utf-8' });
        res.end(body);
        return;
      }

      if (url.pathname === '/api/logs') {
        const body = JSON.stringify(
          await buildLogs({
            limit: Number(url.searchParams.get('limit')) || 400,
            includePolls: url.searchParams.get('polls') === '1',
            q: url.searchParams.get('q') || '',
          }),
        );
        res.writeHead(200, { ...headers, 'content-type': 'application/json; charset=utf-8' });
        res.end(body);
        return;
      }

      // --- PR Pipeline Monitor -------------------------------------------
      // The page is served as-is and gets its data from these two endpoints,
      // so no separate server, python refresh loop or browser PAT is needed.
      if (url.pathname === '/prs' || url.pathname === '/prs/') {
        res.writeHead(200, { ...headers, 'content-type': 'text/html; charset=utf-8' });
        res.end(await getPrPage(config));
        return;
      }

      if (url.pathname === '/api/prs') {
        const body = await buildPrs(config);
        res.writeHead(body?.error && !body.prs ? 503 : 200, {
          ...headers,
          'content-type': 'application/json; charset=utf-8',
        });
        res.end(JSON.stringify(body));
        return;
      }

      if (url.pathname === '/api/labels') {
        if (req.method === 'GET') {
          res.writeHead(200, { ...headers, 'content-type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify(await getLabels(config)));
          return;
        }
        if (req.method === 'POST') {
          const chunks = [];
          for await (const c of req) {
            chunks.push(c);
            if (Buffer.concat(chunks).length > 256 * 1024) break; // sanity bound
          }
          let parsed = {};
          try {
            parsed = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
          } catch {
            /* treated as empty */
          }
          try {
            const out = await putLabels(config, parsed);
            res.writeHead(200, { ...headers, 'content-type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify(out));
          } catch (e) {
            res.writeHead(500, { ...headers, 'content-type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ error: String(e?.message || e).slice(0, 200) }));
          }
          return;
        }
        res.writeHead(405, headers);
        res.end('method not allowed');
        return;
      }

      // On/off switch. Pauses CLAIMING only: polling, notifications, the
      // dashboard and the tunnel keep running, which is what makes it possible
      // to switch back on from a phone.
      if (url.pathname === '/api/pause') {
        if (req.method === 'GET') {
          res.writeHead(200, { ...headers, 'content-type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify(await readPause()));
          return;
        }
        if (req.method === 'POST') {
          const chunks = [];
          for await (const c of req) {
            chunks.push(c);
            if (Buffer.concat(chunks).length > 8192) break;
          }
          let want = null;
          try {
            want = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}').paused;
          } catch {
            /* fall through to the 400 below */
          }
          if (typeof want !== 'boolean') {
            res.writeHead(400, { ...headers, 'content-type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ error: 'body must be {"paused": true|false}' }));
            return;
          }
          const out = await setPause(want);
          log(`dashboard: auto-claim ${want ? 'PAUSED' : 'RESUMED'}`);
          res.writeHead(200, { ...headers, 'content-type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify(out));
          return;
        }
        res.writeHead(405, headers);
        res.end('method not allowed');
        return;
      }

      if (url.pathname === '/healthz') {
        const s = await buildStatus(config);
        res.writeHead(s.alive ? 200 : 503, { ...headers, 'content-type': 'text/plain' });
        res.end(s.alive ? 'ok' : 'stale');
        return;
      }

      if (url.pathname === '/') {
        res.writeHead(200, { ...headers, 'content-type': 'text/html; charset=utf-8' });
        res.end(PAGE);
        return;
      }

      res.writeHead(404, headers);
      res.end('not found');
    } catch (e) {
      res.writeHead(500, { 'content-type': 'text/plain' });
      res.end(String(e).slice(0, 300));
    }
  });

  // A cold PR collect is ~25s, so start one now rather than making the first
  // visitor wait for it.
  warmPrs(config);

  server.on('error', (e) => log('dashboard failed to start', String(e)));
  server.listen(port, host, () => {
    log(`dashboard: http://${loopback ? 'localhost' : host}:${port}${token ? ' (token required)' : ''}`);
  });
  server.unref?.();
  return server;
}
