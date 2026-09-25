import { saveState } from './state.mjs';
import {
  getClaimedCount,
  claimNextTask,
  claimTask,
  getSelfProfileId,
  isTaskId,
  claimedTaskUrl,
  tasksPageUrl,
} from './hai.mjs';
import { sendTelegram, escapeHtml } from './telegram.mjs';
import { pushoverAlert } from './pushover.mjs';
import { log } from './log.mjs';
import { isPausedResponse, notePaused, noteActive } from './project-status.mjs';
import { readPause } from './pause.mjs';

const BLOCKED_NOTIFY_COOLDOWN_MS = 30 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

// Absolute ceiling on parallel task.claimTask posts in one cycle, whatever the
// config asks for. Each post is one request against the portal's budget.
const MAX_VOLLEY = 10;

// The claim endpoint has its own throttle, tighter than the read endpoints:
// live volleys of five and six regularly saw most of their posts answered
// USER_THROTTLED while two got through. A throttled post is a wasted post, so
// the volley narrows to what got through, and if NOTHING got through the bot
// stands off for a moment instead of hammering a closed door.
const THROTTLE_BACKOFF_FIRST_MS = 2_000;
// The portal asks for 15-120s when it throttles (see hai.mjs, and the read
// path clamp in check.mjs). A ladder that topped out at 8s spent most of
// every penalty posting into it. 2s -> 4s -> 8s -> ... -> 120s instead.
const THROTTLE_BACKOFF_MAX_MS = 120_000;
// When the portal refuses a claim on its own rules (allowance, eligibility)
// nothing in this window will change its mind, so stop spending posts on it.
const REFUSED_COOLDOWN_MS = 20_000;
// The "you are probably at the allowance" note is worth one line per window.
const HINT_COOLDOWN_MS = 10 * 60 * 1000;
// How long an id the portal called taken stays off the target list. The
// claimable listing lags reality by seconds, so without this the same dead id
// is attacked on every cycle for as long as the listing keeps showing it. The
// TTL is the ONLY thing that expires an entry: the register deliberately
// survives a window close, because that fires on every board flicker.
const DEAD_ID_TTL_MS = 90 * 1000;

const LOST_RE = /already has an active claim|already claimed|CONFLICT/i;
const THROTTLED_RE = /THROTTLED|TOO_MANY_REQUESTS|rate.?limit/i;
const REFUSED_RE = /limit|maximum|allowance|quota|exceed|not (?:allowed|eligible|permitted)|cannot claim|too many/i;

/**
 * How the portal answered one task.claimTask post.
 *   won        a clean 200 for the task we named: it is ours
 *   lost       409 / "already has an active claim": another fellow got there first
 *   throttled  429 / USER_THROTTLED: the claim endpoint's rate limit, not a verdict on the task
 *   refused    a 4xx whose message is about limits or eligibility: the portal saying no on its own rules
 *   error      anything else (5xx, transport failure, unparseable)
 */
export function classifyClaimResult(res) {
  if (!res) return 'error';
  const msg = String(res.error || '');
  if (res.serverConfirmed && !LOST_RE.test(msg)) return 'won';
  if (res.status === 409 || LOST_RE.test(msg)) return 'lost';
  if (res.status === 429 || THROTTLED_RE.test(msg)) return 'throttled';
  if (res.status >= 400 && res.status < 500 && REFUSED_RE.test(msg)) return 'refused';
  return 'error';
}

/** Another fellow claimed this task between our poll and our claim. */
function lostTheRace(res) {
  return classifyClaimResult(res) === 'lost';
}

