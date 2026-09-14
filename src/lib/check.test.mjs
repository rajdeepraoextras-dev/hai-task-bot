// Integration test for runCheck -> checkProject -> maybeAutoClaim wiring.
// Fakes a Playwright page; no browser, no network.
import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { rm, mkdir, readFile } from 'node:fs/promises';

process.env.HAI_BOT_REQ_LIMIT = '0'; // never throttle the fake page
process.env.HAI_BOT_DATA_DIR = path.join(os.tmpdir(), 'hai-bot-check-test-' + process.pid);

const realFetch = globalThis.fetch;
const sentMessages = [];
globalThis.fetch = async (url, opts, ...rest) => {
  if (String(url).includes('api.telegram.org')) {
    try {
      sentMessages.push(JSON.parse(opts.body).text);
    } catch {
      /* ignore */
    }
    return new Response('{"ok":true}', { status: 200 });
  }
  return realFetch(url, opts, ...rest);
};
const drainMessages = () => sentMessages.splice(0).join('\n---\n');

const { STATE_PATH } = await import('./paths.mjs');
const { runCheck, forceAuthRecheck, strikeClaim, isStandingRefusal } = await import('./check.mjs');

const PID = 'a1d39753-ae51-41df-8c86-2b7e73c6bd6b';

function fakePage({
  authed = true,
  claimable = 0,
  claimableIds = null, // explicit ids for the claimable listing (overrides `claimable` count)
  claimableTaskObjects = null, // raw task objects for the claimable listing (full control of shape)
  hasClaimableOverride = null, // force the boolean independent of the list (the real endpoints disagree)
  claimableStatus = 200, // getClaimableTasks() status
  heldByProject = {},
  heldIdsByProject = {}, // explicit activeIds per project for listClaimedTasksForFellow
  reworkIdsByProject = {}, // held ids whose status is task_needs_fixing / task_fix_in_progress
  heldCountRead = 200, // status for getClaimedCount inside checkProject / maybeAutoClaim
  claimAdds = true,
  claimResult = null, // override the claim mutation response
  profileId = 'profile-1', // what getSelfProfileId returns (null => no targeted claim)
  targetedClaims = [], // records the taskIds passed to task.claimTask
}) {
  const held = { ...heldByProject };
  // Copy the id lists: a successful claim appends to them, exactly as the real
  // server would, so the post-claim reconcile actually sees the count rise.
  // (Copying also stops one test's mutation leaking into the next.)
  const heldIds = Object.fromEntries(Object.entries(heldIdsByProject).map(([k, v]) => [k, [...v]]));
  let url = 'about:blank'; // matches a freshly-created, never-navigated page
  const claimTaskList =
    claimableTaskObjects ||
    (claimableIds
      ? claimableIds.map((id) => ({ id, title: id }))
      : Array.from({ length: claimable }, (_, i) => ({ id: `t${i}`, title: `Task ${i}` })));
  return {
    url: () => url,
    async goto() {
      url = 'https://ai.joinhandshake.com/fellow/projects';
    },
    async waitForLoadState() {},
    async close() {},
    async evaluate(fn, arg) {
      const src = fn.toString();
      // getSelfProfileId also hits profile.getSelf, so match it BEFORE checkAuth.
      if (src.includes('?.profile?.id')) return profileId;
      if (src.includes('profile.getSelf')) return authed ? 'ok' : 'expired';
      if (src.includes('hasClaimableTaskForFellow') || src.includes('getAllClaimableTasksForFellow')) {
        return {
          status: claimableStatus,
          hasClaimable: hasClaimableOverride != null ? hasClaimableOverride : claimTaskList.length > 0,
          tasks: claimTaskList,
          raw: undefined,
        };
      }
      if (src.includes('listClaimedTasksForFellow')) {
        if (heldCountRead !== 200) return { status: heldCountRead, activeCount: null, activeIds: [], raw: 'err' };
        const id = arg.projectId;
        const ids = heldIds[id] || [];
        return {
          status: 200,
          activeCount: heldIds[id] ? ids.length : (held[id] ?? 0),
          activeIds: ids,
          reworkIds: reworkIdsByProject[id] || [],
          raw: undefined,
        };
      }
      if (src.includes('task.claimTask')) {
        targetedClaims.push(arg.taskId);
        if (claimResult) return claimResult;
        if (claimAdds) {
          held[PID] = (held[PID] ?? 0) + 1;
          if (heldIds[PID] && !heldIds[PID].includes(arg.taskId)) heldIds[PID].push(arg.taskId);
        }
        return {
          status: 200, ok: true, targeted: true, serverConfirmed: true,
          claimedId: arg.taskId, claimedTaskStatus: null,
          link: null, error: null, raw: '{}',
        };
      }
      if (src.includes('claimNextTask')) {
        if (claimResult) return claimResult;
        if (claimAdds) held[arg.projectId] = (held[arg.projectId] ?? 0) + 1;
        return {
          status: 200,
          ok: true,
          serverConfirmed: true,
          claimedId: 'claimed-1',
          claimedTaskStatus: 'in_progress',
          link: null,
          error: null,
          raw: '{}',
        };
      }
      throw new Error('unexpected evaluate ' + src.slice(0, 50));
    },
  };
}

const config = (over = {}) => ({
  telegramBotToken: 't',
  telegramChatId: 'c',
  pollIntervalSeconds: 90,
  projects: [{ id: PID, name: 'Project Dynamo' }],
  autoClaim: {
    enabled: true,
    dryRun: false,
    projects: [PID],
    maxClaimsPerDay: 3,
    maxConcurrentClaimed: 10,
    minSecondsBetweenClaims: 120,
    activeHours: null,
    ...over,
  },
});

test.beforeEach(async () => {
  await rm(path.dirname(STATE_PATH), { recursive: true, force: true });
  await mkdir(path.dirname(STATE_PATH), { recursive: true });
  sentMessages.length = 0;
  // The auth verdict is cached for 60s at module scope, which is right in
  // production and poison across tests: one test's healthy session would let
  // the next skip its auth probe entirely.
  forceAuthRecheck();
});
test.after(async () => rm(path.dirname(STATE_PATH), { recursive: true, force: true }));

