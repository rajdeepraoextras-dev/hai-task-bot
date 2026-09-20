// A task the portal has already called taken must not be attacked again.
//
// The claimable listing lags reality by seconds. On the 09:40 drop of
// 2026-09-16 the bot posted at the same task four times over five seconds — it
// was gone after the first — because nothing remembered the answer. Wasted
// posts are what trip the claim endpoint's throttle, and a trip blocks the
// claims that would have won.
import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { rm, mkdir } from 'node:fs/promises';

process.env.HAI_BOT_REQ_LIMIT = '0';
process.env.HAI_BOT_DATA_DIR = path.join(os.tmpdir(), 'hai-dead-ids-' + process.pid);

const realFetch = globalThis.fetch;
globalThis.fetch = async (url, ...rest) =>
  String(url).includes('api.telegram.org') ? new Response('{"ok":true}', { status: 200 }) : realFetch(url, ...rest);

const { STATE_PATH } = await import('./paths.mjs');
const { maybeAutoClaim, resetVolleyAdaptation, _resetClaimStateForTests, claimTuning } = await import('./claim.mjs');

const PID = 'P1';
const U = (n) => `0000${String(n).padStart(4, '0')}-0000-4000-8000-000000000000`.slice(-36);

const LOST = {
  status: 409, ok: false, serverConfirmed: false, claimedId: null,
  claimedTaskStatus: null, link: null, error: 'Task x already has an active claim by profile y', raw: '',
};
const WON = (id) => ({
  status: 200, ok: true, targeted: true, serverConfirmed: true,
  claimedId: id, claimedTaskStatus: 'task_in_progress', link: null, error: null, raw: '{}',
});

/** Fake page recording every task id the bot posts a claim for. */
function page({ heldCount = 0, answer = () => LOST, posted = [] }) {
  let held = heldCount;
  return {
    posted,
    async evaluate(fn, arg) {
      const src = fn.toString();
      if (src.includes('?.profile?.id')) return 'profile-1';
      if (src.includes('listClaimedTasksForFellow')) {
        return { status: 200, activeCount: held, activeIds: [], reworkIds: [], tasks: [], raw: undefined };
      }
      if (src.includes('task.claimTask')) {
        posted.push(arg.taskId);
        const r = answer(arg.taskId);
        if (r.serverConfirmed) held += 1;
        return r;
      }
      if (src.includes('claimNextTask')) {
        posted.push('UNTARGETED');
        return { status: 200, ok: true, serverConfirmed: false, claimedId: null, claimedTaskStatus: null, link: null, error: null, raw: '{}' };
      }
      throw new Error('unexpected evaluate: ' + src.slice(0, 60));
    },
  };
}

const cfg = (over = {}) => ({
  telegramBotToken: 'x',
  telegramChatId: 'y',
  autoClaim: {
    enabled: true, dryRun: false, projects: [PID],
    maxClaimsPerDay: 0, maxConcurrentClaimed: 0, allowancePer24h: 10,
    volleySize: 6, strikePolling: true, minSecondsBetweenClaims: 1, activeHours: null,
    ...over,
  },
});
const state = () => ({
  projects: {}, claims: {}, claimLog: [], dropLog: [],
  lastClaimAttemptAt: 0, lastSessionAlertAt: 0, lastHeartbeatAt: 0, loadFailed: false,
});
const project = { id: PID, name: 'P1' };

const run = (p, s, ids, over) =>
  maybeAutoClaim({
    page: p, config: cfg(over), project, state: s,
    allProjectIds: [PID], locked: true, claimableTaskIds: ids,
  });

beforeEach(async () => {
  await mkdir(path.dirname(STATE_PATH), { recursive: true }).catch(() => {});
  await rm(STATE_PATH, { force: true });
  await rm(STATE_PATH + '.bak', { force: true });
  _resetClaimStateForTests();
});
test.after(() => rm(path.dirname(STATE_PATH), { recursive: true, force: true }));

