import { loadState, saveState } from './state.mjs';
import { sendTelegram, escapeHtml } from './telegram.mjs';
import { log } from './log.mjs';
import { recordDrop, inferSchedule } from './schedule.mjs';
import {
  openPortal,
  checkAuth,
  getClaimableTasks,
  getClaimedCount,
  tasksPageUrl,
  taskKey,
  taskLabel,
} from './hai.mjs';
import { maybeAutoClaim } from './claim.mjs';

const SESSION_ALERT_COOLDOWN_MS = 60 * 60 * 1000; // 1 hour
const RENOTIFY_COOLDOWN_MS = 10 * 60 * 1000; // don't repeat the same "available" ping within 10 min
const HELD_NAG_COOLDOWN_MS = 12 * 60 * 60 * 1000; // mention an already-held task's reappearance at most every 12h
// Refresh the held-task snapshot at least this often even on an idle cycle, so
// the dashboard can always show what you are holding and what needs a fix.
const HELD_REFRESH_MS = 60 * 1000;
// ...but while tasks are on the board the loop runs many times a minute, and the
// request budget is the scarce resource. Re-reading the held list on EVERY hot
// cycle spends a third of the budget on bookkeeping instead of on claims, so
// reuse a recent snapshot; the post-claim reconcile still keeps us honest.
const HELD_HOT_REFRESH_MS = 15 * 1000;
/**
 * How stale the held-task snapshot may get while a drop is predicted imminent.
 *
 * When a batch lands, the snapshot threshold tightens to HELD_HOT_REFRESH_MS,
 * and a stale snapshot means a blocking getClaimedCount round trip sitting
 * directly between seeing the tasks and claiming them. At 17:00 on 2026-09-13
 * that put 2.3s between the last empty poll and the claim reaching the server,
 * which lost the race even though detection was under a second.
 *
 * Refreshing it against an empty board during the armed window moves that
 * round trip off the critical path entirely: by the time the batch arrives the
 * snapshot is already fresh enough that no fetch is needed.
 */
const HELD_ARMED_REFRESH_MS = 10 * 1000;
const MAX_WINDOWS = 60; // availability windows kept for the dashboard's history
// checkAuth costs a profile.getSelf request, and it ran on EVERY cycle, which
// doubled the cost of an idle poll and capped how fast we could poll. A session
// does not expire between one poll and the next, so cache the verdict and let a
// 401 from a real call invalidate it (see forceAuthRecheck below).
const AUTH_TTL_MS = 60 * 1000;
let authOkUntil = 0;

/** Drop the cached auth verdict — called when a live request comes back 401. */
export function forceAuthRecheck() {
  authOkUntil = 0;
}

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

