// Is the project actually accepting claims?
//
// On 2026-09-25 Project Dynamo was paused. The portal kept listing tasks - four
// were visible on the board - but every claim came back:
//
//   HTTP 403  {"message":"PROJECT_PAUSED","code":-32003,"data":{"code":"FORBIDDEN"}}
//
// The bot had no concept of a paused project. It saw a non-empty board, fired a
// volley of four, got four 403s, classified them as "server error(s)", and came
// straight back because the board was still hot. It would have done that
// indefinitely, spending the request budget on claims that cannot succeed and
// filling the log with errors that look like a fault on our side.
//
// PAUSED is not the same as over. The project may resume, so this never gives
// up permanently: it stops claiming, slows the poll loop right down, and probes
// occasionally so the moment claiming works again the bot notices by itself.
import { log } from './log.mjs';

// How often to spend ONE claim attempt checking whether the pause has lifted.
// Long enough that a paused project costs almost nothing, short enough that a
// resumed one is picked up well inside a drop window.
export const PROBE_EVERY_MS = 10 * 60 * 1000;

// While paused there is nothing to race for, so the fast cadence is waste. This
// is the floor the poll loop should use instead.
export const PAUSED_POLL_MS = 60 * 1000;

/** The portal's own words. Matched exactly - never inferred from a bare 403. */
export function isPausedResponse(res) {
  if (!res) return false;
  const status = Number(res.status);
  if (status !== 403) return false;
  const hay = `${res.error || ''} ${res.raw || ''}`;
  return /PROJECT_PAUSED/.test(hay);
}

/**
 * Fold a claim outcome into the stored status.
 *
 * `state.projectStatus[projectId]` is { paused, since, lastProbeAt, seen }.
 * Persisted with the rest of state, so a restart does not forget and start
 * hammering a paused project again.
 */
export function notePaused(state, projectId, nowMs = Date.now()) {
  state.projectStatus = state.projectStatus || {};
  const prev = state.projectStatus[projectId];
  if (!prev || !prev.paused) {
    log(`project ${projectId.slice(0, 8)}: the portal says PROJECT_PAUSED — claiming stopped, polling slowed`);
    state.projectStatus[projectId] = { paused: true, since: nowMs, lastProbeAt: nowMs, seen: 1 };
  } else {
    prev.lastProbeAt = nowMs;
    prev.seen = (prev.seen || 0) + 1;
  }
  return state.projectStatus[projectId];
}

/**
 * The ONLY claim outcomes that prove the portal answered a claim call.
 *
 * This is an allowlist because the first version was a denylist of one value -
 * "anything that is not project-paused means it resumed". maybeAutoClaim has
 * seventeen return values and most of them never reach the network:
 * claimed-count-unavailable, all-taken, throttled, cooldown, rework-would-trap,
 * blocked:*, dry-run. On 2026-09-26 at 06:14 a held-count read failed, the
 * claim was never attempted, and "we never asked" was read as "it resumed" -
 * loud Pushover alert, pause cleared, and five seconds later six more
 * PROJECT_PAUSED refusals.
 *
 *   claimed    the server accepted a claim
 *   refused    the portal applied its own rules to a real claim post
 *   lost-race  another fellow got the task first - which only happens when
 *              claims are being served
 *
 * Deliberately NOT here: 'throttled'. A 429 may be answered before the pause
 * check runs, so it is not proof. Missing a resume costs one probe interval;
 * a false resume costs a 6am alert and a volley into a guaranteed 403.
 */
export const PROVES_ACTIVE = new Set(['claimed', 'refused', 'lost-race']);

/** Anything that proves the project is taking claims again. */
export function noteActive(state, projectId, nowMs = Date.now()) {
  state.projectStatus = state.projectStatus || {};
  const prev = state.projectStatus[projectId];
  if (prev && prev.paused) {
    const forMin = Math.round((nowMs - (prev.since || nowMs)) / 60000);
    log(`project ${projectId.slice(0, 8)}: claiming works again after ${forMin} min paused — back to normal`);
  }
  state.projectStatus[projectId] = { paused: false, since: nowMs, lastProbeAt: nowMs, seen: 0 };
  return state.projectStatus[projectId];
}

/** Null when never seen. Shaped for the dashboard. */
export function statusOf(state, projectId, nowMs = Date.now()) {
  const s = state?.projectStatus?.[projectId];
  if (!s) return { paused: false, known: false };
  return {
    known: true,
    paused: !!s.paused,
    since: s.since || null,
    pausedForSec: s.paused && s.since ? Math.round((nowMs - s.since) / 1000) : 0,
    refusals: s.seen || 0,
    nextProbeInSec: s.paused ? Math.max(0, Math.round((PROBE_EVERY_MS - (nowMs - (s.lastProbeAt || 0))) / 1000)) : 0,
  };
}

/**
 * Should the claim path run at all?
 *
 * Not paused -> yes. Paused -> only once every PROBE_EVERY_MS, so the bot finds
 * out on its own when the project comes back without spending the budget
 * meanwhile.
 */
export function claimAllowed(state, projectId, nowMs = Date.now()) {
  const s = state?.projectStatus?.[projectId];
  if (!s || !s.paused) return { allowed: true, probe: false };
  const due = nowMs - (s.lastProbeAt || 0) >= PROBE_EVERY_MS;
  return { allowed: due, probe: due };
}
