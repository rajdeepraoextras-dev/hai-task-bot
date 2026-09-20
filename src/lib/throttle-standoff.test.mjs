// What the bot does when the claim endpoint throttles it.
//
// Defects found by review on 2026-09-20, all on the targeted volley path:
//
//  - cooldownMsFrom() existed but only the blind path called it, so a 429
//    carrying "wait 120 seconds" bought no standoff and the next strike poll
//    fired again 400ms later.
//  - THROTTLE_BACKOFF_MAX_MS was 8s against a penalty this codebase documents
//    as 15-120s, and the fully-throttled branch ASSIGNED cooldownUntil, so a
//    fresh 2s rung could cut short a longer standoff already in force.
//  - resetVolleyAdaptation() cleared the dead-id register, and it runs on a
//    window close - which during a real drop happens mid-drop, because the
//    board flickers: 2026-09-20T09:50 read 50 -> 0 -> 48 -> 0 -> 2 -> 0 inside
//    twenty seconds. Ids the portal had just called taken were re-posted to.
//
// The wait is CLAMPED and applies only when nothing got through. Both of those
// are load-bearing and were wrong in the first draft:
//   - unclamped, a 429 carrying "retryAfterSeconds": 86400 produced a verified
//     24-hour silent standoff with every test still green;
//   - applied to a PARTIAL throttle, it would have forfeited the one real
//     event on record (2026-09-19T09:49:23, 1 won / 5 throttled), which went
//     on to claim again nine seconds later.
//
// These drive maybeAutoClaim itself. A test that re-implements the arithmetic
// and checks its own copy would pass with the feature deleted.
import test, { beforeEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { rm, mkdir } from 'node:fs/promises';

process.env.HAI_BOT_REQ_LIMIT = '0';
process.env.HAI_BOT_DATA_DIR = path.join(os.tmpdir(), 'hai-throttle-standoff-' + process.pid);

const realFetch = globalThis.fetch;
globalThis.fetch = async (url, ...rest) =>
  String(url).includes('api.telegram.org') ? new Response('{"ok":true}', { status: 200 }) : realFetch(url, ...rest);

const { STATE_PATH } = await import('./paths.mjs');
const {
  maybeAutoClaim,
  resetVolleyAdaptation,
  _resetClaimStateForTests,
  claimTuning,
  cooldownMsFrom,
  retryHintMsFrom,
} = await import('./claim.mjs');

const PID = 'P1';
const U = (n) => `0000${String(n).padStart(4, '0')}-0000-4000-8000-000000000000`.slice(-36);

const LOST = {
  status: 409, ok: false, serverConfirmed: false, claimedId: null,
  claimedTaskStatus: null, link: null, error: 'Task x already has an active claim by profile y', raw: '',
};
const THROTTLED_SILENT = {
  status: 429, ok: false, serverConfirmed: false, claimedId: null,
  claimedTaskStatus: null, link: null, error: 'USER_THROTTLED', raw: '{}',
};
const THROTTLED_RETRY = {
  ...THROTTLED_SILENT,
  raw: '{"error":{"json":{"data":{"retryAfterSeconds":90}}}}',
};
const THROTTLED_WORDS = {
  ...THROTTLED_SILENT,
  error: 'Please wait 90 seconds before checking for tasks again.',
};
// The shape that produced a 24-hour wedge before the clamp: a 429 that is
// really allowance exhaustion, pointing at tomorrow's reset.
const THROTTLED_ABSURD = {
  ...THROTTLED_SILENT,
  raw: '{"error":{"json":{"data":{"retryAfterSeconds":86400}}}}',
};

function page({ answers, posted = [] }) {
  let i = 0;
  let held = 0;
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
        const r = answers[i++ % answers.length];
        if (r.serverConfirmed) held += 1;
        return r;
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
    volleySize: 6, strikePolling: true, minSecondsBetweenClaims: 0, activeHours: null,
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

const cooldownSecs = (verdict) => Number(/^cooldown (\d+)s/.exec(String(verdict))?.[1] ?? NaN);

beforeEach(async () => {
  await mkdir(path.dirname(STATE_PATH), { recursive: true }).catch(() => {});
  await rm(STATE_PATH, { force: true });
  await rm(STATE_PATH + '.bak', { force: true });
  _resetClaimStateForTests();
});
test.after(() => rm(path.dirname(STATE_PATH), { recursive: true, force: true }));

// --- the hint parser --------------------------------------------------------

test('retryHintMsFrom reports only what the portal actually asked for', () => {
  assert.equal(retryHintMsFrom(THROTTLED_SILENT), 0, 'silence is not an instruction');
  assert.equal(retryHintMsFrom(THROTTLED_RETRY), 91_000, 'retryAfterSeconds, plus a second of slack');
  assert.equal(retryHintMsFrom(THROTTLED_WORDS), 91_000, 'the portal also says it in words');
  assert.equal(retryHintMsFrom(null), 0);
  assert.equal(retryHintMsFrom({}), 0);
});

test('cooldownMsFrom still assumes a minute when the portal is silent', () => {
  // The blind path claims one task at a time and can afford that assumption.
  assert.equal(cooldownMsFrom(THROTTLED_SILENT), 60_000);
  assert.equal(cooldownMsFrom(THROTTLED_RETRY), 91_000, 'an explicit wait still wins');
});

// --- THE WEDGE GUARD: a portal-chosen number must never stop us for hours ----

test('an absurd stated wait is clamped, not obeyed', async () => {
  // Unclamped this produced a verified 24-hour standoff: cooldownUntil only
  // grows, nothing in production clears it, and no alert fires. The whole
  // point of the clamp is that the portal does not get to decide how long the
  // bot stops earning.
  const s = state();
  const p = page({ answers: [THROTTLED_ABSURD] });
  await run(p, s, [U(1), U(2)]);

  const verdict = await run(p, s, [U(11), U(12)]);
  const secs = cooldownSecs(verdict);
  assert.ok(Number.isFinite(secs), `expected a cooldown verdict, got ${verdict}`);
  assert.ok(secs <= 120, `a 86400s demand must be clamped to <= 120s, got ${secs}s`);
});

// --- a partial throttle must keep claiming ----------------------------------

test('a partly-throttled volley keeps posting, even when a wait was named', async () => {
  // Posts getting through means metering, not a shut door. The one real event
  // on record (2026-09-19T09:49:23, volley of 6: 1 won, 5 throttled) claimed
  // again nine seconds later; standing off there would have forfeited it.
  const s = state();
  const posted = [];
  const p = page({ answers: [LOST, LOST, THROTTLED_RETRY, THROTTLED_RETRY], posted });
  await run(p, s, [U(1), U(2), U(3), U(4)]);
  const afterFirst = posted.length;
  assert.ok(afterFirst > 0, 'the first volley should have posted');

  const verdict = await run(p, s, [U(21), U(22), U(23), U(24)]);
  assert.doesNotMatch(String(verdict), /^cooldown/, 'a partial throttle must not stop the drop');
  assert.ok(posted.length > afterFirst, 'the bot must keep claiming while posts get through');
});

test('a silent partial throttle narrows the volley instead of stopping', async () => {
  const s = state();
  const p = page({ answers: [LOST, LOST, THROTTLED_SILENT, THROTTLED_SILENT] });
  await run(p, s, [U(1), U(2), U(3), U(4)]);
  assert.ok(claimTuning().volleyCapAdaptive != null, 'the throttle should have narrowed the cap');
  assert.equal(claimTuning().cooldownUntil, 0, 'and must not have set a standoff');
});

// --- a full throttle must wait out what the portal named --------------------

test('a fully-throttled volley honours a stated wait over the 2s ladder', async () => {
  const s = state();
  const posted = [];
  const p = page({ answers: [THROTTLED_WORDS], posted });
  await run(p, s, [U(1), U(2), U(3)]);
  const afterFirst = posted.length;

  const verdict = await run(p, s, [U(31), U(32), U(33)]);
  const secs = cooldownSecs(verdict);
  assert.ok(secs > 60, `expected the portal's ~90s, got ${secs}s — the 2s ladder must not undercut it`);
  assert.equal(posted.length, afterFirst, 'and not one further post may go out');
});

test('a fully-throttled volley with no stated wait still stands off briefly', async () => {
  const s = state();
  const p = page({ answers: [THROTTLED_SILENT] });
  await run(p, s, [U(1)]);
  const verdict = await run(p, s, [U(41)]);
  const secs = cooldownSecs(verdict);
  assert.ok(Number.isFinite(secs) && secs <= 3, `the first ladder rung is 2s, got ${secs}s`);
});

test('the ladder climbs past the old 8s ceiling when throttling persists', async () => {
  // Behavioural, not a regex over the constant: capping the USE SITE at 8_000
  // while leaving the declaration at 120_000 would defeat the fix silently.
  mock.timers.enable({ apis: ['Date'] });
  try {
    const s = state();
    const p = page({ answers: [THROTTLED_SILENT] });
    let last = 0;
    // Each volley doubles the rung; step past each cooldown so the next one runs.
    for (let i = 0; i < 6; i++) {
      s.lastClaimAttemptAt = 0;
      const verdict = await run(p, s, [U(50 + i)]);
      const secs = cooldownSecs(verdict);
      if (Number.isFinite(secs)) {
        last = secs;
        mock.timers.tick((secs + 1) * 1000);
        s.lastClaimAttemptAt = 0;
        await run(p, s, [U(70 + i)]);
      }
      mock.timers.tick(1000);
    }
    assert.ok(last > 8, `the ladder must exceed the old 8s cap, reached ${last}s`);
    assert.ok(last <= 120, `and must not exceed the stated ceiling, reached ${last}s`);
  } finally {
    mock.timers.reset();
  }
});

// --- the dead-id register ---------------------------------------------------

test('ids the portal called taken survive the board polling empty', async () => {
  const s = state();
  const posted = [];
  const p = page({ answers: [LOST], posted });
  await run(p, s, [U(1), U(2), U(3)]);
  const known = claimTuning().knownTakenIds;
  assert.ok(known > 0, 'lost races should have been registered');

  resetVolleyAdaptation(); // what check.mjs runs when the board reads empty
  assert.equal(claimTuning().knownTakenIds, known, 'a flicker must not discard it');

  const before = posted.length;
  await run(p, s, [U(1), U(2), U(3)]);
  assert.equal(posted.length, before, 'every id was known taken, so nothing should be posted');
});

test('a dead id becomes claimable again once its TTL expires', async () => {
  // After the flicker fix the TTL is the ONLY thing that frees an id, so it
  // needs its own coverage: lengthening it, or dropping the expiry branch in
  // knownTaken, would blacklist every id for the life of the process.
  mock.timers.enable({ apis: ['Date'] });
  try {
    const s = state();
    const posted = [];
    const p = page({ answers: [LOST], posted });
    await run(p, s, [U(9)]);
    const after = posted.length;

    s.lastClaimAttemptAt = 0;
    await run(p, s, [U(9)]);
    assert.equal(posted.length, after, 'still dead a moment later');

    mock.timers.tick(91_000); // DEAD_ID_TTL_MS is 90s
    s.lastClaimAttemptAt = 0;
    await run(p, s, [U(9)]);
    assert.ok(posted.length > after, 'once expired, the id may be tried again');
  } finally {
    mock.timers.reset();
  }
});

test('the window reset still forgets the throttle narrowing', async () => {
  // Only the dead-id register was meant to survive a reset.
  const s = state();
  const p = page({ answers: [LOST, LOST, THROTTLED_SILENT, THROTTLED_SILENT] });
  await run(p, s, [U(1), U(2), U(3), U(4)]);
  assert.ok(claimTuning().volleyCapAdaptive != null, 'the throttle should have narrowed the cap');
  resetVolleyAdaptation();
  assert.equal(claimTuning().volleyCapAdaptive, null, 'a new batch starts at full width');
});