test('no tasks available: no claim, state saved', async () => {
  const page = fakePage({ claimable: 0 });
  const s = await runCheck(page, config(), true);
  assert.equal(s.authenticated, true);
  assert.equal(s.projects['Project Dynamo'].autoClaim, undefined);
  const persisted = JSON.parse(await readFile(STATE_PATH, 'utf8'));
  assert.deepEqual(persisted.claimLog, []);
});

test('task available + live auto-claim + lock held => claims once', async () => {
  const page = fakePage({ claimable: 1, heldByProject: { [PID]: 2 } });
  const s = await runCheck(page, config(), true);
  assert.equal(s.projects['Project Dynamo'].autoClaim, 'claimed');
  const persisted = JSON.parse(await readFile(STATE_PATH, 'utf8'));
  assert.equal(persisted.claimLog.length, 1);
});

test('task available but NOT lock holder => notify only, no claim', async () => {
  const page = fakePage({ claimable: 1 });
  const s = await runCheck(page, config(), false);
  assert.match(s.projects['Project Dynamo'].autoClaim, /^blocked: another bot instance/);
  const persisted = JSON.parse(await readFile(STATE_PATH, 'utf8'));
  assert.equal(persisted.claimLog.length, 0);
});

test('session expired => no project work, no claim', async () => {
  const page = fakePage({ authed: false, claimable: 5 });
  const s = await runCheck(page, config(), true);
  assert.equal(s.authenticated, 'expired');
  assert.deepEqual(s.projects, {});
});

test('24h cap already hit (persisted ledger) => blocks on next run', async () => {
  const { writeFile } = await import('node:fs/promises');
  const page = fakePage({ claimable: 1, heldByProject: { [PID]: 0 } });
  await runCheck(page, config({ maxClaimsPerDay: 1 }), true); // claims once

  // Age out the spacing window so the next run reaches the daily-cap guard.
  const st = JSON.parse(await readFile(STATE_PATH, 'utf8'));
  st.lastClaimAttemptAt = 1;
  await writeFile(STATE_PATH, JSON.stringify(st));

  const s2 = await runCheck(page, config({ maxClaimsPerDay: 1 }), true);
  assert.match(s2.projects['Project Dynamo'].autoClaim, /24h cap 1\/1/);
  const persisted = JSON.parse(await readFile(STATE_PATH, 'utf8'));
  assert.equal(persisted.claimLog.length, 1, 'still just the one claim');
});

test('reuses the page across cycles without re-navigating when auth stays ok', async () => {
  const page = fakePage({ claimable: 0 });
  let gotoCalls = 0;
  const origGoto = page.goto;
  page.goto = async (...a) => {
    gotoCalls += 1;
    return origGoto(...a);
  };
  await runCheck(page, config(), true); // first call: page is blank, must navigate once
  await runCheck(page, config(), true); // second call: already authed, must NOT navigate again
  await runCheck(page, config(), true);
  assert.equal(gotoCalls, 1, 'only the first cycle should navigate');
});

// stuck task: the only claimable entry is a task you already hold, bounced back
// flagged for rework. The held list reports it under reworkIds, so the pre-check
// recognises it and returns 'needs-fix' WITHOUT firing a claim mutation.
const stuckPage = (over = {}) =>
  fakePage({
    claimableTaskObjects: [{ annotationTaskId: 'stuck-task', title: 'stuck' }],
    heldIdsByProject: { [PID]: ['stuck-task'] },
    reworkIdsByProject: { [PID]: ['stuck-task'] },
    ...over,
  });

test('stuck task (needs a fix): no "available" ping, no claim, one gentle "needs attention" note', async () => {
  const s = await runCheck(stuckPage(), config(), true);
  const msgs = drainMessages();
  assert.equal(s.projects['Project Dynamo'].autoClaim, 'needs-fix');
  assert.doesNotMatch(msgs, /claimable task.*available/i, 'must not say a new task is available');
  assert.doesNotMatch(msgs, /auto-claimed/i, 'must not say it claimed anything');
  assert.match(msgs, /flagged for attention/i, 'sends the gentle needs-fix note once');
  const persisted = JSON.parse(await readFile(STATE_PATH, 'utf8'));
  assert.deepEqual(persisted.claimLog, [], 'nothing counted as a claim');
});

test('stuck task: the "needs attention" note is not repeated every cycle', async () => {
  const page = stuckPage();
  await runCheck(page, config(), true);
  drainMessages();
  await runCheck(page, config(), true);
  await runCheck(page, config(), true);
  assert.equal(drainMessages(), '', 'no further messages within the 12h cooldown');
});

test('plain already-held (server re-hands a task you just claimed, normal status): silent, no nag', async () => {
  const page = fakePage({
    claimableTaskObjects: [{ taskId: 'held-1', title: 'x' }],
    heldIdsByProject: { [PID]: ['held-1'] },
    claimResult: {
      status: 200, ok: true, serverConfirmed: true,
      claimedId: 'held-1', claimedTaskStatus: 'in_progress',
      link: null, error: null, raw: '{}',
    },
  });
  const s = await runCheck(page, config(), true);
  assert.equal(s.projects['Project Dynamo'].autoClaim, 'already-held');
  assert.equal(drainMessages(), '', 'no telegram at all for a plain re-hand');
});

test('genuinely new task alongside a held one, auto-claim LIVE: claims it, one ✅ message, no redundant "available" ping', async () => {
  const page = fakePage({
    claimableIds: ['stuck-task', 'fresh-task'],
    heldIdsByProject: { [PID]: ['stuck-task'] },
  });
  const s = await runCheck(page, config(), true);
  const msgs = drainMessages();
  assert.equal(s.projects['Project Dynamo'].autoClaim, 'claimed');
  assert.match(msgs, /auto-claimed a task/i, 'the ✅ message is the notification');
  assert.doesNotMatch(msgs, /claimable task.*available/i, 'no separate availability ping when it claimed');
});

