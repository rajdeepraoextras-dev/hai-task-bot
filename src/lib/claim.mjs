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
import { readPause } from './pause.mjs';
import { sendTelegram, escapeHtml } from './telegram.mjs';
import { log } from './log.mjs';

const BLOCKED_NOTIFY_COOLDOWN_MS = 30 * 60 * 1000;

// How many different tasks to try in a single poll cycle before giving up and
// waiting for the next one. Each try is one request; the portal allows ~60/min.
const MAX_CLAIM_ATTEMPTS = 6;
// Losing a whole volley means those particular tasks are gone, but the list we
// already fetched usually holds more. Trying the next batch costs only claim
// requests -- no second list call -- so it is the cheapest extra shot available.
const MAX_ATTEMPTS_PER_CYCLE = 12;
/**
 * How long a task that the server says belongs to someone else stays on the
 * do-not-retry list.
 *
 * The claimable listing is served from a cache that keeps offering tasks after
 * they are taken: task 39f9a77f was attempted eight times across four windows,
 * failing every time with the same "already has an active claim by profile
 * 1bb133bc". With only a handful of ids listed, re-fighting the dead ones burns
 * the entire per-cycle attempt budget on tasks that cannot be won.
 *
 * Bounded rather than permanent because a claim can be released, putting the
 * task genuinely back in play.
 */
const DEAD_TASK_TTL_MS = 10 * 60 * 1000;

/**
 * task.claimNextTask enforces its own cooldown, and says so in plain words:
 * "Please wait 52 seconds before checking for tasks again." It can be called
 * about once a minute. Firing it repeatedly inside a drop window does not just
 * waste requests - every repeat is refused, and 106 refusals were logged in one
 * day while the path was treated as freely retryable.
 *
 * The cooldown is therefore tracked and respected: one well-aimed call per
 * window beats twelve that the server throws away.
 */
const CLAIM_NEXT_COOLDOWN_FALLBACK_MS = 60 * 1000;

/** Parse the wait the portal asks for, from either shape it uses. */
export function cooldownMsFrom(res) {
  const explicit = Number(res?.retryAfterSeconds) || 0;
  if (explicit > 0) return Math.min(300, explicit) * 1000;
  const m = /wait\s+(\d+)\s+seconds?/i.exec(String(res?.error || res?.raw || ''));
  if (m) return Math.min(300, Number(m[1])) * 1000;
  return CLAIM_NEXT_COOLDOWN_FALLBACK_MS;
}
const MAX_DEAD_TASKS = 400;

/** Task ids the server has told us belong to another fellow, with expiries. */
function pruneDead(state, now) {
  const dead = state.deadTasks && typeof state.deadTasks === 'object' ? state.deadTasks : {};
  const live = {};
  for (const [id, until] of Object.entries(dead)) {
    if (Number(until) > now) live[id] = Number(until);
  }
  // Keep the map bounded even if the portal lists thousands over a long run.
  const entries = Object.entries(live).sort((a, b) => b[1] - a[1]).slice(0, MAX_DEAD_TASKS);
  state.deadTasks = Object.fromEntries(entries);
  return state.deadTasks;
}

/**
 * Rate-limits the rework-block notice to state CHANGES plus an hourly reminder.
 *
 * Returns true when the line is worth writing. Module-level rather than in the
 * persisted state: this is purely about log volume, and a restart re-announcing
 * the block once is correct behaviour, not a bug.
 */
const REWORK_BLOCK_REMIND_MS = 60 * 60 * 1000;
const reworkBlockSeen = new Map();
export function noteReworkBlock(projectId, reworkIds, now = Date.now()) {
  const key = [...reworkIds].map(String).sort().join(',');
  const prev = reworkBlockSeen.get(projectId);
  if (prev && prev.key === key && now - prev.at < REWORK_BLOCK_REMIND_MS) return false;
  reworkBlockSeen.set(projectId, { key, at: now });
  return true;
}

/** Forget the block so it is announced again if it returns. Called when it clears. */
export function clearReworkBlock(projectId) {
  reworkBlockSeen.delete(projectId);
}

/** The 409 that means someone else holds it — as opposed to any other conflict. */
function claimedByAnother(res) {
  return res.status === 409 && /already has an active claim/i.test(String(res.error || ''));
}