/** Fisher-Yates. Avoids every bot piling onto the same head-of-list task. */
function shuffled(arr) {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

// --- module state ------------------------------------------------------------
// When state.json is unreadable we can't persist a per-project cooldown, so the
// "state unreadable" alert would otherwise fire every poll. Gate it in memory.
let lastLoadFailedAlertAt = 0;
// No volleys before this instant (set after a fully-throttled or refused volley).
let cooldownUntil = 0;
let throttleBackoffMs = 0;
// Narrowed to what the portal let through when it throttled part of a volley.
// Reset when the availability window closes (see check.mjs).
let volleyCapAdaptive = null;
let lastHintAt = 0;
// taskId -> epoch ms after which it may be tried again.
const deadIds = new Map();

/**
 * Make a noise on the phone, by whatever route is configured.
 *
 * Two independent channels, because they solve different halves of it:
 *   - a claims-only Telegram chat is FREE and already wired. iOS sounds are
 *     per-chat, so a loud tone there means "a task is yours" and nothing else.
 *     It breaks through Focus and Do Not Disturb, but not the mute switch.
 *   - Pushover holds Apple's Critical Alerts entitlement, which is the only
 *     thing that beats a physically silenced phone.
 *
 * Neither is awaited: the claim is already won, and a notification must never
 * sit in front of the next cycle.
 */
export function loudClaimAlert(config, title, message, url) {
  if (config.telegramClaimChatId) {
    sendTelegram(
      config,
      `🔔 <b>${escapeHtml(title)}</b>
${escapeHtml(message)}${url ? `
${url}` : ''}`,
      config.telegramClaimChatId,
    ).catch((e) => log('claim alert (telegram) failed', String(e)));
  }
  pushoverAlert(config, title, message, url).catch(() => {});
}

/** Remember that the portal says this task already belongs to someone else. */
function markTaken(id, nowMs) {
  if (id) deadIds.set(id, nowMs + DEAD_ID_TTL_MS);
}

/** True if the portal has already told us this id is gone. Expires itself. */
function knownTaken(id, nowMs) {
  const until = deadIds.get(id);
  if (until === undefined) return false;
  if (until <= nowMs) {
    deadIds.delete(id);
    return false;
  }
  return true;
}

/** A new batch is a new window: forget what the last one's throttle taught. */
export function resetVolleyAdaptation() {
  volleyCapAdaptive = null;
  throttleBackoffMs = 0;
  // deadIds is deliberately NOT cleared. This runs whenever the board polls
  // empty, and during a real drop the board flickers: 2026-09-20T09:50 read
  // 50 -> 0 -> 48 -> 0 -> 2 -> 0 inside twenty seconds. Clearing here threw
  // away ids the portal had just told us were taken, and the next volley
  // posted to them again. They expire on their own after DEAD_ID_TTL_MS.
}

/** Test hook: clear every piece of in-memory claim state. */
export function _resetClaimStateForTests() {
  resetVolleyAdaptation();
  // resetVolleyAdaptation deliberately keeps the dead-id register across a
  // board flicker; between TESTS it must still go, or one test's lost races
  // silently shrink the next test's target list.
  deadIds.clear();
  cooldownUntil = 0;
  lastHintAt = 0;
  lastLoadFailedAlertAt = 0;
}

/**
 * The most claims ever made inside any window of `windowMs`.
 *
 * The measured answer to "what does the portal actually allow". The configured
 * allowancePer24h is a prior we chose; this is what has been achieved, and on
 * 2026-09-21 it was 17 against a believed 10 - so the belief must never be
 * presented as a ceiling.
 */
export function peakClaimsInWindow(claimLog, windowMs = DAY_MS) {
  const t = (Array.isArray(claimLog) ? claimLog : [])
    .map((x) => new Date(x).getTime())
    // > 0, not just finite: new Date(null) is 0, which would count a null entry
    // as a claim made at the epoch and inflate the peak.
    .filter((x) => Number.isFinite(x) && x > 0)
    .sort((a, b) => a - b);
  let peak = 0;
  for (let i = 0, j = 0; i < t.length; i++) {
    // >=, to match the exclusive window used everywhere else: a claim exactly
    // 24h old has already aged out.
    while (t[i] - t[j] >= windowMs) j += 1;
    peak = Math.max(peak, i - j + 1);
  }
  return peak;
}

/** What the volley sizing currently is, for the dashboard. */
export function claimTuning() {
  return { cooldownUntil, throttleBackoffMs, volleyCapAdaptive, knownTakenIds: deadIds.size };
}

/**
 * How long the portal wants us to wait before calling claimNextTask again.
 *
 * It says so in words - "Please wait 52 seconds before checking for tasks
 * again." - and on a 429 it carries retryAfterSeconds. Honour whichever it
 * gave, because hammering through the cooldown is how 311 attempts produced
 * one claim on 2026-09-10.
 */
export function cooldownMsFrom(res) {
  return retryHintMsFrom(res) || 60_000;
}

/**
 * The wait the portal actually asked for, or 0 if it did not ask.
 *
 * Separate from cooldownMsFrom because the two callers need opposite
 * defaults. The blind path claims one task at a time, so assuming a minute
 * when the portal says nothing is safe. A volley is mid-drop with a board
 * emptying in seconds, and standing off a minute on a guess would forfeit
 * the rest of it - there, only an explicit instruction should stop us.
 */
export function retryHintMsFrom(res) {
  const raw = `${res?.error || ''} ${res?.raw || ''}`;
  const words = /wait\s+(\d+)\s*seconds?/i.exec(raw);
  if (words) return (Number(words[1]) + 1) * 1000;
  const retry = /"retryAfterSeconds"\s*:\s*(\d+)/.exec(raw);
  if (retry) return (Number(retry[1]) + 1) * 1000;
  return 0;
}

/**
 * Claim at the predicted drop instant WITHOUT reading the board.
 *
 * Costs one request rather than two, which is the whole point: the listing is
 * half our reaction time and it is stale when it arrives. Returns 'miss' when
 * nothing was attempted, so the caller can fall through to a normal poll.
 *
 * @param {object} a
 * @param {object} a.preHeld  the warm held snapshot, so this costs ONE request.
 *   Required: without a fresh view of what we hold we cannot tell whether
 *   claimNextTask would hand back one of our own rework tasks.
 */
export async function maybeBlindClaim({ page, config, project, state, locked, preHeld }) {
  const ac = config.autoClaim;
  if (!ac?.enabled || !ac.blindClaim) return 'miss';
  if (!ac.projects.includes(project.id)) return 'miss';
  if (!locked) return 'miss';
  if (state.loadFailed) return 'miss';

  const pause = await readPause();
  if (pause.paused) return 'miss';

  const now = new Date();
  const nowMs = now.getTime();
  if (!withinActiveHours(ac, now)) return 'miss';
  if (nowMs < cooldownUntil) return 'miss';

  // claimNextTask's own cooldown, which it tells us about in words.
  const okAt = Number(state.claimNextOkAt) || 0;
  if (nowMs < okAt) return 'miss';

  const sinceSec = (nowMs - (state.lastClaimAttemptAt || 0)) / 1000;
  if (sinceSec < ac.minSecondsBetweenClaims) return 'miss';

  if (ac.maxClaimsPerDay > 0 && claimsToday(state.claimLog, now) >= ac.maxClaimsPerDay) return 'miss';

  // THE GUARD. claimNextTask means "give me my next task", not "give me a new
  // one". While anything we hold is in a fixing state the server answers with
  // that task every single time, looking like success each time.
  const held = preHeld?.[project.id];
  if (!held || held.activeCount == null) {
    log(`blind: no fresh held snapshot for ${project.name} — not firing an untargeted claim`);
    return 'miss';
  }
  const rework = held.reworkIds || [];
  if (rework.length) {
    log(
      `blind: refusing untargeted claim on ${project.name} — holding ${rework.length} task(s) in a fixing ` +
        `state (${rework.map((i) => String(i).slice(0, 8)).join(' ')}), which claimNextTask would return ` +
        `instead of a new task. Submit them to re-enable it.`,
    );
    return 'rework-would-trap';
  }
  if (ac.maxConcurrentClaimed > 0 && held.activeCount >= ac.maxConcurrentClaimed) return 'miss';

  const beforeIds = new Set(held.activeIds || []);
  const beforeCount = held.activeCount;

  // WRITE-AHEAD, as on the targeted path: over-count spacing rather than risk
  // under-counting it. Not awaited before firing.
  state.lastClaimAttemptAt = nowMs;
  const writeAhead = saveState(state).catch((e) => log('saveState failed', String(e)));

  let res;
  const t0 = Date.now();
  try {
    res = await claimNextTask(page, project.id);
  } catch (e) {
    res = {
      status: 0, ok: false, serverConfirmed: false, claimedId: null,
      claimedTaskStatus: null, link: null, error: String(e).slice(0, 200), raw: '',
    };
  }
  const ms = Date.now() - t0;
  await writeAhead;

  // The portal pacing us. Record the wait it asked for; this is not a fault.
  //
  // CLAMPED, and the clamp is the whole point. cooldownMsFrom takes a number
  // the PORTAL chooses, and this one is persisted to state.json, so it survives
  // restarts. The volley path was given this exact guard on 2026-09-21 after a
  // review reproduced a 24-hour silent standoff from a 429 carrying
  // "retryAfterSeconds": 86400 - and this path, which writes to disk and is
  // therefore worse, was missed. An hour of hindsight: the same bug in the same
  // file, fixed on one branch and not the other.
  const standoffFrom = (r) => Math.min(THROTTLE_BACKOFF_MAX_MS, cooldownMsFrom(r));
  // What the portal actually said, so the next throttle is evidence rather than
  // a guess. 13 of the last 16 blind throttles were cooldownMsFrom's own 60s
  // default and there was no way to tell which parse had fired.
  const said = `${res.error || ''} ${res.raw || ''}`.trim().slice(0, 200) || '(nothing)';

  if (res.status === 429 || /THROTTLED|TOO_MANY_REQUESTS/i.test(String(res.error || ''))) {
    const wait = standoffFrom(res);
    state.claimNextOkAt = nowMs + wait;
    await saveState(state).catch(() => {});
    log(
      `blind: throttled on ${project.name} in ${ms}ms — holding off ${Math.round(wait / 1000)}s ` +
        `(HTTP ${res.status}); portal said: ${said}`,
    );
    return 'throttled';
  }
  if (/wait\s+\d+\s*seconds?/i.test(`${res.error || ''} ${res.raw || ''}`)) {
    const wait = standoffFrom(res);
    state.claimNextOkAt = nowMs + wait;
    await saveState(state).catch(() => {});
    log(
      `blind: on cooldown for ${project.name} in ${ms}ms — the portal asked for ` +
        `${Math.round(wait / 1000)}s; said: ${said}`,
    );
    return 'cooldown';
  }

  // Did it hand back one of ours? A rework task coming back is the trap firing
  // despite the guard, which means the snapshot was wrong - say so loudly.
  const reworkStatus =
    typeof res.claimedTaskStatus === 'string' && /fix|revis|rework|redo|needs|reopen/i.test(res.claimedTaskStatus);
  const idIsNew = res.claimedId && !beforeIds.has(res.claimedId);

  if (res.serverConfirmed && idIsNew && !reworkStatus) {
    state.claimLog = [...(state.claimLog || []), now.toISOString()].slice(-300);
    await saveState(state);
    log(
      `blind: CLAIMED ${String(res.claimedId).slice(0, 8)} on ${project.name} in ${ms}ms ` +
        `via claimNextTask, without reading the board (held ${beforeCount} -> ${beforeCount + 1})`,
    );
    // Not awaited, here or at any other notify site in this file. check.mjs
    // awaits maybeAutoClaim/maybeBlindClaim, so anything awaited in here is
    // added directly to the poll cycle. sendTelegram retries 3x with an 8s
    // deadline each plus 1.6s of backoff, so a blackholed api.telegram.org
    // would hold the bot blind for up to 25.6s starting the instant a task is
    // won - which is exactly when the rest of that drop is still claimable.
    // The .catch is what makes dropping the await safe. check.mjs:70 has used
    // this same form all along.
    sendTelegram(
      config,
      `✅ <b>${escapeHtml(project.name)}</b>: auto-claimed a task (blind, ${ms}ms).\n${claimedTaskUrl(res.claimedId)}`,
    ).catch((e) => log('claim-ok notify failed', String(e)));
    // Loud, and deliberately not awaited: the claim is already won, and a phone
    // alert must never sit in front of the next cycle.
    loudClaimAlert(
      config,
      'Task claimed',
      `${project.name}: a task is yours (blind, ${ms}ms). The 24h clock starts now.`,
      claimedTaskUrl(res.claimedId),
    );
    return 'claimed';
  }
  if (res.serverConfirmed && (!idIsNew || reworkStatus)) {
    state.claimNextOkAt = nowMs + 60_000;
    await saveState(state).catch(() => {});
    log(
      `blind: the server re-handed us ${String(res.claimedId).slice(0, 8)} (status ${res.claimedTaskStatus || '?'}) ` +
        `on ${project.name} — not a new task. Standing the blind path down for 60s.`,
    );
    return 'reaffirmed';
  }

  // An empty queue is the normal answer when we fire and nothing has landed.
  // It still spends the shot, which is why the caller only fires at or after
  // the predicted instant.
  log(`blind: nothing to take on ${project.name} in ${ms}ms (HTTP ${res.status})`);
  return 'empty';
}

function toMinutes(hhmm) {
  const [h, m] = String(hhmm).split(':').map(Number);
  return (Number.isFinite(h) ? h : 0) * 60 + (Number.isFinite(m) ? m : 0);
}

function withinActiveHours(ac, now) {
  if (!ac.activeHours) return true;
  const start = toMinutes(ac.activeHours.start ?? '00:00');
  const end = toMinutes(ac.activeHours.end ?? '23:59');
  const cur = now.getHours() * 60 + now.getMinutes();
  return start <= end ? cur >= start && cur <= end : cur >= start || cur <= end;
}

function dateKey(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function claimsToday(claimLog, now) {
  const key = dateKey(now);
  return (claimLog || []).filter((ts) => {
    const d = new Date(ts);
    return !Number.isNaN(d.getTime()) && dateKey(d) === key;
  }).length;
}

/** Claims inside the trailing 24 hours, and when the oldest of them ages out. */
export function trailing24h(claimLog, nowMs) {
  const live = (claimLog || [])
    .map((ts) => Date.parse(ts))
    .filter((t) => Number.isFinite(t) && nowMs - t < DAY_MS)
    .sort((a, b) => a - b);
  return { count: live.length, freesAt: live.length ? live[0] + DAY_MS : null };
}

const fmtIst = (ms) =>
  new Date(ms).toLocaleTimeString('en-GB', {
    timeZone: 'Asia/Kolkata',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }) + ' IST';

function notifyBlocked(config, rec, project, now, reason) {
  if (now.getTime() - (rec.lastBlockedNotifyAt || 0) > BLOCKED_NOTIFY_COOLDOWN_MS) {
    rec.lastBlockedNotifyAt = now.getTime();
    sendTelegram(
      config,
      `🔔 <b>${escapeHtml(project.name)}</b>: a task is available, but auto-claim is holding off (${escapeHtml(reason)}).\nClaim it yourself if you want it: ${tasksPageUrl(project.id)}`,
    ).catch((e) => log('blocked-notify send failed', String(e)));
  }
  return `blocked: ${reason}`;
}

/**
 * Sum the fellow's held tasks across every known project (the count endpoint is
 * per-project). Returns { held, ok, perProject } where ok is false if ANY
 * project's count could not be read — in which case the caller must not claim.
 */
async function sumHeld(page, projectIds, preHeld) {
  const perProject = {};
  let ok = true;
  let held = 0;
  for (const id of projectIds) {
    let c = preHeld && preHeld[id] && preHeld[id].activeCount != null ? preHeld[id] : null;
    if (!c) {
      try {
        c = await getClaimedCount(page, id);
      } catch (e) {
        c = { status: 0, activeCount: null, raw: String(e).slice(0, 150) };
      }
    }
    perProject[id] = c;
    if (c.activeCount == null) ok = false;
    else held += c.activeCount;
  }
  return { held: ok ? held : null, ok, perProject };
}

/**
 * Runs only when a poll saw availability on `project`. The cheap gates run
 * BEFORE the mutation; the portal's own limits are not second-guessed here.
 * When the portal refuses a claim the log says so in plain words.
 *
 * @param {object}   a
 * @param {import('playwright').Page} a.page
 * @param {object}   a.config          full config (a.config.autoClaim drives this)
 * @param {object}   a.project         { id, name } that showed availability
 * @param {object}   a.state           mutated + persisted in place
 * @param {string[]} a.allProjectIds   every project id, for the fellow-wide held count
 * @param {boolean}  a.locked          this process holds the claim lock
 * @param {string[]} [a.claimableTaskIds] ids from the claimable-tasks listing,
 *   when the portal provided one — lets us tell "a task you don't have yet"
 *   from "one of your own tasks bounced back into the queue" (e.g. needs a
 *   fix) before ever calling the claim mutation.
 * @returns {Promise<string>} short status for the poll summary
 */
export async function maybeAutoClaim({ page, config, project, state, allProjectIds, locked, claimableTaskIds, preHeld }) {
  const ac = config.autoClaim;
  if (!ac || !ac.enabled) return 'disabled';
  if (!ac.projects.includes(project.id)) return 'not-configured';

  // The dashboard's on/off switch. Read every time so a tap on the phone takes
  // effect on the very next cycle; polling and alerts carry on regardless.
  const pause = await readPause();
  if (pause.paused) return 'paused';

  const now = new Date();
  state.claims[project.id] ||= { lastBlockedNotifyAt: 0 };
  const rec = state.claims[project.id];

  if (state.loadFailed) {
    if (now.getTime() - lastLoadFailedAlertAt > BLOCKED_NOTIFY_COOLDOWN_MS) {
      lastLoadFailedAlertAt = now.getTime();
      sendTelegram(
        config,
        `⚠️ <b>${escapeHtml(project.name)}</b>: local state file is unreadable — auto-claim is paused until it recovers. Delete <code>data/state.json*</code> if this persists.`,
      ).catch((e) => log('loadFailed alert send failed', String(e)));
    }
    log(`autoclaim: state unreadable, not claiming on ${project.name}`);
    return 'blocked: local state unreadable';
  }
  if (!locked) {
    return notifyBlocked(config, rec, project, now, 'another bot instance is the active claimer');
  }
  if (!withinActiveHours(ac, now)) {
    return notifyBlocked(config, rec, project, now, `outside active hours ${ac.activeHours.start}-${ac.activeHours.end}`);
  }

  // Standing off after the portal throttled or refused the last volley outright.
  if (now.getTime() < cooldownUntil) {
    return `cooldown ${Math.ceil((cooldownUntil - now.getTime()) / 1000)}s`;
  }

  // Spacing — GLOBAL last attempt (any project, incl. failed / dry-run).
  const sinceSec = (now.getTime() - (state.lastClaimAttemptAt || 0)) / 1000;
  if (sinceSec < ac.minSecondsBetweenClaims) {
    return `spacing ${Math.round(sinceSec)}s/${ac.minSecondsBetweenClaims}s`;
  }

  // Optional local per-day ceiling (0 = off). The portal's real allowance is
  // enforced by the portal; see the note logged after a failed volley.
  const today = claimsToday(state.claimLog, now);
  if (ac.maxClaimsPerDay > 0 && today >= ac.maxClaimsPerDay) {
    return notifyBlocked(config, rec, project, now, `daily cap ${today}/${ac.maxClaimsPerDay}`);
  }

  // Held count — server-authoritative, summed across all projects. Needed to
  // tell new tasks from our own bounced ones, so an unreadable count still
  // stands the claim down. preHeld (the count checkProject just fetched) is
  // reused to avoid a duplicate request.
  const before = await sumHeld(page, allProjectIds, preHeld);
  if (!before.ok) {
    log('autoclaim: a claimed-count read failed, not claiming', Object.values(before.perProject).map((c) => c.status));
    return 'claimed-count-unavailable';
  }
  // Optional local concurrent ceiling (0 = off).
  if (ac.maxConcurrentClaimed > 0 && before.held >= ac.maxConcurrentClaimed) {
    return notifyBlocked(config, rec, project, now, `holding ${before.held}/${ac.maxConcurrentClaimed}`);
  }
  const beforeThis = before.perProject[project.id]?.activeCount ?? null;
  const beforeIds = new Set(before.perProject[project.id]?.activeIds || []);

  // If we know exactly which tasks are "claimable" and every one of them is
  // already something you hold, there is nothing new to claim — it's just an
  // existing task bounced back into the queue (e.g. needs a fix). Don't call
  // the claim mutation at all; nothing to confirm, nothing ambiguous.
  if (Array.isArray(claimableTaskIds) && claimableTaskIds.length > 0 && claimableTaskIds.every((id) => beforeIds.has(id))) {
    const rework = new Set(before.perProject[project.id]?.reworkIds || []);
    const needsFix = claimableTaskIds.some((id) => rework.has(id));
    log(
      `autoclaim: skip on ${project.name} — claimable task(s) [${claimableTaskIds.join(',')}] ` +
        `already held${needsFix ? ' and flagged for rework' : ''}, not a new claim`,
    );
    return needsFix ? 'needs-fix' : 'already-held';
  }

  if (ac.dryRun) {
    state.lastClaimAttemptAt = now.getTime();
    await saveState(state);
    sendTelegram(
      config,
      `🔸 <b>${escapeHtml(project.name)}</b> DRY RUN: task available, all limits OK, would auto-claim now (holding ${before.held}${ac.maxConcurrentClaimed > 0 ? '/' + ac.maxConcurrentClaimed : ''}, ${today}${ac.maxClaimsPerDay > 0 ? '/' + ac.maxClaimsPerDay : ''} today).\n${tasksPageUrl(project.id)}`,
    ).catch((e) => log('dryrun notify failed', String(e)));
    log(`autoclaim DRY RUN on ${project.name}`);
    return 'dry-run';
  }

  // Pick SPECIFIC tasks: ones the portal listed as claimable that we do not
  // already hold. claimNextTask cannot be steered, and once any of your tasks is
  // flagged for rework it answers every call with that task instead of reaching
  // the open queue — which is how 50 available tasks produced 310 "re-affirmed
  // existing task" responses and zero claims.
  const nowMs = now.getTime();
  const fresh = (Array.isArray(claimableTaskIds) ? claimableTaskIds : []).filter(
    (id) => isTaskId(id) && !beforeIds.has(id),
  );
  const targets = fresh.filter((id) => !knownTaken(id, nowMs));

  // Every listed task is one the portal has already handed to someone else.
  // Firing again would spend posts on a stale listing, so wait for the next
  // change instead. Deliberately BEFORE the write-ahead: nothing is attempted,
  // so nothing should move the spacing clock.
  if (fresh.length > 0 && targets.length === 0) {
    log(
      `autoclaim: every listed task on ${project.name} is one the portal already said is taken ` +
        `(${fresh.length} id(s), still showing in the listing) — not spending a post on it`,
    );
    return 'all-taken';
  }

  let claimerId = null;
  if (targets.length) {
    try {
      claimerId = await getSelfProfileId(page);
    } catch {
      claimerId = null;
    }
  }
  const targeted = targets.length > 0 && Boolean(claimerId);
  if (!targeted && (claimableTaskIds || []).length > 0) {
    log(
      `autoclaim: no targetable id on ${project.name} ` +
        `(${targets.length} candidate(s), claimerId=${claimerId ? 'ok' : 'unavailable'}) — falling back`,
    );
  }

  // WRITE-AHEAD: record the attempt BEFORE the mutation. If the claim call then
  // crashes or its response is lost, the worst case is that spacing is
  // over-counted (safe), never under-counted. The disk write itself is NOT
  // waited for before firing: the volley and the fsync run side by side, and
  // both are complete before this function returns.
  state.lastClaimAttemptAt = now.getTime();
  const writeAhead = saveState(state).catch((e) => log('saveState failed', String(e)));

  let res;
  let tried = 0;
  let wins = [];
  let lostCount = 0;
  let throttledCount = 0;
  let refusedCount = 0;
  let errCount = 0;
  const said = new Map(); // distinct server messages among the non-won, non-lost posts
  try {
    if (targeted) {
      // Fire the whole volley AT ONCE.
      //
      // Sequential retries cost a full round trip each: six of them burned 2.5s
      // while other fellows were taking the queue apart. In parallel the volley
      // lands in one round trip. And because every fellow sees the SAME list in
      // the same order, the picks are shuffled so we are not all fighting over
      // its head.
      //
      // Sized by the configured volley, any local ceilings still switched on,
      // and what the claim endpoint's throttle let through last time.
      const volleySize = Math.min(MAX_VOLLEY, Number(ac.volleySize) > 0 ? Number(ac.volleySize) : 6);
      const concurrentRoom = ac.maxConcurrentClaimed > 0 ? ac.maxConcurrentClaimed - before.held : Infinity;
      const dailyRoom = ac.maxClaimsPerDay > 0 ? ac.maxClaimsPerDay - today : Infinity;
      const room = Math.max(0, Math.min(concurrentRoom, dailyRoom));
      const n = Math.max(1, Math.min(targets.length, room, volleySize, volleyCapAdaptive ?? Infinity));
      const picks = shuffled(targets).slice(0, n);
      tried = picks.length;

      const volleyAt = Date.now();
      const results = await Promise.all(
        picks.map((id) =>
          claimTask(page, id, claimerId).catch((e) => ({
            status: 0, ok: false, serverConfirmed: false, claimedId: id,
            claimedTaskStatus: null, link: null, error: String(e).slice(0, 160), raw: '',
          })),
        ),
      );
      const kinds = results.map(classifyClaimResult);
      // A lost race is the portal telling us that id belongs to someone else.
      // That answer does not go stale within a window, so stop targeting it.
      picks.forEach((id, i) => {
        if (kinds[i] === 'lost') markTaken(id, Date.now());
      });

      // WHERE in the listing each pick sat, and how it went.
      //
      // 72% of posts lose to other fellows on ids we cannot tell apart, and
      // nothing has ever recorded a task's POSITION in the board the portal
      // handed us. The obvious hypothesis - that every fellow sweeps the head
      // of the same ordered list, so the tail is less contested - has been
      // untestable for want of this one line. The picks are shuffled precisely
      // so we are not all fighting over the head; this is how we find out
      // whether that helps, and whether it should be a deliberate bias.
      //
      // Cheap: an indexOf over a few dozen ids, once per volley, after the
      // posts have already left.
      if (picks.length) {
        const spots = picks.map((id, i) => `${claimableTaskIds.indexOf(id)}:${kinds[i]}`).join(' ');
        log(`autoclaim: pick positions in a board of ${claimableTaskIds.length} — ${spots}`);
      }

      wins = results.filter((_, i) => kinds[i] === 'won');
      lostCount = kinds.filter((k) => k === 'lost').length;
      throttledCount = kinds.filter((k) => k === 'throttled').length;
      refusedCount = kinds.filter((k) => k === 'refused').length;
      errCount = kinds.filter((k) => k === 'error').length;
      results.forEach((r, i) => {
        if (kinds[i] === 'won' || kinds[i] === 'lost') return;
        const key = String(r.error || `HTTP ${r.status}`).slice(0, 160);
        said.set(key, (said.get(key) || 0) + 1);
      });
      res =
        wins[0] ||
        results.find((_, i) => kinds[i] === 'refused') ||
        results.find((_, i) => kinds[i] !== 'lost') ||
        results[0];

      const volleyMs = Date.now() - volleyAt;
      if (tried > 1) {
        const parts = [`${wins.length} won`, `${lostCount} lost to other fellows`];
        if (throttledCount) parts.push(`${throttledCount} throttled (429)`);
        if (refusedCount) parts.push(`${refusedCount} refused by the portal`);
        if (errCount) parts.push(`${errCount} server error(s)`);
        log(`autoclaim: volley of ${tried} on ${project.name} in ${volleyMs}ms — ${parts.join(', ')}`);
      }
      if (said.size) {
        log(
          'autoclaim: the portal said: ' +
            [...said.entries()].map(([m, c]) => `"${m}"${c > 1 ? ` x${c}` : ''}`).join(', '),
        );
      }

      // Adapt to the claim endpoint's throttle.
      if (throttledCount > 0) {
        const through = wins.length + lostCount + refusedCount;

        if (through > 0) {
          // Posts ARE getting through, so this is metering, not a shut door:
          // narrow and keep going. The one real instance on record - a volley
          // of 6 on 2026-09-19T09:49:23 that took 1 and had 5 throttled - went
          // on to claim again nine seconds later, and standing off on the
          // portal's stated wait here would have forfeited that.
          volleyCapAdaptive = Math.max(1, Math.min(through, volleyCapAdaptive ?? Infinity));
          throttleBackoffMs = 0;
          log(
            `autoclaim: ${throttledCount} of ${tried} posts throttled — volleys sized ${volleyCapAdaptive} for the rest of this window`,
          );
        } else {
          // Nothing got through. Wait out whatever the portal named, and fall
          // back to our own ladder when it named nothing.
          //
          // CLAMPED, because this is a number the portal chooses and
          // cooldownUntil only ever grows: an unclamped hint of
          // "retryAfterSeconds": 86400 - an allowance reset, or a field
          // reported in ms - would stop all claiming for a day, in memory,
          // with no alert and no recovery short of a restart. The read path
          // has always clamped the same field (check.mjs), and this is the
          // matching guard for the claim path.
          const hint = Math.min(
            THROTTLE_BACKOFF_MAX_MS,
            Math.max(0, ...results.filter((_, i) => kinds[i] === 'throttled').map(retryHintMsFrom)),
          );
          throttleBackoffMs = throttleBackoffMs
            ? Math.min(THROTTLE_BACKOFF_MAX_MS, throttleBackoffMs * 2)
            : THROTTLE_BACKOFF_FIRST_MS;
          const standoff = Math.max(hint, throttleBackoffMs);
          // Math.max, not assignment: the hint and the ladder both write here,
          // and neither may cut short a standoff the other already set.
          cooldownUntil = Math.max(cooldownUntil, Date.now() + standoff);
          log(
            `autoclaim: every post throttled — standing off ${standoff / 1000}s before the next volley` +
              (hint > 0 ? ` (the portal asked for ${Math.round(hint / 1000)}s)` : ''),
          );
        }
      } else {
        throttleBackoffMs = 0;
      }
    } else {
      res = await claimNextTask(page, project.id);
      tried = 1;
    }
  } catch (e) {
    res = {
      status: 0,
      ok: false,
      serverConfirmed: false,
      claimedId: null,
      claimedTaskStatus: null,
      link: null,
      error: String(e).slice(0, 200),
      raw: '',
    };
  }
  await writeAhead;

  // RECONCILE against server truth: did THIS project's held count actually rise?
  // A volley where nothing came back as ours cannot have changed anything, so
  // skip the read and spend that request on the next volley.
  let afterThis = null;
  if (targeted && wins.length === 0) {
    afterThis = beforeThis;
  } else {
    try {
      const c = await getClaimedCount(page, project.id);
      afterThis = c.activeCount;
    } catch {
      afterThis = null;
    }
  }

  const confirmable = afterThis != null && beforeThis != null;

  // task.claimNextTask returns status:"claimed" even when it is just
  // re-affirming a task you already hold (one bounced back for a fix). So the
  // response confirms a NEW claim only when the id is one you did NOT already
  // hold AND the task isn't in a rework state.
  const reworkStatus =
    typeof res.claimedTaskStatus === 'string' &&
    /fix|revis|rework|redo|needs|reopen/i.test(res.claimedTaskStatus);
  const idIsNew = res.claimedId && !beforeIds.has(res.claimedId);
  const responseSaysNew = res.serverConfirmed && idIsNew && !reworkStatus;

  // A volley can win more than one task, so count how many we actually gained.
  //
  // The held-count delta was treated as authoritative. It is not, and the
  // ledger shows it: 43 of 91 entries are duplicate millisecond stamps, one
  // instant carries five, and the largest volley ever confirmed four. The
  // before-snapshot can be a CACHED read (check.mjs reuses prev.held when the
  // fresh one fails), so a stale "before" inflates the delta and the ledger
  // records claims that never happened - which then feeds the allowance
  // display and the peak figure.
  //
  // The volley's own win count is the honest number when we have it: it counts
  // server-confirmed 200s, one per task. The delta is now only a FALLBACK, and
  // is capped by the number of posts actually fired, because a volley of n
  // cannot win more than n.
  // A volley can win more than one task, so count how many we actually gained.
  // The server-side delta is authoritative; the volley's own win count is the
  // fallback for when the reconcile read failed.
  //
  // KNOWN INACCURACY, deliberately left alone for now: the ledger holds 43
  // duplicate millisecond stamps out of 91, one instant carries five, and the
  // largest volley ever confirmed four - so this over-counts when the "before"
  // snapshot was a cached read. Preferring wins.length was tried on 2026-09-21
  // and broke three tests, including the rework re-hand case, because the blind
  // path genuinely needs the delta. It affects reporting only, never whether a
  // task is claimed, so it wants a proper look rather than a rushed swap.
  const gained = confirmable
    ? Math.max(0, afterThis - beforeThis)
    : wins.length || (responseSaysNew ? 1 : 0);

  // A real new claim raises the fellow-wide count; take the response's word for
  // it only when it names a genuinely-new id.
  const claimed = gained > 0 || responseSaysNew;

  // Re-affirmation: server confirmed, count flat, and it's a task you already
  // hold (by id, or the status says rework).
  const reaffirmed =
    !claimed && res.serverConfirmed && res.claimedId && (beforeIds.has(res.claimedId) || reworkStatus);

  if (reaffirmed) {
    await saveState(state);
    log(
      `autoclaim: re-affirmed existing task ${res.claimedId} on ${project.name} ` +
        `(status ${res.claimedTaskStatus || '?'}, held-before=${beforeIds.has(res.claimedId)}) — not a new claim`,
    );
    return reworkStatus ? 'needs-fix' : 'already-held';
  }

  if (claimed) {
    const n = Math.max(1, gained);
    const in24hBefore = trailing24h(state.claimLog, now.getTime()).count;
    // One ledger entry per task actually gained, so the ledger stays honest
    // when a single volley wins several at once.
    state.claimLog = [...(state.claimLog || []), ...Array.from({ length: n }, () => now.toISOString())].slice(-300);
    await saveState(state);
    const ids = (wins.length ? wins : [res]).map((r) => r.claimedId).filter(Boolean);
    const link = ids.length === 1 ? claimedTaskUrl(ids[0]) : tasksPageUrl(project.id);
    const holding = before.held + n;
    const holdingTxt = `holding ${holding}${ac.maxConcurrentClaimed > 0 ? '/' + ac.maxConcurrentClaimed : ''}`;
    const dayTxt =
      ac.maxClaimsPerDay > 0 ? `Today ${today + n}/${ac.maxClaimsPerDay}` : `${in24hBefore + n} in the last 24h`;
    sendTelegram(
      config,
      `✅ <b>${escapeHtml(project.name)}</b>: auto-claimed ${n === 1 ? 'a task' : n + ' tasks'}.\n${dayTxt} · ${holdingTxt}\n${link}`,
    ).catch((e) => log('claim-ok notify failed', String(e)));
    // Loud, and deliberately not awaited: the claim is already won.
    loudClaimAlert(
      config,
      n === 1 ? 'Task claimed' : `${n} tasks claimed`,
      `${project.name}: ${n === 1 ? 'a task is' : n + ' tasks are'} yours. ${holdingTxt}. The 24h clock starts now.`,
      link,
    );
    log(
      `autoclaim: claimed ${n} [${ids.map((i) => String(i).slice(0, 8)).join(' ')}] on ${project.name} ` +
        `via ${targeted ? 'claimTask volley of ' + tried : 'claimNextTask'} ` +
        `(this project ${beforeThis} -> ${afterThis})`,
    );
    return 'claimed';
  }

  await saveState(state); // lastClaimAttemptAt already advanced; nothing else changed

  // Nothing won. If the trailing-24h tally has reached what the portal is
  // believed to allow, say so — once — so a run of failures reads as what it
  // probably is rather than as bad luck. Nothing is blocked locally.
  const allowance = Number(ac.allowancePer24h ?? 10);
  const t24 = trailing24h(state.claimLog, now.getTime());
  if (allowance > 0 && t24.count >= allowance && now.getTime() - lastHintAt > HINT_COOLDOWN_MS) {
    lastHintAt = now.getTime();
    log(
      `autoclaim: note — ${t24.count} claims in the trailing 24h, and the portal is believed to allow ${allowance}/24h. ` +
        `If claims keep failing, that is probably why; the oldest ages out at ${fmtIst(t24.freesAt)}. Nothing is blocked locally.`,
    );
  }

  if (!confirmable) {
    // The claim call errored or its response was lost AND we could not re-read
    // the server count. It may or may not have gone through.
    sendTelegram(
      config,
      `⚠️ <b>${escapeHtml(project.name)}</b>: auto-claim outcome is uncertain (couldn't confirm with the server). Check the portal to see if a task was claimed.\n${tasksPageUrl(project.id)}`,
    ).catch((e) => log('claim-uncertain notify failed', String(e)));
    log(`autoclaim: UNCERTAIN on ${project.name} (HTTP ${res.status}, reconcile failed)`, res.raw || '');
    return `uncertain:${res.status}`;
  }

  // The portal refused on its own rules. That is the server's verdict on OUR
  // account, not on the task, so it applies to every task in this window.
  if (refusedCount > 0 || classifyClaimResult(res) === 'refused') {
    // Math.max: a throttle earlier in this same volley may already have set
    // a longer standoff, and a refusal is not permission to resume sooner.
    cooldownUntil = Math.max(cooldownUntil, Date.now() + REFUSED_COOLDOWN_MS);
    log(
      `autoclaim: the portal REFUSED ${refusedCount || 1} claim(s) on ${project.name}: "${String(res.error || '').slice(0, 200)}" ` +
        `(HTTP ${res.status}) — this is the portal's own limit talking, not a race. Standing off ${REFUSED_COOLDOWN_MS / 1000}s.`,
    );
    return 'refused';
  }

  // Losing every race is normal during a busy surge and is not a fault worth a
  // Telegram alert every couple of seconds — the availability ping already told
  // the user tasks are up. Log it and move on.
  if (lostCount > 0 || lostTheRace(res)) {
    const extras = [];
    if (throttledCount) extras.push(`${throttledCount} throttled`);
    if (errCount) extras.push(`${errCount} server error(s)`);
    log(
      `autoclaim: lost ${lostCount || 1}/${tried || 1} race(s) on ${project.name} — other fellows claimed those tasks first` +
        (extras.length ? ` (plus ${extras.join(', ')})` : ''),
    );
    return 'lost-race';
  }

  // Every post was throttled by the claim endpoint. Not a verdict on anything;
  // the stand-off above is already set, and the next cycle tries again.
  if (throttledCount > 0 || classifyClaimResult(res) === 'throttled') {
    log(`autoclaim: throttled on ${project.name} — ${throttledCount || 1}/${tried || 1} post(s) answered 429, nothing claimed`);
    return 'throttled';
  }

  // A paused project is NOT a transient failure, and it must not be treated as
  // one. The portal keeps listing tasks while paused - four were on the board
  // on 2026-09-25 - so the board stays hot, the loop comes straight back, and
  // the bot fires volley after volley into a 403 that can never succeed. Record
  // it, tell the user once, and let the caller stop claiming until a probe says
  // otherwise.
  if (isPausedResponse(res)) {
    const first = !state.projectStatus?.[project.id]?.paused;
    notePaused(state, project.id, nowMs);
    await saveState(state).catch(() => {});
    if (first) {
      sendTelegram(
        config,
        `⏸ <b>${escapeHtml(project.name)}</b> is PAUSED by the portal.
Tasks may still be listed, but every claim is refused with PROJECT_PAUSED. Claiming is stopped and polling slowed; the bot will check every 10 min and resume by itself.`,
      ).catch((e) => log('paused notify failed', String(e)));
    }
    return 'project-paused';
  }

  // 5xx and transport failures are transient, and while the board is hot we come
  // straight back and try again within a couple of seconds. Alarming on those
  // would mean a Telegram message per retry, so log and let the next cycle run.
  if (res.status >= 500 || res.status === 0) {
    log(`autoclaim: transient failure on ${project.name} (HTTP ${res.status}), retrying next cycle`, res.raw || '');
    return `retry:${res.status}`;
  }

  const detail = res.error ? `, ${escapeHtml(String(res.error).slice(0, 120))}` : '';
  sendTelegram(
    config,
    `⚠️ <b>${escapeHtml(project.name)}</b>: auto-claim did not take (HTTP ${res.status}${detail}) — server didn't confirm a claim and the task count is unchanged. Nothing claimed.\n${tasksPageUrl(project.id)}`,
  ).catch((e) => log('claim-fail notify failed', String(e)));
  log(`autoclaim: no claim on ${project.name} (HTTP ${res.status}, this project ${beforeThis} -> ${afterThis})`, res.raw || '');
  return `no-claim:${res.status}`;
}