test('genuinely new task alongside a held one, NOTIFY-ONLY: pings only the new one', async () => {
  const page = fakePage({
    claimableIds: ['stuck-task', 'fresh-task'],
    heldIdsByProject: { [PID]: ['stuck-task'] },
  });
  const s = await runCheck(page, config({ enabled: false }), true);
  const msgs = drainMessages();
  assert.equal(s.projects['Project Dynamo'].autoClaim, 'disabled');
  assert.match(msgs, /1 claimable task available/i);
  assert.match(msgs, /fresh-task/);
  assert.doesNotMatch(msgs, /stuck-task/, 'the held task is not presented as available');
});

test('regression 2026-09-06: a bounced task in the claimable list under the annotationTaskId key is recognised as held, not pinged as available', async () => {
  // getAllClaimableTasksForFellow returns the task under annotationTaskId rather
  // than id. taskKey() must read that key, otherwise the local filter keeps the
  // task as "new" and the user gets a false "1 new task available" ping.
  const page = fakePage({
    claimableTaskObjects: [{ annotationTaskId: '6548fb00', title: 'stuck' }],
    heldIdsByProject: { [PID]: ['6548fb00'] },
    reworkIdsByProject: { [PID]: ['6548fb00'] },
  });
  const s = await runCheck(page, config(), true);
  const msgs = drainMessages();
  assert.equal(s.projects['Project Dynamo'].autoClaim, 'needs-fix');
  assert.doesNotMatch(msgs, /claimable task.*available/i, 'no false "1 new task available" ping');
  assert.doesNotMatch(msgs, /auto-claimed/i);
  assert.match(msgs, /flagged for attention/i);
  const persisted = JSON.parse(await readFile(STATE_PATH, 'utf8'));
  assert.deepEqual(persisted.claimLog, []);
});

test('an empty claimable list does nothing — no claim path, no notification', async () => {
  const page = fakePage({ claimableTaskObjects: [] });
  const s = await runCheck(page, config(), true);
  assert.equal(s.projects['Project Dynamo'].autoClaim, undefined, 'auto-claim not even invoked');
  assert.equal(drainMessages(), '');
});

test('held-count read fails during a claimable cycle => suppress the availability ping (no R3 regression)', async () => {
  const page = fakePage({
    claimableIds: ['6548fb00'],
    heldCountRead: 503, // getClaimedCount can't resolve
  });
  const s = await runCheck(page, config(), true);
  const msgs = drainMessages();
  assert.equal(s.projects['Project Dynamo'].heldUnknown, true);
  assert.equal(s.projects['Project Dynamo'].notified, false);
  assert.doesNotMatch(msgs, /claimable task.*available/i, 'no availability ping when we cannot classify the task');
  // auto-claim still runs; sumHeld also fails closed -> claimed-count-unavailable
  assert.equal(s.projects['Project Dynamo'].autoClaim, 'claimed-count-unavailable');
});

test('429 rate limit => runCheck reports a backoff, no crash', async () => {
  const page = fakePage({ claimableStatus: 429 });
  const s = await runCheck(page, config(), true);
  assert.ok(s.rateLimitedForSec >= 15, 'a backoff is surfaced for watch.mjs to honour');
  assert.match(String(s.projects['Project Dynamo']), /error 429/);
});

// --- 2026-09-10 incident -------------------------------------------------
// 50 tasks were claimable for 56 minutes with 5 slots free. Every claim went
// through task.claimNextTask, which answers "your next task" with one of your
// own rework tasks and never reaches the open queue: 311 attempts, 1 claim.
// And because the verdict came back 'needs-fix', checkProject suppressed the
// "tasks available" ping too, so the user was told nothing at all.

const U = (n) => `${String(n).padStart(8, '0')}-1111-4222-8333-444444444444`;
const HELD_REWORK = [U(1), U(2)];
const FRESH = [U(10), U(11)];

test('incident: with every held task in rework, a genuinely new task is claimed by id via task.claimTask', async () => {
  const targetedClaims = [];
  const page = fakePage({
    claimableIds: FRESH,
    heldIdsByProject: { [PID]: HELD_REWORK },
    reworkIdsByProject: { [PID]: HELD_REWORK },
    targetedClaims,
  });
  const s = await runCheck(page, config(), true);
  assert.equal(s.projects['Project Dynamo'].autoClaim, 'claimed');
  assert.ok(targetedClaims.length >= 1, 'claimed by id, not via "next"');
  for (const id of targetedClaims) assert.ok(FRESH.includes(id), 'every target was a genuinely new task');
  const persisted = JSON.parse(await readFile(STATE_PATH, 'utf8'));
  // The volley can win more than one, and the ledger must record each win so the
  // daily cap stays honest.
  assert.equal(persisted.claimLog.length, targetedClaims.length, 'one ledger entry per task won');
});

test('incident: a task we already hold is never chosen as the claim target', async () => {
  const targetedClaims = [];
  const page = fakePage({
    claimableIds: [...HELD_REWORK, ...FRESH], // held ones listed first on purpose
    heldIdsByProject: { [PID]: HELD_REWORK },
    reworkIdsByProject: { [PID]: HELD_REWORK },
    targetedClaims,
  });
  await runCheck(page, config(), true);
  assert.ok(targetedClaims.length >= 1, 'claimed something');
  for (const id of targetedClaims) assert.ok(FRESH.includes(id), 'took only fresh tasks');
  for (const h of HELD_REWORK) assert.ok(!targetedClaims.includes(h), 'never targets a held task');
});

test('volley: is bounded by free concurrent slots, not by how many tasks are listed', async () => {
  const many = Array.from({ length: 12 }, (_, i) => U(200 + i));
  const targetedClaims = [];
  const page = fakePage({
    claimableIds: many,
    // 8 of 10 slots already used -> at most 2 may be taken
    heldByProject: { [PID]: 8 },
    targetedClaims,
  });
  await runCheck(page, config({ maxConcurrentClaimed: 10, maxClaimsPerDay: 50 }), true);
  assert.ok(targetedClaims.length <= 2, 'never fires more claims than there are free slots, got ' + targetedClaims.length);
  assert.ok(targetedClaims.length >= 1, 'but does use the slots it has');
});

