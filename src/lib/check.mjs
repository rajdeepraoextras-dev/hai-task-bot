import { loadState, saveState } from './state.mjs';
import { sendTelegram, escapeHtml } from './telegram.mjs';
import { log } from './log.mjs';
import {
  openPortal,
  checkAuth,
  getClaimableTasks,
  getClaimedCount,
  tasksPageUrl,
  taskKey,
  taskLabel,
  getSelfProfileId,
  lastTimings,
} from './hai.mjs';
import { maybeAutoClaim, maybeBlindClaim, resetVolleyAdaptation } from './claim.mjs';
import { recordDrop, inferSchedule, nextDropAt } from './schedule.mjs';
import { recordSighting, recordDropSize } from './census.mjs';

const SESSION_ALERT_COOLDOWN_MS = 60 * 60 * 1000; // 1 hour
const RENOTIFY_COOLDOWN_MS = 10 * 60 * 1000; // don't repeat the same "available" ping within 10 min
const HELD_NAG_COOLDOWN_MS = 12 * 60 * 60 * 1000; // mention an already-held task's reappearance at most every 12h
// Refresh the held-task snapshot at least this often even on an idle cycle, so
// the dashboard can always show what you are holding and what needs a fix.
// Refreshed faster than HELD_HOT_REFRESH_MS below, deliberately.
//
// When a batch lands the freshness requirement tightens to the hot threshold,
// so an idle interval LONGER than that guarantees the snapshot is stale exactly
// when it matters - and a blocking getClaimedCount then sits between seeing the
// tasks and claiming them, on the one request whose latency decides the race.
// Keeping it fresh moves that read off the critical path for about five
// requests a minute, well inside the budget.
/**
 * How long an "authenticated" verdict is trusted.
 *
 * checkAuth cost a profile.getSelf on EVERY cycle, so a poll cost two requests
 * rather than one. At a 2s interval that is 60 requests a minute against a poll
 * ceiling of 46: the limiter saturated, and when 33 tasks landed on 2026-09-14
 * the held read and the claim volley queued behind throttled polls for seven
 * seconds - by which time every task was gone.
 *
 * A session does not expire between two polls seconds apart, and a 401 from any
 * real call invalidates this immediately via forceAuthRecheck().
 */
const AUTH_TTL_MS = 60 * 1000;
let authOkUntil = 0;

/** Drop the cached verdict, so the next cycle re-checks. */
export function forceAuthRecheck() {
  authOkUntil = 0;
}

const HELD_REFRESH_MS = 12 * 1000;
// ...but while tasks are on the board the loop runs many times a minute, and the
// request budget is the scarce resource. Re-reading the held list on EVERY hot
// cycle spends a third of the budget on bookkeeping instead of on claims, so
// reuse a recent snapshot; the post-claim reconcile still keeps us honest.
const HELD_HOT_REFRESH_MS = 15 * 1000;
// Just before a predicted drop the held snapshot is refreshed early if it is
// older than this, so it is guaranteed fresh at the instant the batch lands and
// no read sits between seeing the tasks and firing at them.
const PRE_DROP_WINDOW_MS = 9_000;
const PRE_DROP_MIN_LEAD_MS = 1_500;
const PRE_DROP_MAX_AGE_MS = 5_000;
// How old a held snapshot may be and still be reused INSTEAD of a blocking read
// while a board is on screen. Comfortably above HELD_REFRESH_MS (12s), so every
// genuine drop takes the fast path — a board is entered with a snapshot at most
// 12s old and lives about 2.8s. Its job is to bound the pathological cases: a
// snapshot restored from disk after a long restart, and a rework task that
// keeps the board permanently non-empty and so suppresses its own refresh.
const HELD_BOARD_MAX_AGE_MS = 60 * 1000;
const MAX_WINDOWS = 60; // availability windows kept for the dashboard's history

// task.claimTask needs the fellow's profile id; learned once, off the critical path.
let profileWarmed = false;

const notify = (config, text) =>
  sendTelegram(config, text).catch((e) => log('telegram send failed', String(e)));