test('the 09:40 incident: a task that answered "taken" is never posted at again', async () => {
  const ids = [U(1)];
  const posted = [];
  const p = page({ posted });
  const s = state();

  const first = await run(p, s, ids);
  assert.equal(first, 'lost-race');
  assert.equal(posted.length, 1, 'one post for the first attempt');

  // The portal keeps listing it for several more cycles. None may cost a post.
  for (let i = 0; i < 4; i++) {
    s.lastClaimAttemptAt = 0; // age out spacing
    const again = await run(p, s, ids);
    assert.equal(again, 'all-taken', 'cycle ' + (i + 1) + ' should skip, got ' + again);
  }
  assert.equal(posted.length, 1, 'still exactly one post — the other four were saved');
});

test('skipping costs nothing: no mutation, and the spacing clock does not move', async () => {
  const ids = [U(2)];
  const posted = [];
  const p = page({ posted });
  const s = state();
  await run(p, s, ids);
  const afterFirst = s.lastClaimAttemptAt;
  assert.ok(afterFirst > 0);

  s.lastClaimAttemptAt = 0;
  const r = await run(p, s, ids);
  assert.equal(r, 'all-taken');
  assert.equal(s.lastClaimAttemptAt, 0, 'an attempt that never happened must not advance spacing');
  assert.equal(posted.length, 1);
});

test('live ids beside dead ones are still claimed', async () => {
  const dead = U(3);
  const live = U(4);
  const posted = [];
  const p = page({ answer: (id) => (id === live ? WON(live) : LOST), posted });
  const s = state();

  await run(p, s, [dead], { volleySize: 1 }); // burn the dead one
  assert.deepEqual(posted, [dead]);

  s.lastClaimAttemptAt = 0;
  const r = await run(p, s, [dead, live]);
  assert.equal(r, 'claimed');
  assert.ok(!posted.slice(1).includes(dead), 'the dead id must not be posted at again');
  assert.ok(posted.includes(live), 'the live id must still be claimed');
});

test('a dead id must never fall through to the untargeted claimNextTask trap', async () => {
  // Emptying the target list is exactly the state that used to route to
  // claimNextTask, which returns a rework task forever once you hold one.
  const ids = [U(5)];
  const posted = [];
  const p = page({ posted });
  const s = state();
  await run(p, s, ids);
  s.lastClaimAttemptAt = 0;
  const r = await run(p, s, ids);
  assert.equal(r, 'all-taken');
  assert.ok(!posted.includes('UNTARGETED'), 'claimNextTask must not be called');
});

test('a new availability window forgets the throttle, but not what the portal said', async () => {
  // This used to assert that the window close cleared the dead-id register
  // too, so "the next window may try that id again". That reasoning assumed
  // the reset marks a genuine new batch. It does not: check.mjs calls it
  // whenever the board polls EMPTY, and during a real drop the board flickers
  // - 2026-09-20T09:50 read 50 -> 0 -> 48 -> 0 -> 2 -> 0 inside twenty seconds.
  // So in practice it fired three times mid-drop and sent the next volley back
  // at ids the portal had just called taken.
  //
  // Expiry is DEAD_ID_TTL_MS (90s), and drops are ~10 minutes apart, so a
  // genuinely new window still gets a clean register - it just gets it from
  // the TTL rather than from the flicker.
  const ids = [U(6)];
  const posted = [];
  const p = page({ posted });
  const s = state();
  await run(p, s, ids);
  assert.equal(claimTuning().knownTakenIds, 1);

  resetVolleyAdaptation(); // check.mjs calls this on every empty poll
  assert.equal(claimTuning().knownTakenIds, 1, 'a flicker must not discard it');

  s.lastClaimAttemptAt = 0;
  await run(p, s, ids);
  assert.equal(posted.length, 1, 'and the id is not posted at a second time');
});

test('only a lost race marks an id taken — a throttle or an error must not', async () => {
  const THROTTLED = { status: 429, ok: false, serverConfirmed: false, claimedId: null, claimedTaskStatus: null, link: null, error: 'USER_THROTTLED', raw: '' };
  const ids = [U(7)];
  const posted = [];
  const p = page({ answer: () => THROTTLED, posted });
  const s = state();
  const r = await run(p, s, ids, { volleySize: 1 });
  assert.equal(r, 'throttled');
  assert.equal(claimTuning().knownTakenIds, 0, 'a throttle says nothing about who owns the task');
});