test('volley: is bounded by remaining daily headroom', async () => {
  const many = Array.from({ length: 12 }, (_, i) => U(300 + i));
  const targetedClaims = [];
  const page = fakePage({ claimableIds: many, heldByProject: { [PID]: 0 }, targetedClaims });
  await runCheck(page, config({ maxConcurrentClaimed: 10, maxClaimsPerDay: 2 }), true);
  assert.ok(targetedClaims.length <= 2, 'respects the daily cap, got ' + targetedClaims.length);
});

test('incident: a needs-fix verdict no longer silences the "tasks available" ping', async () => {
  // Fallback path (no claimerId), so claimNextTask runs and re-hands a rework
  // task. New tasks ARE queued, so the user must still be told.
  const page = fakePage({
    claimableIds: FRESH,
    heldIdsByProject: { [PID]: HELD_REWORK },
    reworkIdsByProject: { [PID]: HELD_REWORK },
    profileId: null,
    claimResult: {
      status: 200, ok: true, serverConfirmed: true,
      claimedId: HELD_REWORK[0], claimedTaskStatus: 'task_fix_in_progress',
      link: null, error: null, raw: '{"status":"claimed"}',
    },
  });
  const s = await runCheck(page, config(), true);
  const msgs = drainMessages();
  assert.equal(s.projects['Project Dynamo'].autoClaim, 'needs-fix');
  assert.match(msgs, /claimable task.*available/i, 'availability ping must NOT be suppressed');
  const persisted = JSON.parse(await readFile(STATE_PATH, 'utf8'));
  assert.deepEqual(persisted.claimLog, [], 'and nothing is counted as claimed');
});

test('non-uuid claimable keys fall back to claimNextTask rather than claiming garbage', async () => {
  const targetedClaims = [];
  const page = fakePage({
    claimableTaskObjects: [{ title: 'no id at all' }],
    heldIdsByProject: { [PID]: [] },
    targetedClaims,
  });
  await runCheck(page, config(), true);
  assert.deepEqual(targetedClaims, [], 'task.claimTask never called with a non-id key');
});

// --- 2026-09-10 evening: losing claim races -------------------------------
// 50 tasks were listed and the bot got 1 of 5 attempts. Every failure was
// HTTP 409 "Task X already has an active claim by profile Y" -- another fellow
// claimed it in the gap between our poll and our claim. The bot gave up for the
// whole 10s cycle after ONE collision, and always targeted the head of a list
// that every fellow sees in the same order.

const CONFLICT = (taskId) => ({
  status: 409, ok: false, targeted: true, serverConfirmed: false,
  claimedId: null, claimedTaskStatus: null, link: null,
  error: 'Task ' + taskId + ' already has an active claim by profile other-fellow',
  raw: '{"error":{"json":{"data":{"code":"CONFLICT","httpStatus":409}}}}',
});

function racePage({ winOnAttempt = 0, ids = FRESH, held = [] } = {}) {
  // winOnAttempt 0 => every attempt collides.
  const targetedClaims = [];
  let n = 0;
  const page = fakePage({ claimableIds: ids, heldIdsByProject: { [PID]: held }, targetedClaims });
  const inner = page.evaluate.bind(page);
  page.evaluate = async (fn, arg) => {
    if (fn.toString().includes('task.claimTask')) {
      n += 1;
      targetedClaims.push(arg.taskId);
      if (winOnAttempt && n >= winOnAttempt) {
        return { status: 200, ok: true, targeted: true, serverConfirmed: true,
          claimedId: arg.taskId, claimedTaskStatus: null, link: null, error: null, raw: '{}' };
      }
      return CONFLICT(arg.taskId);
    }
    return inner(fn, arg);
  };
  return { page, targetedClaims };
}

const MANY = Array.from({ length: 12 }, (_, i) => U(100 + i));

test('race: a 409 moves on to the next task instead of wasting the whole cycle', async () => {
  const { page, targetedClaims } = racePage({ winOnAttempt: 3, ids: MANY });
  const s = await runCheck(page, config(), true);
  assert.equal(s.projects['Project Dynamo'].autoClaim, 'claimed');
  assert.ok(targetedClaims.length >= 3, 'tried several different tasks in one cycle');
  assert.equal(new Set(targetedClaims).size, targetedClaims.length, 'never re-attempts the same task');
  // It no longer stops at the first win: with free slots and a full board,
  // filling them is the whole point of the day's allowance. Still bounded by
  // the per-cycle attempt budget.
  assert.ok(targetedClaims.length <= 12, 'bounded by the per-cycle budget (got ' + targetedClaims.length + ')');
});

test('race: never wins more tasks than there is room to keep', async () => {
  // The ceiling that matters. Each claimed task carries a completion deadline,
  // so winning past the configured room would hand the user work they are not
  // allowed to hold and cannot finish.
  const { page } = racePage({ winOnAttempt: 1, ids: MANY }); // every attempt wins
  await runCheck(page, config({ maxConcurrentClaimed: 2 }), true);
  const persisted = JSON.parse(await readFile(STATE_PATH, 'utf8'));
  assert.ok(
    persisted.claimLog.length <= 2,
    'claimed ' + persisted.claimLog.length + ' with room for 2',
  );
});

test('race: losing every attempt reports lost-race, claims nothing, sends no alarm', async () => {
  const { page, targetedClaims } = racePage({ winOnAttempt: 0, ids: MANY });
  const s = await runCheck(page, config(), true);
  const msgs = drainMessages();
  assert.equal(s.projects['Project Dynamo'].autoClaim, 'lost-race');
  // multi-volley now keeps going after a lost volley, up to the per-cycle budget
  assert.ok(targetedClaims.length > 1 && targetedClaims.length <= 12, 'retries, but bounded (got ' + targetedClaims.length + ')');
  assert.doesNotMatch(msgs, /did not take/i, 'a lost race is not an error worth alerting on');
  assert.doesNotMatch(msgs, /auto-claimed/i);
  const persisted = JSON.parse(await readFile(STATE_PATH, 'utf8'));
  assert.deepEqual(persisted.claimLog, [], 'nothing counted as claimed');
});