function formatTaskLines(tasks, newKeys) {
  const lines = [];
  for (const t of tasks.slice(0, 12)) {
    const bits = [];
    if (t?.priorityLevel) bits.push(`priority ${t.priorityLevel}`);
    if (t?.category) bits.push(String(t.category));
    if (t?.subCategory) bits.push(String(t.subCategory));
    const isNew = newKeys.has(taskKey(t));
    lines.push(`${isNew ? '🆕 ' : '• '}${escapeHtml(taskLabel(t))}${bits.length ? ` <i>(${escapeHtml(bits.join(', '))})</i>` : ''}`);
  }
  if (tasks.length > 12) lines.push(`…and ${tasks.length - 12} more`);
  return lines.join('\n');
}

// Verdicts where maybeAutoClaim itself already sent the user a Telegram
// message — checkProject must NOT also send an "available" ping.
function claimAlreadyMessaged(r) {
  return r === 'claimed' || r === 'dry-run' || /^(blocked:|no-claim:|uncertain:)/.test(r || '');
}

async function checkProject(page, config, project, state, allProjectIds, locked, summary, nextDrop = null) {
  const res = await getClaimableTasks(page, project.id);
  const prev = state.projects[project.id] || { keys: [], count: 0 };
  const prevKeys = new Set(prev.keys || []);

  if (res.status !== 200) {
    // A 401/403 means the cached "authenticated" verdict is wrong. Drop it so
    // the next cycle re-checks rather than polling a dead session for a minute.
    if (res.status === 401 || res.status === 403) forceAuthRecheck();
    summary.projects[project.name] = `error ${res.status}`;
    if (res.status === 429) {
      const wait = Math.min(120, Math.max(15, res.retryAfterSeconds || 30));
      summary.rateLimitedForSec = Math.max(summary.rateLimitedForSec || 0, wait);
      log(`project ${project.name}: rate limited (429), backing off ${wait}s`);
    } else {
      log(`project ${project.name}: API status ${res.status}`, res.raw || '');
    }
    return;
  }

  // Best-effort local view of which claimable tasks the fellow already holds.
  // The claimable-list and held-list endpoints don't always key the task id the
  // same way, so this filter is a hint — the authoritative "is this new" answer
  // comes from maybeAutoClaim below (it matches on the claim response's own id).
  let heldIds = null;
  let heldCount = null; // the raw getClaimedCount result — reused by maybeAutoClaim
  const heldAge = Date.now() - (prev.held?.at || 0);
  const toDrop = nextDrop ? nextDrop - Date.now() : null;
  const preDrop =
    toDrop != null && toDrop > PRE_DROP_MIN_LEAD_MS && toDrop < PRE_DROP_WINDOW_MS && heldAge > PRE_DROP_MAX_AGE_MS;
  const heldStale = preDrop || heldAge > (res.tasks.length > 0 ? HELD_HOT_REFRESH_MS : HELD_REFRESH_MS);

  // With a board on screen, NEVER block on the held read.
  //
  // Measured over 274 board sightings: listMs p50 552ms, claimMs p50 505ms,
  // heldMs p50 1949ms. And measured over 73 board episodes, a board survives
  // about 2833ms from our first sighting (p25 2008ms) - barely longer, and
  // that figure is an upper bound, because the listing keeps advertising tasks
  // after they are claimed.
  //
  // So the path costs ~1.5s without the held read and ~3.4s with it, against a
  // window of at most ~2.8s. The held read is the single thing that turns a
  // race we would win into one we arrive late for, and it fired on roughly a
  // quarter of task-bearing polls - which matches the observed pattern of
  // winning some and losing most with no clear reason.
  //
  // The cached snapshot below is already documented as good enough to pick
  // targets and check the cap, and the portal is the real gate on the
  // allowance either way. Refreshing while a board is live buys accuracy we do
  // not need at the exact moment we cannot afford it. The pre-drop warm-up
  // keeps the snapshot fresh for precisely this reason; this makes it
  // unconditional rather than best-effort.
  //
  // But only up to an age ceiling, for two reasons an adversarial review of
  // this change found:
  //
  //  1. A snapshot survives a restart - loadState() reads projects[].held
  //     straight back off disk - so "no snapshot" is NOT the same as "fresh
  //     process". Without a ceiling, the first poll after a restart that lands
  //     on a live board would claim against an arbitrarily old id set.
  //  2. A task bounced into rework is itself what keeps the board non-empty,
  //     which is exactly the condition that suppresses the refresh. reworkIds
  //     would stay empty, 'needs-fix' would never be returned, and the nag
  //     would never fire. Self-sustaining: boards have stayed occupied for 311
  //     consecutive polls.
  //
  // The ceiling costs nothing on a real drop. A board is entered with a
  // snapshot at most HELD_REFRESH_MS (12s) old and lives ~2.8s, so the fast
  // path still applies to every genuine race.
  const boardLive = res.tasks.length > 0;
  const haveSnapshot = Boolean(prev.held);
  const snapshotUsable = haveSnapshot && heldAge < HELD_BOARD_MAX_AGE_MS;
  // Nothing usable to fall back on: claiming blind to what we already hold
  // risks posting for a task that is ours, which is worse than the latency.
  const mustRead = !snapshotUsable;
  if (mustRead || (heldStale && !boardLive)) {
    try {
      heldCount = await getClaimedCount(page, project.id);
      if (heldCount.activeCount != null) heldIds = new Set(heldCount.activeIds || []);
    } catch {
      heldIds = null;
      heldCount = null;
    }
  }
  if (!heldCount && prev.held && res.tasks.length > 0) {
    // Reusing the last snapshot: good enough to pick targets and check the cap,
    // and the reconcile after the claim is what actually confirms the outcome.
    heldCount = {
      status: 200,
      activeCount: prev.held.count,
      activeIds: prev.held.ids || [],
      reworkIds: prev.held.reworkIds || [],
      tasks: prev.held.tasks || [],
      cached: true,
    };
    heldIds = new Set(heldCount.activeIds);
  }
  const heldUnknown = res.tasks.length > 0 && heldIds === null;

  const newTasks = heldIds ? res.tasks.filter((t) => !heldIds.has(taskKey(t))) : res.tasks;
  const keys = newTasks.map(taskKey);
  const newKeys = new Set(keys.filter((k) => !prevKeys.has(k)));

  // Record what was on the board before racing for it. The listing is read on
  // every poll and then discarded, so without this there is no way to tell
  // whether a batch is fresh work or the same tasks coming round again.
  // In-memory only here; the write is debounced and happens off this path.
  if (res.tasks.length > 0) recordSighting(res.tasks, taskKey, Date.now());

  // Run auto-claim first — its verdict drives what (if anything) we notify.
  let claimResult;
  if (res.tasks.length > 0) {
    claimResult = await maybeAutoClaim({
      page,
      config,
      project,
      state,
      allProjectIds,
      locked,
      claimableTaskIds: res.tasks.map(taskKey),
      preHeld: heldCount ? { [project.id]: heldCount } : undefined,
    });
  }

  // "Hot": tasks are on the board and nothing structural is stopping us, so the
  // watch loop should come straight back instead of sleeping a full interval.
  // Blocked verdicts (at the cap, out of daily headroom, not the lock holder)
  // are NOT hot: spinning on those just burns the request budget.
  if (
    res.tasks.length > 0 &&
    claimResult !== undefined &&
    !/^blocked:/.test(claimResult) &&
    claimResult !== 'needs-fix' &&
    claimResult !== 'already-held' &&
    claimResult !== 'all-taken' &&
    claimResult !== 'paused' &&
    claimResult !== 'disabled' &&
    claimResult !== 'not-configured'
  ) {
    summary.hot = true;
  }

  const isAlreadyHeld = claimResult === 'already-held' || claimResult === 'needs-fix';
  // NOTE: 'already-held' / 'needs-fix' describe what the CLAIM ATTEMPT ran into
  // (the server handed back one of your own bounced tasks). They say nothing
  // about whether other, genuinely new tasks are queued — so they must NOT
  // silence the availability ping. Getting that wrong is what kept the bot
  // quiet through 311 straight polls that each saw 50 claimable tasks.
  // Whether anything is genuinely new is decided by the held-id filter below.
  const claimHandled = claimAlreadyMessaged(claimResult);

  // "Genuinely new task available" — the local filter says new AND auto-claim
  // did not identify it as your own held task, and it didn't already message you.
  const recentlyNotified = Date.now() - (prev.lastNotifyAt || 0) < RENOTIFY_COOLDOWN_MS;
  const openedUp = prev.count === 0 && newTasks.length > 0;
  const grew = newTasks.length > (prev.count || 0);
  const shouldNotify =
    !heldUnknown &&
    !claimHandled &&
    newTasks.length > 0 &&
    (openedUp || grew || (newKeys.size > 0 && !recentlyNotified));

  // Your own bounced-back task genuinely needs a fix — one gentle, rate-limited
  // note. A plain re-handed task (just claimed, normal in-progress) stays silent.
  const nagDue =
    claimResult === 'needs-fix' && Date.now() - (prev.lastHeldNagAt || 0) > HELD_NAG_COOLDOWN_MS;

  if (heldUnknown) {
    log(`project ${project.name}: held-task list unreadable this cycle — deferring to auto-claim verdict`);
  }

  // Where the milliseconds went on this cycle. Only attached when the board
  // was non-empty: on an idle poll it is noise on every single line.
  const tm = lastTimings();
  const timingBits =
    res.tasks.length > 0
      ? {
          listMs: tm.list ? tm.list.netMs : null,
          listWaitMs: tm.list && tm.list.waitMs > 5 ? tm.list.waitMs : undefined,
          heldMs: tm.held && Date.now() - tm.held.at < 5000 ? tm.held.netMs : undefined,
          claimMs: tm.claim && Date.now() - tm.claim.at < 5000 ? tm.claim.netMs : undefined,
        }
      : {};

  summary.projects[project.name] = {
    tasks: res.tasks.length,
    ...timingBits,
    newTasks: newTasks.length,
    hasClaimable: res.hasClaimable,
    new: newKeys.size,
    notified: shouldNotify,
    ...(claimResult !== undefined ? { autoClaim: claimResult } : {}),
    ...(isAlreadyHeld ? { alreadyHeld: true } : {}),
    ...(heldUnknown ? { heldUnknown: true } : {}),
  };

  if (shouldNotify) {
    const header = `🟢 <b>${escapeHtml(project.name)}</b> — ${newTasks.length} claimable task${newTasks.length === 1 ? '' : 's'} available`;
    await notify(config, `${header}\n\n${formatTaskLines(newTasks, newKeys)}\n\n${tasksPageUrl(project.id)}`);
    log(`notified: ${project.name} ${newTasks.length} new task(s)`);
  }

  if (nagDue) {
    await notify(
      config,
      `🔁 <b>${escapeHtml(project.name)}</b>: your existing task is flagged for attention again (likely a build to fix). Nothing new to claim.\n${tasksPageUrl(project.id)}`,
    );
    log(`notified: ${project.name} already-held task needs attention`);
  }

  // --- availability history -------------------------------------------------
  // An "availability window" is a continuous stretch where the portal listed at
  // least one claimable task. Closed windows are what the dashboard graphs, and
  // lastAvailableAt answers "when was there last anything to claim?".
  const nowMs = Date.now();
  const avail = { ...(prev.availability || { lastAvailableAt: 0, windowStart: 0, peak: 0, windows: [] }) };
  avail.windows = Array.isArray(avail.windows) ? avail.windows : [];
  if (res.tasks.length > 0) {
    if (!avail.windowStart) {
      avail.windowStart = nowMs;
      avail.peak = 0;
      // A batch arriving is what the drop schedule is inferred from. Detection
      // time is biased late by up to one poll gap, so the arrival is estimated
      // as the midpoint between the last empty poll and this one: unbiased, and
      // its error shrinks automatically as polling gets faster.
      const lastEmptyAt = Number(avail.lastEmptyAt) || 0;
      const at = lastEmptyAt && nowMs - lastEmptyAt < 60_000 ? (lastEmptyAt + nowMs) / 2 : nowMs;
      state.dropLog = recordDrop(state.dropLog, at);
      // Size too, kept separately: dropLog is the scheduler's input and must
      // stay bare numbers, and the log files that carry sizes rotate in ~35h.
      recordDropSize(at, res.tasks.length);
    }
    avail.peak = Math.max(avail.peak || 0, res.tasks.length);
    avail.lastAvailableAt = nowMs;
  } else {
    avail.lastEmptyAt = nowMs;
    if (avail.windowStart) {
      avail.windows = [
        ...avail.windows,
        { start: avail.windowStart, end: avail.lastAvailableAt || nowMs, peak: avail.peak || 0 },
      ].slice(-MAX_WINDOWS);
      avail.windowStart = 0;
      avail.peak = 0;
      // The window closed: whatever the portal's throttle taught the volley
      // sizing during it does not carry over to the next batch.
      resetVolleyAdaptation();
    }
  }

  state.projects[project.id] = {
    // On a heldUnknown cycle the new/held split is unreliable — keep the last
    // good classification rather than persisting an unfiltered snapshot.
    keys: heldUnknown ? prev.keys || [] : keys,
    count: heldUnknown ? prev.count || 0 : newTasks.length,
    tasksListed: res.tasks.length,
    hasClaimable: res.hasClaimable,
    checkedAt: new Date().toISOString(),
    lastNotifyAt: shouldNotify ? Date.now() : prev.lastNotifyAt || 0,
    lastHeldNagAt: nagDue ? Date.now() : prev.lastHeldNagAt || 0,
    availability: avail,
    held:
      heldCount && heldCount.activeCount != null
        ? {
            count: heldCount.activeCount,
            ids: heldCount.activeIds || [],
            reworkIds: heldCount.reworkIds || [],
            at: heldCount.cached ? prev.held.at : nowMs,
            // The portal never tells us when WE claimed a task, so time it from
            // the first poll that saw it held. Carried across polls; a task that
            // predates this tracking falls back to its updatedAt.
            tasks: (heldCount.tasks || []).map((t) => {
              const was = (prev.held?.tasks || []).find((x) => x.id === t.id);
              if (was) return { ...t, firstSeenAt: was.firstSeenAt, seenExact: was.seenExact };
              // No timing row yet. It is only genuinely "just arrived" if the
              // previous snapshot existed AND did not already list this id —
              // otherwise it predates per-task tracking (or the bot restarted)
              // and updatedAt is the best estimate we have.
              const watchedItArrive = Boolean(prev.held) && !(prev.held.ids || []).includes(t.id);
              return {
                ...t,
                firstSeenAt: watchedItArrive ? nowMs : Date.parse(t.updatedAt || '') || nowMs,
                seenExact: watchedItArrive,
              };
            }),
          }
        : prev.held || null,
    lastClaimVerdict: claimResult !== undefined ? { verdict: claimResult, at: nowMs } : prev.lastClaimVerdict || null,
  };
}