/** Another fellow claimed this task between our poll and our claim. Try the next one. */
function lostTheRace(res) {
  return (
    res.status === 409 ||
    /already has an active claim|already claimed|CONFLICT/i.test(String(res.error || ''))
  );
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

// When state.json is unreadable we can't persist a per-project cooldown, so the
// "state unreadable" alert would otherwise fire every poll. Gate it in memory.
let lastLoadFailedAlertAt = 0;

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

export const CLAIM_WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * Claims inside the trailing 24 hours.
 *
 * The portal's allowance is 10 claims per ROLLING 24 hours, not per calendar
 * day. Counting by calendar day reset the bot's tally at local midnight while
 * the server's window was still full, so from midnight onward it raced flat out
 * for tasks the account could not accept: on 2026-09-14 the ledger showed
 * "today: 0" against a real usage of 10/10, every claim of the morning
 * guaranteed to fail before it was sent.
 */
function claimsInWindow(claimLog, now) {
  const cutoff = now.getTime() - CLAIM_WINDOW_MS;
  return (claimLog || []).filter((ts) => {
    const t = Date.parse(ts);
    return Number.isFinite(t) && t > cutoff;
  }).length;
}

/** When the oldest claim in the window ages out, freeing the next slot. */
export function nextSlotFreesAt(claimLog, now = new Date()) {
  const cutoff = now.getTime() - CLAIM_WINDOW_MS;
  const live = (claimLog || [])
    .map((ts) => Date.parse(ts))
    .filter((t) => Number.isFinite(t) && t > cutoff)
    .sort((a, b) => a - b);
  return live.length ? live[0] + CLAIM_WINDOW_MS : null;
}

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
 * Runs only when a poll saw availability on `project`. Every limit is checked
 * here BEFORE the mutation; state is persisted at each step so a crash cannot
 * lose a claim or reopen a limit.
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

  // The dashboard's on/off switch. Checked first so a paused bot spends no
  // requests on claiming at all. Notifications and the dashboard keep running,
  // which is what lets you switch it back on from your phone.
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

  // Spacing — GLOBAL last attempt (any project, incl. failed / dry-run).
  const sinceSec = (now.getTime() - (state.lastClaimAttemptAt || 0)) / 1000;
  if (sinceSec < ac.minSecondsBetweenClaims) {
    return `spacing ${Math.round(sinceSec)}s/${ac.minSecondsBetweenClaims}s`;
  }

  // Per-day cap — GLOBAL claim log.
  const today = claimsInWindow(state.claimLog, now);
  if (today >= ac.maxClaimsPerDay) {
    // Racing while capped cannot win, so say when it can and spend nothing.
    const freesAt = nextSlotFreesAt(state.claimLog, now);
    const inH = freesAt ? ((freesAt - now.getTime()) / 3600000).toFixed(1) : '?';
    return notifyBlocked(
      config,
      rec,
      project,
      now,
      `24h cap ${today}/${ac.maxClaimsPerDay}, next slot in ${inH}h`,
    );
  }

  // Concurrent cap — server-authoritative, summed across all projects.
  // preHeld (the count checkProject just fetched for this project) is reused to
  // avoid a duplicate request; other projects are still read fresh.
  const before = await sumHeld(page, allProjectIds, preHeld);
  if (!before.ok) {
    log('autoclaim: a claimed-count read failed, not claiming', Object.values(before.perProject).map((c) => c.status));
    return 'claimed-count-unavailable';
  }
  if (before.held >= ac.maxConcurrentClaimed) {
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
    await sendTelegram(
      config,
      `🔸 <b>${escapeHtml(project.name)}</b> DRY RUN: task available, all limits OK, would auto-claim now (holding ${before.held}/${ac.maxConcurrentClaimed}, ${today}/${ac.maxClaimsPerDay} today).\n${tasksPageUrl(project.id)}`,
    ).catch((e) => log('dryrun notify failed', String(e)));
    log(`autoclaim DRY RUN on ${project.name}`);
    return 'dry-run';
  }

  // WRITE-AHEAD: record + persist the attempt BEFORE the mutation. If the
  // claim call then crashes or its response is lost, the worst case is that
  // spacing is over-counted (safe), never under-counted.
  state.lastClaimAttemptAt = now.getTime();
  await saveState(state);

  // Pick a SPECIFIC task: one the portal listed as claimable that we do not
  // already hold. claimNextTask cannot be steered, and once any of your tasks is
  // flagged for rework it answers every call with that task instead of reaching
  // the open queue — which is how 50 available tasks produced 310 "re-affirmed
  // existing task" responses and zero claims.
  const dead = pruneDead(state, now.getTime());
  const listed = (Array.isArray(claimableTaskIds) ? claimableTaskIds : []).filter(
    (id) => isTaskId(id) && !beforeIds.has(id),
  );
  // Skip ids the server has already told us belong to someone else. The cached
  // listing keeps offering them, and every attempt spent on one is an attempt
  // not spent on a task that could actually be won.
  const targets = listed.filter((id) => !dead[id]);
  if (listed.length && !targets.length) {
    log(
      `autoclaim: all ${listed.length} listed task(s) on ${project.name} are known to be claimed ` +
        `by other fellows — not spending attempts on them`,
    );
    return 'no-claim:all-listed-are-dead';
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

  // The claimNextTask trap.
  //
  // Untargeted claiming means asking the server for "my next task". While any
  // task you hold is flagged task_needs_fixing / task_fix_in_progress, it
  // answers with THAT task every single time and never reaches the open queue:
  // that is how 50 available tasks once produced 310 re-affirmations and one
  // claim. Naming an id sidesteps it, so the targeted path is unaffected — but
  // the fallback has to refuse outright, or it burns the whole drop window
  // re-claiming something already held.
  if (!targeted) {
    if (!(before.perProject[project.id]?.reworkIds || []).length) clearReworkBlock(project.id);
    // The server's own cooldown on this endpoint. Calling inside it is refused
    // and achieves nothing, so spend no request at all.
    const okAt = Number(state.claimNextOkAt) || 0;
    if (now.getTime() < okAt) {
      return `cooldown:${Math.ceil((okAt - now.getTime()) / 1000)}s`;
    }
    const rework = before.perProject[project.id]?.reworkIds || [];
    if (rework.length) {
      // Log the state, not every check of it. Blind claiming runs each poll
      // cycle, so an unchanged block wrote this line several times a minute and
      // buried everything else in the log. Say it when it starts, when the set
      // of blocking tasks changes, and once an hour while it persists.
      if (noteReworkBlock(project.id, rework)) {
        log(
          `autoclaim: blind claiming blocked on ${project.name} — holding ${rework.length} task(s) ` +
            `flagged for rework (${rework.map((id) => String(id).slice(0, 8)).join(', ')}), which ` +
            `claimNextTask would return instead of a new task. Submit them to re-enable it.`,
        );
      }
      return 'no-claim:rework-would-trap';
    }
  }
  if (!targeted && (claimableTaskIds || []).length > 0) {
    log(
      `autoclaim: no targetable id on ${project.name} ` +
        `(${targets.length} candidate(s), claimerId=${claimerId ? 'ok' : 'unavailable'}) — falling back`,
    );
  }

  let res;
  let tried = 0;
  let wins = [];
  let lostCount = 0;
  let errCount = 0;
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
      // Every win is a genuine claim, so the volley is sized by how many we are
      // actually allowed to take: free concurrent slots, remaining daily
      // headroom, and candidates we do not already hold.
      const room = Math.max(
        0,
        Math.min(ac.maxConcurrentClaimed - before.held, ac.maxClaimsPerDay - today),
      );
      // Width stays bounded by `room`. Firing more attempts than there are free
      // slots would win tasks the account is not allowed to keep, and each
      // carries a completion deadline - not a trade worth making on the
      // unverified assumption that the portal rejects the excess.
      const width = Math.max(1, Math.min(room, MAX_CLAIM_ATTEMPTS));
      const pool = shuffled(targets);
      const all = [];
      let volleys = 0;

      // Keep firing volleys at fresh candidates until something sticks, the
      // list is exhausted, or the per-cycle attempt budget runs out.
      while (pool.length > tried && tried < MAX_ATTEMPTS_PER_CYCLE) {
        const picks = pool.slice(tried, tried + Math.min(width, MAX_ATTEMPTS_PER_CYCLE - tried));
        if (!picks.length) break;
        tried += picks.length;
        volleys += 1;
        const results = await Promise.all(
          picks.map((id) =>
            claimTask(page, id, claimerId).catch((e) => ({
              status: 0, ok: false, serverConfirmed: false, claimedId: id,
              claimedTaskStatus: null, link: null, error: String(e).slice(0, 160), raw: '',
            })),
          ),
        );
        all.push(...results);
        // Stop once we have taken everything we are allowed to keep, rather
        // than at the first win: with several free slots and a full board,
        // one volley can and should land more than one task.
        const wonSoFar = all.filter((r) => r.serverConfirmed && !lostTheRace(r)).length;
        if (wonSoFar >= Math.max(1, room)) break;
      }

      wins = all.filter((r) => r.serverConfirmed && !lostTheRace(r));
      lostCount = all.filter(lostTheRace).length;
      errCount = all.filter((r) => !lostTheRace(r) && !r.serverConfirmed).length;

      // A volley that wins nothing must say WHY in the server's own words.
      // "already has an active claim" has been read as "another fellow took
      // this task", but it reads equally as "you already have an active
      // claim" — a per-fellow limit, which would make every attempt futile no
      // matter how fast or how many tasks are on the board. Without the raw
      // text the two are indistinguishable, and 48 available tasks producing
      // twelve straight losses is far more consistent with the second.
      // Remember what the server said is taken, so the next cycle aims
      // elsewhere instead of re-fighting the same cached ids.
      const nowMs = now.getTime();
      for (const r of all) {
        if (claimedByAnother(r) && isTaskId(r.claimedId)) {
          state.deadTasks[r.claimedId] = nowMs + DEAD_TASK_TTL_MS;
        }
      }
      pruneDead(state, nowMs);

      if (!wins.length && all.length) {
        const seen = new Map();
        for (const r of all) {
          const key = `${r.status}: ${String(r.error || '').slice(0, 160)}`;
          seen.set(key, (seen.get(key) || 0) + 1);
        }
        const detail = [...seen.entries()].map(([k, n]) => `${n}x [${k}]`).join(' | ');
        log(`autoclaim: volley won nothing on ${project.name} — ${detail}`);
        const sample = all.find((r) => r.raw);
        if (sample) log(`autoclaim: sample response — ${String(sample.raw).slice(0, 400)}`);
      }
      res = wins[0] || all.find((r) => !lostTheRace(r)) || all[0];
      if (tried > 1) {
        log(
          `autoclaim: ${volleys} volley(s), ${tried} attempt(s) on ${project.name} — ${wins.length} won, ` +
            `${lostCount} lost to other fellows${errCount ? `, ${errCount} server error(s)` : ''}`,
        );
      }
    } else {
      res = await claimNextTask(page, project.id);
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

  // RECONCILE against server truth: did THIS project's held count actually rise?
  // A volley where every single attempt lost its race cannot have changed
  // anything, so skip the read and spend that request on the next volley.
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
  const countRose = confirmable && afterThis > beforeThis;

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
  // The server-side delta is authoritative; the volley's own win count is the
  // fallback for when the reconcile read failed.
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
    // 'needs-fix' means a task of yours is genuinely flagged for rework (worth a
    // rare reminder); plain 'already-held' is just the server re-handing you a
    // task you already have (silent).
    return reworkStatus ? 'needs-fix' : 'already-held';
  }

  if (claimed) {
    const n = Math.max(1, gained);
    // One ledger entry per task actually gained, so the daily cap stays honest
    // when a single volley wins several at once.
    state.claimLog = [...(state.claimLog || []), ...Array.from({ length: n }, () => now.toISOString())].slice(-300);
    await saveState(state);
    const ids = (wins.length ? wins : [res]).map((r) => r.claimedId).filter(Boolean);
    const link = ids.length === 1 ? claimedTaskUrl(ids[0]) : tasksPageUrl(project.id);
    const holding = before.held + n;
    await sendTelegram(
      config,
      `✅ <b>${escapeHtml(project.name)}</b>: auto-claimed ${n === 1 ? 'a task' : n + ' tasks'}.\nToday ${today + n}/${ac.maxClaimsPerDay} · holding ${holding}/${ac.maxConcurrentClaimed}\n${link}`,
    ).catch((e) => log('claim-ok notify failed', String(e)));
    log(
      `autoclaim: claimed ${n} [${ids.map((i) => String(i).slice(0, 8)).join(' ')}] on ${project.name} ` +
        `via ${targeted ? 'claimTask volley of ' + tried : 'claimNextTask'} ` +
        `(this project ${beforeThis} -> ${afterThis})`,
    );
    return 'claimed';
  }

  await saveState(state); // lastClaimAttemptAt already advanced; nothing else changed
  if (!confirmable) {
    // The claim call errored or its response was lost AND we could not re-read
    // the server count. It may or may not have gone through.
    await sendTelegram(
      config,
      `⚠️ <b>${escapeHtml(project.name)}</b>: auto-claim outcome is uncertain (couldn't confirm with the server). Check the portal to see if a task was claimed.\n${tasksPageUrl(project.id)}`,
    ).catch((e) => log('claim-uncertain notify failed', String(e)));
    log(`autoclaim: UNCERTAIN on ${project.name} (HTTP ${res.status}, reconcile failed)`, res.raw || '');
    return `uncertain:${res.status}`;
  }
  // Losing every race is normal during a busy surge and is not a fault worth a
  // Telegram alert every couple of seconds — the availability ping already told
  // the user tasks are up. Log it and move on.
  //
  // A volley that lost races AND caught a stray error is still, honestly, a lost
  // race: one flaky response among six does not outrank five confirmed
  // collisions, and reporting it as a server failure sent a false alarm.
  if (lostTheRace(res) || lostCount > 0) {
    log(
      `autoclaim: lost ${lostCount}/${tried} race(s) on ${project.name} — other fellows claimed those tasks first` +
        (errCount ? ` (plus ${errCount} server error(s))` : ''),
    );
    return 'lost-race';
  }

  // A rate limit is the portal pacing us, not a fault. It carries the wait it
  // wants; record it so the next attempt holds off instead of being refused,
  // and never alarm on it - four of these landed in a single window.
  if (res.status === 429) {
    const waitMs = cooldownMsFrom(res);
    state.claimNextOkAt = now.getTime() + waitMs;
    await saveState(state).catch(() => {});
    log(`autoclaim: rate limited on ${project.name}, holding off ${Math.round(waitMs / 1000)}s`);
    return `retry:429`;
  }

  // 5xx and transport failures are transient, and while the board is hot we come
  // straight back and try again within a couple of seconds. Alarming on those
  // would mean a Telegram message per retry, so log and let the next cycle run.
  if (res.status >= 500 || res.status === 0) {
    log(`autoclaim: transient failure on ${project.name} (HTTP ${res.status}), retrying next cycle`, res.raw || '');
    return `retry:${res.status}`;
  }

  // An empty queue is not a failure. claimNextTask answers with
  // "no_task_available" when there is simply nothing to take, which is the
  // ordinary outcome of a speculative claim fired a moment before the batch
  // lands. Treating it as a failed claim both alarmed the user several times
  // per drop window and, worse, read as a standing refusal that switched the
  // strike path off for the rest of the window — so the one cycle that would
  // have caught the drop never fired.
  if (res.status === 200 && /no_task_available/i.test(String(res.raw || ''))) {
    return 'empty';
  }

  const detail = res.error ? `, ${escapeHtml(String(res.error).slice(0, 120))}` : '';
  await sendTelegram(
    config,
    `⚠️ <b>${escapeHtml(project.name)}</b>: auto-claim did not take (HTTP ${res.status}${detail}) — server didn't confirm a claim and the task count is unchanged. Nothing claimed.\n${tasksPageUrl(project.id)}`,
  ).catch((e) => log('claim-fail notify failed', String(e)));
  log(`autoclaim: no claim on ${project.name} (HTTP ${res.status}, this project ${beforeThis} -> ${afterThis})`, res.raw || '');
  return `no-claim:${res.status}`;
}