test('race: candidates are not always taken in list order', async () => {
  // Every fellow sees the same ordering, so a deterministic pick guarantees
  // collisions. Over many runs the first target must vary.
  const first = new Set();
  for (let i = 0; i < 25; i++) {
    await rm(path.dirname(STATE_PATH), { recursive: true, force: true });
    await mkdir(path.dirname(STATE_PATH), { recursive: true });
    const { page, targetedClaims } = racePage({ winOnAttempt: 1, ids: MANY });
    await runCheck(page, config(), true);
    first.add(targetedClaims[0]);
  }
  assert.ok(first.size > 1, 'first pick is randomised, got ' + first.size + ' distinct');
});

// --- held-task timing -----------------------------------------------------
// The portal never says when YOU claimed a task ($related.taskAssignments lists
// previous attempters, not you), so the bot times tasks from the first poll
// that saw them held. A task already held when tracking begins must NOT be
// reported as "just claimed".

function heldDetailPage(tasks, over = {}) {
  const page = fakePage({ claimableTaskObjects: [], heldIdsByProject: { [PID]: tasks.map((t) => t.id) }, ...over });
  const inner = page.evaluate.bind(page);
  page.evaluate = async (fn, arg) => {
    if (fn.toString().includes('listClaimedTasksForFellow')) {
      return { status: 200, activeCount: tasks.length, activeIds: tasks.map((t) => t.id),
        reworkIds: tasks.filter((t) => /fix|needs/i.test(t.status || '')).map((t) => t.id),
        tasks, raw: undefined };
    }
    return inner(fn, arg);
  };
  return page;
}

const OLD_ISO = new Date(Date.now() - 5 * 3600 * 1000).toISOString();

// With nothing claimable the held list is only re-read every 60s, so push the
// last-read stamp back to force the next poll to refresh it.
async function ageHeldRead() {
  const { writeFile } = await import('node:fs/promises');
  const st = JSON.parse(await readFile(STATE_PATH, 'utf8'));
  if (st.projects?.[PID]?.held) st.projects[PID].held.at = 1;
  await writeFile(STATE_PATH, JSON.stringify(st));
}

test('held timing: a task already held at startup is dated from updatedAt, not "now"', async () => {
  const tasks = [{ id: U(1), status: 'task_in_progress', buildStatus: 'passing',
    updatedAt: OLD_ISO, stageName: 'Attempt', timeLimitSec: 36000 }];
  const page = heldDetailPage(tasks);
  await runCheck(page, config(), true);           // first ever snapshot
  await runCheck(page, config(), true);           // and again
  const st = JSON.parse(await readFile(STATE_PATH, 'utf8'));
  const row = st.projects[PID].held.tasks[0];
  assert.equal(row.seenExact, false, 'must be flagged as an estimate');
  const heldHours = (Date.now() - row.firstSeenAt) / 3600000;
  assert.ok(heldHours > 4.5 && heldHours < 5.5, 'dated ~5h ago from updatedAt, got ' + heldHours.toFixed(2) + 'h');
});

test('held timing: a task that appears while watching is dated exactly and is stable', async () => {
  const a = { id: U(1), status: 'task_in_progress', buildStatus: 'passing', updatedAt: OLD_ISO, timeLimitSec: 36000 };
  const b = { id: U(2), status: 'task_in_progress', buildStatus: 'failing', updatedAt: OLD_ISO, timeLimitSec: 36000 };
  await runCheck(heldDetailPage([a]), config(), true);      // baseline: only a
  await ageHeldRead();
  await runCheck(heldDetailPage([a, b]), config(), true);   // b arrives now
  let st = JSON.parse(await readFile(STATE_PATH, 'utf8'));
  const rowB = st.projects[PID].held.tasks.find((t) => t.id === b.id);
  assert.equal(rowB.seenExact, true, 'we watched it arrive, so the time is exact');
  assert.ok(Date.now() - rowB.firstSeenAt < 5000, 'dated now');
  const firstSeen = rowB.firstSeenAt;

  await ageHeldRead();
  await runCheck(heldDetailPage([a, b]), config(), true);   // later polls must not reset it
  st = JSON.parse(await readFile(STATE_PATH, 'utf8'));
  assert.equal(st.projects[PID].held.tasks.find((t) => t.id === b.id).firstSeenAt, firstSeen, 'timestamp is stable');
});

test('held timing: per-task status, build and time limit survive into state', async () => {
  const tasks = [{ id: U(3), status: 'task_fix_in_progress', buildStatus: 'failing',
    updatedAt: OLD_ISO, stageName: 'Attempt', timeLimitSec: 36000 }];
  await runCheck(heldDetailPage(tasks), config(), true);
  const st = JSON.parse(await readFile(STATE_PATH, 'utf8'));
  const row = st.projects[PID].held.tasks[0];
  assert.equal(row.status, 'task_fix_in_progress');
  assert.equal(row.buildStatus, 'failing');
  assert.equal(row.timeLimitSec, 36000);
  assert.deepEqual(st.projects[PID].held.reworkIds, [U(3)], 'rework detected from status');
});

// --- request budget economy ----------------------------------------------
// The portal allows ~60 requests/minute. During a surge the loop runs many times
// a minute, so every request spent on bookkeeping is one not spent on a claim.

function countingPage(opts) {
  const calls = { list: 0, held: 0, claim: 0 };
  const page = fakePage(opts);
  const inner = page.evaluate.bind(page);
  page.evaluate = async (fn, arg) => {
    const src = fn.toString();
    if (src.includes('getAllClaimableTasksForFellow')) calls.list += 1;
    else if (src.includes('listClaimedTasksForFellow')) calls.held += 1;
    else if (src.includes('task.claimTask')) calls.claim += 1;
    return inner(fn, arg);
  };
  return { page, calls };
}