/**
 * One polling pass over all configured projects, run against an already-open
 * `page`. The page is NOT navigated on every call — only on the very first
 * call (page still blank) or when the auth check actually fails — so a tight
 * poll interval isn't dominated by full page-load overhead. Every other check
 * is just two small same-origin API fetches per project via page.evaluate.
 *
 * The caller owns the page's lifecycle (create it once, reuse it across
 * cycles, close it on shutdown). `locked` is whether this process holds the
 * claim lock (only the holder may auto-claim). Returns a short status object
 * for logging.
 */
export async function runCheck(page, config, locked = false) {
  const state = await loadState();
  const summary = { authenticated: true, projects: {} };
  const allProjectIds = config.projects.map((p) => p.id);

  if (state.loadFailed) {
    log('state.json unreadable (and no usable backup) — this cycle will not claim');
    summary.stateLoadFailed = true;
  }

  try {
    let auth = Date.now() < authOkUntil ? 'ok' : await checkAuth(page);
    if (auth !== 'ok') {
      // Covers both a genuine session expiry and the very first call on a
      // fresh page that has never been navigated anywhere yet. This second
      // look is the one allowed to convict on the URL alone: openPortal just
      // asked for an authenticated page, so landing on the login gateway here
      // means signed out rather than merely mid-navigation.
      await openPortal(page);
      auth = await checkAuth(page, { afterNavigation: true });
    }

    if (auth !== 'ok') {
      summary.authenticated = auth;
      if (auth === 'expired') {
        const now = Date.now();
        if (now - (state.lastSessionAlertAt || 0) > SESSION_ALERT_COOLDOWN_MS) {
          state.lastSessionAlertAt = now;
          if (!state.loadFailed) await saveState(state);
          await notify(
            config,
            '⚠️ <b>HAI task bot</b>: the portal session has expired.\nRun <code>npm run login</code> on the PC to sign back in.',
          );
        }
      } else {
        log('auth check inconclusive, will retry next cycle');
      }
      return summary;
    }

    // Cache the verdict BEFORE the project loop, not after: a 401 inside the
    // loop calls forceAuthRecheck(), and setting the cache afterwards would
    // overwrite that invalidation and keep trusting a dead session.
    authOkUntil = Date.now() + AUTH_TTL_MS;

    // Learn the fellow's profile id now, in the background, rather than on the
    // first claim of the first drop. Memoised inside hai.mjs once it succeeds.
    if (!profileWarmed) {
      profileWarmed = true;
      getSelfProfileId(page).catch(() => {
        profileWarmed = false;
      });
    }

    // The drop grid inferred from every batch seen so far. The watch loop aims
    // its polling at it, and checkProject uses it to pre-warm the held snapshot.
    const schedule = inferSchedule(state.dropLog || []);
    summary.schedule = schedule;
    const nextDrop = nextDropAt(schedule, Date.now());

    for (const project of config.projects) {
      try {
        await checkProject(page, config, project, state, allProjectIds, locked, summary, nextDrop);
      } catch (e) {
        summary.projects[project.name] = { error: String(e).slice(0, 140) };
        log(`project ${project.name} failed`, String(e?.stack || e));
      }
    }

    state.lastSessionAlertAt = 0; // healthy session resets the cooldown
    return summary;
  } finally {
    // Always flush partial progress (unless the ledger was unreadable).
    if (!state.loadFailed) await saveState(state).catch((e) => log('saveState failed', String(e)));
  }
}