async function checkProject(page, config, project, state, allProjectIds, locked, summary, armed = false) {
  const res = await getClaimableTasks(page, project.id);
  const prev = state.projects[project.id] || { keys: [], count: 0 };
  const prevKeys = new Set(prev.keys || []);

  if (res.status !== 200) {
    summary.projects[project.name] = `error ${res.status}`;
    if (res.status === 429) {
      const wait = Math.min(120, Math.max(15, res.retryAfterSeconds || 30));
      summary.rateLimitedForSec = Math.max(summary.rateLimitedForSec || 0, wait);
      log(`project ${project.name}: rate limited (429), backing off ${wait}s`);
    } else {
      if (res.status === 401 || res.status === 403) {
        forceAuthRecheck(); // the cached "authenticated" verdict is stale
      }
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
  const heldTtl =
    res.tasks.length > 0 ? HELD_HOT_REFRESH_MS : armed ? HELD_ARMED_REFRESH_MS : HELD_REFRESH_MS;
  const heldStale = heldAge > heldTtl;
  if (heldStale) {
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
    claimResult !== 'disabled' &&
    claimResult !== 'not-configured' &&
    claimResult !== 'paused'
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

  summary.projects[project.name] = {
    tasks: res.tasks.length,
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
  // Remember the most recent empty observation before branching: it is the
  // lower bound on when the next batch can have landed.
  const lastEmptyAt = avail.lastEmptyAt || 0;
  if (res.tasks.length === 0) avail.lastEmptyAt = nowMs;

  if (res.tasks.length > 0) {
    if (!avail.windowStart) {
      avail.windowStart = nowMs;
      avail.peak = 0;
      // A window opening is a batch landing, but *when* it landed is not the
      // moment we noticed: the drop happened somewhere between the last poll
      // that saw an empty board and this one. Recording the detection instant
      // biases the phase late by half the poll gap on average — with the 10s
      // polling this history was gathered under, that put the estimate 5.4s
      // late and opened the strike window after the drop had already gone.
      // The midpoint of the bracketing polls is unbiased, and its error
      // shrinks automatically as polling gets faster.
      const at = lastEmptyAt ? (lastEmptyAt + nowMs) / 2 : nowMs;
      state.dropLog = recordDrop(state.dropLog, at);
    }
    avail.peak = Math.max(avail.peak || 0, res.tasks.length);
    avail.lastAvailableAt = nowMs;
  } else if (avail.windowStart) {
    avail.windows = [
      ...avail.windows,
      { start: avail.windowStart, end: avail.lastAvailableAt || nowMs, peak: avail.peak || 0 },
    ].slice(-MAX_WINDOWS);
    avail.windowStart = 0;
    avail.peak = 0;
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
export async function runCheck(page, config, locked = false, { armed = false } = {}) {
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
      // fresh page that has never been navigated anywhere yet.
      await openPortal(page);
      auth = await checkAuth(page);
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

    for (const project of config.projects) {
      try {
        await checkProject(page, config, project, state, allProjectIds, locked, summary, armed);
      } catch (e) {
        summary.projects[project.name] = { error: String(e).slice(0, 140) };
        log(`project ${project.name} failed`, String(e?.stack || e));
      }
    }

    state.lastSessionAlertAt = 0; // healthy session resets the cooldown
    // Hand the inferred drop schedule back so the watch loop can aim its
    // request budget at the next one instead of spreading it uniformly.
    summary.schedule = inferSchedule(state.dropLog || []);
    return summary;
  } finally {
    // Always flush partial progress (unless the ledger was unreadable).
    if (!state.loadFailed) await saveState(state).catch((e) => log('saveState failed', String(e)));
  }
}

/**
 * Speculative claim, fired inside the strike window without reading the board.
 *
 * The claimable listing is served from a server-side cache that lags reality by
 * several seconds: on 2026-09-13 at 17:10 it returned the same five tasks for
 * six seconds straight while every claim against them came back "already
 * claimed by someone else". Tasks were gone before they were ever listed, so no
 * amount of polling speed can win by reading first.
 *
 * task.claimNextTask is a mutation, so it answers from live state rather than
 * that cache, and it collapses detect-then-claim into one round trip. Firing it
 * blind costs exactly one request, the same as the poll it replaces, so the
 * request budget is unchanged — it is spent on a better endpoint.
 *
 * Untargeted claiming is what the rework trap in maybeAutoClaim guards, and the
 * guard runs on this path too.
 */
export async function strikeClaim(page, config, locked = false) {
  // Off unless explicitly enabled: targeted claiming is what the bot's best day
  // ran on, and this path has never won a race.
  if (!config.autoClaim?.blindClaim) return 'disabled';
  const state = await loadState();
  if (state.loadFailed) return 'state-unreadable';
  try {
    for (const project of config.projects) {
      if (!config.autoClaim.projects.includes(project.id)) continue;

      // Reuse the snapshot the armed window already warmed, so this costs one
      // request (the claim) rather than two.
      const warm = state.projects[project.id]?.held;
      const preHeld =
        warm && Date.now() - (warm.at || 0) < HELD_HOT_REFRESH_MS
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

      const verdict = await maybeAutoClaim({
        page,
        config,
        project,
        state,
        allProjectIds: config.projects.map((p) => p.id),
        locked,
        // Deliberately empty: no list was read, so there is no id to target and
        // maybeAutoClaim falls through to claimNextTask.
        claimableTaskIds: [],
        preHeld,
      });
      if (verdict === 'claimed') {
        log(`strike: claimed on ${project.name} via claimNextTask`);
        forceHeldRefresh(state, project.id);
        return verdict;
      }
      // Only a STANDING condition should end the window. Everything else -
      // an empty queue, claim spacing, a transient 5xx - is exactly what a
      // speculative claim expects to see while waiting for the batch, and
      // must leave the remaining strikes available.
      if (isStandingRefusal(verdict)) return verdict;
    }
    return 'miss';
  } finally {
    if (!state.loadFailed) await saveState(state).catch((e) => log('strike saveState failed', String(e)));
  }
}

/**
 * Conditions that cannot change within a drop window, so further strikes are
 * pointless. Deliberately tiny.
 *
 * Everything else retries, because the guards that produce the other verdicts -
 * the 24h cap, the concurrent cap, the rework trap - are local checks that
 * spend no request at all, so re-running them costs nothing and the moment one
 * clears the next strike fires. Treating them as permanent is what broke the
 * 12:30 window: the strike ran three seconds before the 24h cap expired, read
 * "blocked: 24h cap, next slot in 0.0h" as final, and switched striking off -
 * so when the slot freed and two tasks landed a second later, only the slow
 * list path was left, and it lost both.
 *
 * The remaining entries are states a human has to change (pause, config) or a
 * broken ledger, none of which resolve on their own mid-window.
 */
export function isStandingRefusal(verdict) {
  return /^(paused|disabled|not-configured|dry-run|state-unreadable)/.test(String(verdict || ''));
}

/** Invalidate the warm snapshot so the next poll re-reads what we now hold. */
function forceHeldRefresh(state, projectId) {
  const p = state.projects[projectId];
  if (p?.held) p.held.at = 0;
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