test('economy: a volley that loses every race does not spend a request reconciling', async () => {
  const ids = Array.from({ length: 8 }, (_, i) => U(400 + i));
  const { page, calls } = countingPage({ claimableIds: ids, heldByProject: { [PID]: 0 } });
  const inner = page.evaluate.bind(page);
  page.evaluate = async (fn, arg) => {
    if (fn.toString().includes('task.claimTask')) {
      return { status: 409, ok: false, serverConfirmed: false, claimedId: null,
        claimedTaskStatus: null, link: null, error: 'already has an active claim', raw: '' };
    }
    return inner(fn, arg);
  };
  const s = await runCheck(page, config({ maxClaimsPerDay: 50 }), true);
  assert.equal(s.projects['Project Dynamo'].autoClaim, 'lost-race');
  assert.equal(calls.held, 1, 'read the held list once, and did NOT re-read it to confirm nothing happened');
});

test('economy: a hot cycle reuses a recent held snapshot instead of re-reading it', async () => {
  const ids = Array.from({ length: 8 }, (_, i) => U(500 + i));
  const { page, calls } = countingPage({ claimableIds: ids, heldByProject: { [PID]: 9 } });
  await runCheck(page, config({ maxClaimsPerDay: 50 }), true);
  const afterFirst = calls.held;
  await runCheck(page, config({ maxClaimsPerDay: 50 }), true);
  await runCheck(page, config({ maxClaimsPerDay: 50 }), true);
  assert.equal(calls.held, afterFirst, 'the next two cycles reused the snapshot, spending nothing on it');
});

// --- 2026-09-12: a stray 500 inside a volley ------------------------------
// Live log: "volley of 6 - 0 won, 5 lost to other fellows" immediately followed
// by "no claim (HTTP 500)". One flaky response outranked five confirmed
// collisions and sent the user a false "auto-claim did not take" alarm.

const SERVER_ERR = {
  status: 500, ok: false, serverConfirmed: false, claimedId: null,
  claimedTaskStatus: null, link: null, error: 'Internal server error', raw: '{}',
};
const RACE_LOST = {
  status: 409, ok: false, serverConfirmed: false, claimedId: null,
  claimedTaskStatus: null, link: null, error: 'already has an active claim', raw: '',
};

function volleyPage(responses) {
  const ids = Array.from({ length: 8 }, (_, i) => U(600 + i));
  const page = fakePage({ claimableIds: ids, heldByProject: { [PID]: 0 } });
  const inner = page.evaluate.bind(page);
  let i = 0;
  page.evaluate = async (fn, arg) => {
    if (fn.toString().includes('task.claimTask')) return responses[i++ % responses.length];
    return inner(fn, arg);
  };
  return page;
}

test('a 500 among lost races is reported as a lost race, not a server failure', async () => {
  // five collisions and one 500, exactly the shape seen in production
  const page = volleyPage([RACE_LOST, RACE_LOST, RACE_LOST, RACE_LOST, RACE_LOST, SERVER_ERR]);
  const s = await runCheck(page, config({ maxClaimsPerDay: 50 }), true);
  const msgs = drainMessages();
  assert.equal(s.projects['Project Dynamo'].autoClaim, 'lost-race');
  assert.doesNotMatch(msgs, /did not take/i, 'must NOT alarm: losing races is normal contention');
});

test('a volley of pure server errors retries quietly instead of alarming', async () => {
  const page = volleyPage([SERVER_ERR]);
  const s = await runCheck(page, config({ maxClaimsPerDay: 50 }), true);
  const msgs = drainMessages();
  assert.match(s.projects['Project Dynamo'].autoClaim, /^retry:500$/);
  assert.doesNotMatch(msgs, /did not take/i, 'transient 5xx must not fire a Telegram per retry');
  const persisted = JSON.parse(await readFile(STATE_PATH, 'utf8'));
  assert.deepEqual(persisted.claimLog, [], 'nothing counted as claimed');
});

test('a genuine non-transient failure still alarms', async () => {
  const bad = { status: 400, ok: false, serverConfirmed: false, claimedId: null,
    claimedTaskStatus: null, link: null, error: 'Bad Request', raw: '{}' };
  const page = volleyPage([bad]);
  const s = await runCheck(page, config({ maxClaimsPerDay: 50 }), true);
  assert.equal(s.projects['Project Dynamo'].autoClaim, 'no-claim:400');
  assert.match(drainMessages(), /did not take/i, 'a real 4xx is still worth telling the user about');
});

// --- the dashboard on/off switch -----------------------------------------

const { readPause, setPause } = await import('./pause.mjs');
const PAUSE_FILE = path.join(path.dirname(STATE_PATH), 'pause.json');

test('switch OFF: tasks are available but nothing is claimed, and no claim request is sent', async () => {
  await setPause(true);
  try {
    const { page, calls } = countingPage({ claimableIds: FRESH, heldByProject: { [PID]: 0 } });
    const s = await runCheck(page, config(), true);
    assert.equal(s.projects['Project Dynamo'].autoClaim, 'paused');
    assert.equal(calls.claim, 0, 'a paused bot must not spend requests on claiming');
    assert.equal(s.hot, undefined, 'paused is not "hot" — no point racing for something we will not take');
    const persisted = JSON.parse(await readFile(STATE_PATH, 'utf8'));
    assert.deepEqual(persisted.claimLog, []);
  } finally {
    await setPause(false);
  }
});

test('switch ON again: claiming resumes', async () => {
  await setPause(true);
  await setPause(false);
  const { page, calls } = countingPage({ claimableIds: FRESH, heldByProject: { [PID]: 0 } });
  const s = await runCheck(page, config(), true);
  assert.equal(s.projects['Project Dynamo'].autoClaim, 'claimed');
  assert.ok(calls.claim > 0);
});

test('switch state survives a restart (it is on disk, not in memory)', async () => {
  await setPause(true);
  try {
    assert.equal((await readPause()).paused, true);
    const raw = JSON.parse(await readFile(PAUSE_FILE, 'utf8'));
    assert.equal(raw.paused, true);
    assert.ok(raw.since > 0, 'records when it was switched off');
  } finally {
    await setPause(false);
  }
});