/**
 * Fire a blind claim for the drop that is landing right now.
 *
 * Uses the held snapshot the pre-drop warm already fetched, so the whole thing
 * costs ONE request - the claim - instead of the two a targeted claim needs.
 * Returns 'miss' when nothing was attempted, so the caller falls through to a
 * normal poll and the cycle still costs one request either way.
 */
export async function strikeClaim(page, config, locked = false) {
  if (!config.autoClaim?.blindClaim) return 'miss';
  const state = await loadState();
  if (state.loadFailed) return 'miss';
  let verdict = 'miss';
  try {
    for (const project of config.projects) {
      if (!config.autoClaim.projects.includes(project.id)) continue;
      const warm = state.projects[project.id]?.held;
      // Deliberately strict: a stale snapshot cannot rule out the rework trap,
      // and firing without ruling it out is the 2026-09-10 incident.
      const fresh = warm && Date.now() - (warm.at || 0) < HELD_HOT_REFRESH_MS;
      const preHeld = fresh
        ? {
            [project.id]: {
              status: 200,
              activeCount: warm.count,
              activeIds: warm.ids || [],
              reworkIds: warm.reworkIds || [],
              tasks: warm.tasks || [],
              cached: true,
            },
          }
        : undefined;
      const v = await maybeBlindClaim({ page, config, project, state, locked, preHeld });
      if (v !== 'miss') verdict = v;
      if (v === 'claimed') break;
    }
    return verdict;
  } finally {
    if (!state.loadFailed) await saveState(state).catch((e) => log('saveState failed', String(e)));
  }
}

export async function maybeHeartbeat(config) {
  if (!config.heartbeatHours) return;
  const state = await loadState();
  if (state.loadFailed) return;
  const now = Date.now();
  if (now - (state.lastHeartbeatAt || 0) < config.heartbeatHours * 3600 * 1000) return;
  state.lastHeartbeatAt = now;
  await saveState(state);
  const names = config.projects.map((p) => p.name).join(', ');
  await notify(config, `💤 HAI task bot still watching: ${escapeHtml(names)}`);
}