test('a corrupt switch file fails OPEN — an unreadable toggle must not wedge the bot off', async () => {
  const { writeFile } = await import('node:fs/promises');
  await writeFile(PAUSE_FILE, 'not json at all');
  assert.equal((await readPause()).paused, false, 'garbage means keep working, never silently stay off');
  const page = fakePage({ claimableIds: FRESH, heldByProject: { [PID]: 0 } });
  const s = await runCheck(page, config(), true);
  assert.equal(s.projects['Project Dynamo'].autoClaim, 'claimed');
});

// --- speed: cost per idle cycle ------------------------------------------
// Detection latency is what loses races, and how fast we can poll is bounded by
// how many requests an idle cycle costs. checkAuth used to fire a
// profile.getSelf EVERY cycle, doubling that cost for no benefit: a session
// does not expire between one poll and the next.

test('idle cycles stop re-probing auth every time', async () => {
  let authProbes = 0;
  const page = fakePage({ claimable: 0 });
  const inner = page.evaluate.bind(page);
  page.evaluate = async (fn, arg) => {
    const src = fn.toString();
    if (src.includes('profile.getSelf') && !src.includes('?.profile?.id')) authProbes += 1;
    return inner(fn, arg);
  };
  for (let i = 0; i < 6; i++) await runCheck(page, config(), true);
  assert.equal(authProbes, 1, 'six idle cycles should cost ONE auth probe, not six');
});

test('a 401 on a real call invalidates the cached auth verdict', async () => {
  let authProbes = 0;
  const page = fakePage({ claimable: 0, claimableStatus: 401 });
  const inner = page.evaluate.bind(page);
  page.evaluate = async (fn, arg) => {
    const src = fn.toString();
    if (src.includes('profile.getSelf') && !src.includes('?.profile?.id')) authProbes += 1;
    return inner(fn, arg);
  };
  await runCheck(page, config(), true);
  await runCheck(page, config(), true);
  assert.ok(authProbes >= 2, 'a 401 must force a fresh probe rather than trusting the cache');
});

test('volley: a total loss immediately tries MORE tasks from the same list', async () => {
  const many = Array.from({ length: 20 }, (_, i) => U(700 + i));
  const page = fakePage({ claimableIds: many, heldByProject: { [PID]: 0 } });
  const inner = page.evaluate.bind(page);
  let claims = 0;
  let lists = 0;
  page.evaluate = async (fn, arg) => {
    const src = fn.toString();
    if (src.includes('getAllClaimableTasksForFellow')) lists += 1;
    if (src.includes('task.claimTask')) {
      claims += 1;
      return { status: 409, ok: false, serverConfirmed: false, claimedId: null,
        claimedTaskStatus: null, link: null, error: 'already has an active claim', raw: '' };
    }
    return inner(fn, arg);
  };
  const s = await runCheck(page, config({ maxClaimsPerDay: 50 }), true);
  assert.equal(s.projects['Project Dynamo'].autoClaim, 'lost-race');
  assert.ok(claims > 6, 'should fire a second volley after losing the first, got ' + claims);
  assert.ok(claims <= 12, 'but stay inside the per-cycle attempt budget, got ' + claims);
  assert.equal(lists, 1, 'and do it WITHOUT paying for another task listing');
});

test('armed cycles pre-warm the held snapshot against an empty board', async () => {
  // The 17:00 loss: when a batch lands the held-snapshot TTL tightens, so a
  // stale snapshot forces a blocking getClaimedCount between seeing the tasks
  // and claiming them. Refreshing it early, while the board is still empty,
  // moves that round trip off the critical path.
  //
  // 30s is the discriminating age: inside the 60s idle TTL, outside the 10s
  // armed one, so only the armed cycle should re-read.
  const { loadState, saveState } = await import('./state.mjs');
  let heldReads = 0;
  const base = fakePage({ claimable: 0, heldByProject: { [PID]: 1 }, heldIdsByProject: { [PID]: ['h1'] } });
  const page = {
    ...base,
    async evaluate(fn, arg) {
      if (fn.toString().includes('listClaimedTasksForFellow')) heldReads += 1;
      return base.evaluate(fn, arg);
    },
  };

  const ageSnapshot = async () => {
    const st = await loadState();
    st.projects[PID].held.at = Date.now() - 30_000;
    await saveState(st);
  };

  await runCheck(page, config(), true, { armed: false }); // establishes a snapshot
  await ageSnapshot();

  const before = heldReads;
  await runCheck(page, config(), true, { armed: false });
  assert.equal(heldReads, before, 'a 30s-old snapshot is still fresh enough for an idle cycle');

  await ageSnapshot();
  await runCheck(page, config(), true, { armed: true });
  assert.equal(heldReads, before + 1, 'an armed cycle should warm the held snapshot');
});

/** Config with blind claiming opted in — it is off by default in production. */
const blindCfg = (over) => {
  const c = config(over);
  c.autoClaim.blindClaim = true;
  return c;
};

test('strikeClaim refuses to fire while a rework task is held', async () => {
  // The claimNextTask trap: with a task flagged for rework, the server answers
  // every untargeted claim with THAT task forever, which once turned 50
  // available tasks into 310 re-affirmations and one claim. Blind claiming must
  // refuse outright rather than burn the drop window on it.
  let claimNextCalls = 0;
  const base = fakePage({
    claimable: 0,
    heldByProject: { [PID]: 1 },
    heldIdsByProject: { [PID]: ['h1'] },
    reworkIdsByProject: { [PID]: ['h1'] },
  });
  const page = {
    ...base,
    async evaluate(fn, arg) {
      if (fn.toString().includes('claimNextTask')) claimNextCalls += 1;
      return base.evaluate(fn, arg);
    },
  };

  const verdict = await strikeClaim(page, blindCfg(), true);
  // The guard lives in maybeAutoClaim, so the mutation is never sent. The
  // verdict surfaces as a retryable miss rather than a standing refusal,
  // because a rework task can be submitted mid-window and the guard costs no
  // request to re-run.
  assert.equal(claimNextCalls, 0, 'must not call claimNextTask while holding rework');
  assert.equal(isStandingRefusal(verdict), false, 'must stay retryable');
});

test('strikeClaim fires claimNextTask when nothing is held for rework', async () => {
  let claimNextCalls = 0;
  const base = fakePage({ claimable: 0, heldByProject: { [PID]: 1 }, heldIdsByProject: { [PID]: ['h1'] } });
  const page = {
    ...base,
    async evaluate(fn, arg) {
      if (fn.toString().includes('claimNextTask')) claimNextCalls += 1;
      return base.evaluate(fn, arg);
    },
  };

  await strikeClaim(page, blindCfg(), true);
  assert.equal(claimNextCalls, 1, 'should claim blind without reading the board');
});

test('strikeClaim does not read the claimable listing at all', async () => {
  // The whole point: the listing is stale, so the strike path must not spend a
  // request on it or wait for it.
  let listReads = 0;
  const base = fakePage({ claimable: 3, heldByProject: { [PID]: 0 }, heldIdsByProject: { [PID]: [] } });
  const page = {
    ...base,
    async evaluate(fn, arg) {
      const src = fn.toString();
      if (src.includes('getAllClaimableTasksForFellow') || src.includes('hasClaimableTaskForFellow')) listReads += 1;
      return base.evaluate(fn, arg);
    },
  };

  await strikeClaim(page, blindCfg(), true);
  assert.equal(listReads, 0, 'strike path must not read the stale claimable listing');
});

test('strikeClaim never claims without the lock', async () => {
  let claimNextCalls = 0;
  const base = fakePage({ claimable: 0, heldByProject: { [PID]: 0 }, heldIdsByProject: { [PID]: [] } });
  const page = {
    ...base,
    async evaluate(fn, arg) {
      if (fn.toString().includes('claimNextTask')) claimNextCalls += 1;
      return base.evaluate(fn, arg);
    },
  };
  await strikeClaim(page, blindCfg(), false);
  assert.equal(claimNextCalls, 0, 'a process without the claim lock must not claim');
});

test('an empty queue leaves the rest of the strike window available', () => {
  // The 09:10 failure: the first strike fired 4s before the batch landed, got
  // "no_task_available", and that was read as a standing refusal — so striking
  // was off when the five tasks actually arrived, and the slow path lost 5/5.
  assert.equal(isStandingRefusal('empty'), false);
  assert.equal(isStandingRefusal('no-claim:200'), false);
  assert.equal(isStandingRefusal('spacing 0s/1s'), false);
  assert.equal(isStandingRefusal('retry:503'), false);
  assert.equal(isStandingRefusal('lost-race'), false);
});

test('only states a human must change end the window', () => {
  assert.equal(isStandingRefusal('paused'), true);
  assert.equal(isStandingRefusal('disabled'), true);
  assert.equal(isStandingRefusal('not-configured'), true);
  assert.equal(isStandingRefusal('dry-run'), true);
  assert.equal(isStandingRefusal('state-unreadable'), true);
});

test('a cap that can expire mid-window does NOT end the window', () => {
  // The 12:30 loss: the strike ran three seconds before the 24h cap expired,
  // and treating "next slot in 0.0h" as final switched striking off. The slot
  // then freed, two tasks landed, and only the slow path was left to lose them.
  // These guards cost no request, so retrying them is free.
  assert.equal(isStandingRefusal('blocked: 24h cap 10/10, next slot in 0.0h'), false);
  assert.equal(isStandingRefusal('blocked: holding 10/10'), false);
  assert.equal(isStandingRefusal('no-claim:rework-would-trap'), false);
  assert.equal(isStandingRefusal('no-claim:all-listed-are-dead'), false);
});

test('an unrecognised verdict retries rather than disabling the fast path', () => {
  // Allowlist, not denylist: a verdict nobody anticipated must not be able to
  // switch striking off for a whole window.
  assert.equal(isStandingRefusal('something-new-from-the-portal'), false);
  assert.equal(isStandingRefusal(undefined), false);
});

test('strikeClaim reports an empty queue as a retryable miss', async () => {
  const base = fakePage({ claimable: 0, heldByProject: { [PID]: 0 }, heldIdsByProject: { [PID]: [] } });
  const page = {
    ...base,
    async evaluate(fn, arg) {
      if (fn.toString().includes('claimNextTask')) {
        return {
          status: 200, ok: true, serverConfirmed: false, claimedId: null,
          claimedTaskStatus: null, link: null, error: null,
          raw: '[{"result":{"data":{"json":{"status":"no_task_available","task":null}}}}]',
        };
      }
      return base.evaluate(fn, arg);
    },
  };
  const verdict = await strikeClaim(page, blindCfg(), true);
  assert.equal(isStandingRefusal(verdict), false, `"${verdict}" must not end the window`);
});

test('blind claiming is off unless explicitly enabled', async () => {
  // The bot's best day used targeted claims only. Blind claiming must not fire
  // just because it exists, and must never spend the once-a-minute cooldown
  // without being asked for.
  let claimNextCalls = 0;
  const base = fakePage({ claimable: 0, heldByProject: { [PID]: 0 }, heldIdsByProject: { [PID]: [] } });
  const page = {
    ...base,
    async evaluate(fn, arg) {
      if (fn.toString().includes('claimNextTask')) claimNextCalls += 1;
      return base.evaluate(fn, arg);
    },
  };

  const verdict = await strikeClaim(page, config(), true); // config() has no blindClaim
  assert.equal(verdict, 'disabled');
  assert.equal(claimNextCalls, 0, 'must not touch claimNextTask when not enabled');
});

test('blind claiming still works when explicitly turned on', async () => {
  // The switch has to be real in both directions, or "off by default" is just
  // a dead code path nobody can verify.
  let claimNextCalls = 0;
  const base = fakePage({ claimable: 0, heldByProject: { [PID]: 0 }, heldIdsByProject: { [PID]: [] } });
  const page = {
    ...base,
    async evaluate(fn, arg) {
      if (fn.toString().includes('claimNextTask')) claimNextCalls += 1;
      return base.evaluate(fn, arg);
    },
  };
  const cfg = config();
  cfg.autoClaim.blindClaim = true;
  await strikeClaim(page, cfg, true);
  assert.equal(claimNextCalls, 1, 'enabling it should fire exactly one call');
});
