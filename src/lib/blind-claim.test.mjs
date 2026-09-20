// Claiming without reading the board first.
//
// Measured 2026-09-16: the listing fetch is 519ms and the claim POST 518ms, so
// two round trips are 84% of a ~1240ms reaction, and 97-100% of the tasks we
// post at are already gone when we see them. claimNextTask answers from live
// state in one round trip.
//
// It is also the endpoint that turned 50 available tasks into 1 claim on
// 2026-09-10: while any held task is in a fixing state it returns THAT task,
// forever, with a 200 and status "claimed". Most of these tests exist to pin
// the guard rather than the happy path.
import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { rm, mkdir } from 'node:fs/promises';

process.env.HAI_BOT_REQ_LIMIT = '0';
process.env.HAI_BOT_DATA_DIR = path.join(os.tmpdir(), 'hai-blind-' + process.pid);

const realFetch = globalThis.fetch;
const sent = [];
globalThis.fetch = async (url, opts, ...rest) => {
  if (String(url).includes('api.telegram.org')) {
    try { sent.push(JSON.parse(opts.body).text); } catch { /* ignore */ }
    return new Response('{"ok":true}', { status: 200 });
  }
  return realFetch(url, opts, ...rest);
};

const { STATE_PATH } = await import('./paths.mjs');
const { maybeBlindClaim, cooldownMsFrom, _resetClaimStateForTests } = await import('./claim.mjs');
const { setPause } = await import('./pause.mjs');

const PID = 'P1';
const project = { id: PID, name: 'Dynamo' };
const NEW_ID = 'aaaaaaaa-1111-4111-8111-111111111111';
const MINE = 'bbbbbbbb-2222-4222-8222-222222222222';

/** A page whose claimNextTask answers however the test says. Counts calls. */
function page(answer) {
  const calls = { next: 0 };
  return {
    calls,
    async evaluate(fn, arg) {
      const src = fn.toString();
      if (src.includes('?.profile?.id')) return 'profile-1';
      if (src.includes('claimNextTask')) { calls.next++; return answer(arg); }
      if (src.includes('listClaimedTasksForFellow')) {
        return { status: 200, activeCount: 0, activeIds: [], reworkIds: [], tasks: [] };
      }
      if (src.includes('task.claimTask')) { throw new Error('targeted claim must NOT be used by the blind path'); }
      throw new Error('unexpected evaluate: ' + src.slice(0, 50));
    },
  };
}
const WON = { status: 200, ok: true, serverConfirmed: true, claimedId: NEW_ID, claimedTaskStatus: 'task_in_progress', link: null, error: null, raw: '{}' };
const EMPTY = { status: 200, ok: true, serverConfirmed: false, claimedId: null, claimedTaskStatus: null, link: null, error: null, raw: '{"status":"no_task_available"}' };
const REHANDED = { status: 200, ok: true, serverConfirmed: true, claimedId: MINE, claimedTaskStatus: 'task_fix_in_progress', link: null, error: null, raw: '{}' };
const WAIT = { status: 200, ok: false, serverConfirmed: false, claimedId: null, claimedTaskStatus: null, link: null, error: 'Please wait 52 seconds before checking for tasks again.', raw: '' };
const THROTTLED = { status: 429, ok: false, serverConfirmed: false, claimedId: null, claimedTaskStatus: null, link: null, error: 'USER_THROTTLED', raw: '{"retryAfterSeconds":30}' };

const cfg = (over = {}) => ({
  telegramBotToken: 'x', telegramChatId: 'y',
  autoClaim: {
    enabled: true, dryRun: false, blindClaim: true, projects: [PID],
    maxClaimsPerDay: 0, maxConcurrentClaimed: 0, allowancePer24h: 10,
    volleySize: 6, strikePolling: true, maxStrikesPerWindow: 2,
    minSecondsBetweenClaims: 1, activeHours: null, ...over,
  },
});
const state = () => ({
  projects: {}, claims: {}, claimLog: [], dropLog: [],
  lastClaimAttemptAt: 0, lastSessionAlertAt: 0, lastHeartbeatAt: 0, claimNextOkAt: 0, loadFailed: false,
});
const heldSnap = (over = {}) => ({ [PID]: { status: 200, activeCount: 0, activeIds: [], reworkIds: [], tasks: [], ...over } });
const run = (p, s, preHeld, over) =>
  maybeBlindClaim({ page: p, config: cfg(over), project, state: s, locked: true, preHeld });

beforeEach(async () => {
  await mkdir(path.dirname(STATE_PATH), { recursive: true }).catch(() => {});
  await rm(STATE_PATH, { force: true });
  await rm(STATE_PATH + '.bak', { force: true });
  _resetClaimStateForTests();
  sent.length = 0;
});
test.after(() => rm(path.dirname(STATE_PATH), { recursive: true, force: true }));

// --- the guard ------------------------------------------------------------

test('THE GUARD: a held task in a fixing state refuses the claim outright', async () => {
  const p = page(() => WON);
  const r = await run(p, state(), heldSnap({ activeCount: 1, activeIds: [MINE], reworkIds: [MINE] }));
  assert.equal(r, 'rework-would-trap');
  assert.equal(p.calls.next, 0, 'the endpoint must not even be called — this is the 2026-09-10 incident');
});

test('THE GUARD: no fresh held snapshot means no blind claim', async () => {
  // Without knowing what we hold we cannot rule out the trap, so we must not fire.
  const p = page(() => WON);
  assert.equal(await run(p, state(), undefined), 'miss');
  assert.equal(await run(p, state(), { [PID]: { activeCount: null } }), 'miss');
  assert.equal(p.calls.next, 0);
});

test('a task re-handed to us is not counted, and stands the path down', async () => {
  // Belt and braces: if the snapshot was wrong and the trap fires anyway, the
  // response must never be mistaken for a win.
  const s = state();
  const p = page(() => REHANDED);
  const r = await run(p, s, heldSnap({ activeCount: 1, activeIds: [MINE] }));
  assert.equal(r, 'reaffirmed');
  assert.deepEqual(s.claimLog, [], 'a re-affirmation is NOT a claim');
  assert.ok(s.claimNextOkAt > Date.now(), 'and it stands the blind path down');
});

// --- the happy path -------------------------------------------------------

test('a genuinely new task is claimed, logged once, and announced', async () => {
  const s = state();
  const p = page(() => WON);
  const r = await run(p, s, heldSnap());
  assert.equal(r, 'claimed');
  assert.equal(p.calls.next, 1, 'exactly ONE request — that is the entire point');
  assert.equal(s.claimLog.length, 1);
  assert.match(sent.join('\n'), /auto-claimed a task \(blind/);
});

test('an empty queue is not a failure and does not alarm', async () => {
  const s = state();
  const r = await run(page(() => EMPTY), s, heldSnap());
  assert.equal(r, 'empty');
  assert.deepEqual(s.claimLog, []);
  assert.equal(sent.length, 0);
});

// --- pacing ---------------------------------------------------------------

test('the portal\'s spoken cooldown is honoured to the second', async () => {
  const s = state();
  const r = await run(page(() => WAIT), s, heldSnap());
  assert.equal(r, 'cooldown');
  const waitFor = s.claimNextOkAt - Date.now();
  assert.ok(waitFor > 50_000 && waitFor <= 54_000, 'should hold off ~52s, got ' + Math.round(waitFor / 1000) + 's');
});

test('while on cooldown it does not spend another call', async () => {
  const s = { ...state(), claimNextOkAt: Date.now() + 30_000 };
  const p = page(() => WON);
  assert.equal(await run(p, s, heldSnap()), 'miss');
  assert.equal(p.calls.next, 0);
});

test('a 429 records the retry the portal asked for', async () => {
  const s = state();
  const r = await run(page(() => THROTTLED), s, heldSnap());
  assert.equal(r, 'throttled');
  assert.ok(s.claimNextOkAt - Date.now() > 25_000);
});

test('cooldownMsFrom reads words first, then retryAfterSeconds, then falls back', () => {
  assert.ok(Math.abs(cooldownMsFrom({ error: 'Please wait 52 seconds before checking for tasks again.' }) - 53_000) < 1500);
  assert.ok(Math.abs(cooldownMsFrom({ raw: '{"retryAfterSeconds":30}' }) - 31_000) < 1500);
  assert.equal(cooldownMsFrom({ error: 'something else' }), 60_000);
});

// --- the other gates ------------------------------------------------------

test('the pause switch stops it before any request', async () => {
  await setPause(true);
  try {
    const p = page(() => WON);
    assert.equal(await run(p, state(), heldSnap()), 'miss');
    assert.equal(p.calls.next, 0);
  } finally { await setPause(false); }
});

test('it is off unless explicitly enabled', async () => {
  const p = page(() => WON);
  assert.equal(await run(p, state(), heldSnap(), { blindClaim: false }), 'miss');
  assert.equal(p.calls.next, 0);
});

test('without the claim lock it never fires', async () => {
  const p = page(() => WON);
  const r = await maybeBlindClaim({ page: p, config: cfg(), project, state: state(), locked: false, preHeld: heldSnap() });
  assert.equal(r, 'miss');
  assert.equal(p.calls.next, 0);
});

test('spacing and a local concurrent cap still apply', async () => {
  const p = page(() => WON);
  assert.equal(await run(p, { ...state(), lastClaimAttemptAt: Date.now() }, heldSnap(), { minSecondsBetweenClaims: 120 }), 'miss');
  assert.equal(await run(p, state(), heldSnap({ activeCount: 10 }), { maxConcurrentClaimed: 10 }), 'miss');
  assert.equal(p.calls.next, 0);
});

test('the write-ahead advances spacing even though we fired blind', async () => {
  const s = state();
  await run(page(() => EMPTY), s, heldSnap());
  assert.ok(s.lastClaimAttemptAt > 0, 'an attempt that happened must move the spacing clock');
});

// --- 2026-09-18 17:52: the off-grid batch ---------------------------------
// 25 tasks landed 2m31s after the predicted instant, grew to 44, and were gone
// in 45 seconds. Five volleys, thirty targeted posts, none won. The strike
// window had already opened on an empty board and closed, so the blind claim -
// the one path that does not depend on the stale listing - was gated off at
// exactly the moment it was needed.
test('the blind claim is allowed on a hot board, not only at a predicted drop', async () => {
  const { readFile } = await import('node:fs/promises');
  const src = await readFile(new URL('../watch.mjs', import.meta.url), 'utf8');
  const m = /const striking =([\s\S]*?);/.exec(src);
  assert.ok(m, 'the striking condition should still exist');
  const cond = m[1];

  // The condition moved to two separate budgets (see the off-grid budget test
  // below); what must still hold is that a hot board can fire on its own.
  assert.match(cond, /\(onGridShot \|\| hotShot\)/,
    'a hot board must be able to fire a blind claim on its own');
  assert.doesNotMatch(cond, /tier === 'strike' &&\s*\n?\s*\(atOrAfterDrop \|\| hot\)/,
    'the original form gated everything behind the strike window');

  // The guards that make it safe must all still be in the same condition.
  for (const guard of ['config.autoClaim.blindClaim', 'lock.ok', 'onGridShot', 'hotShot']) {
    assert.ok(cond.includes(guard), 'lost the guard: ' + guard);
  }
});

test('an on-grid strike still only fires from the instant onward, never early', async () => {
  // Firing during the lead-in spends the one-per-minute shot on an empty
  // board, which on 2026-09-14 locked the endpoint for 58 seconds.
  const { readFile } = await import('node:fs/promises');
  const src = await readFile(new URL('../watch.mjs', import.meta.url), 'utf8');
  assert.match(src, /const atPredictedDrop = plan0\.tier === 'strike' && atOrAfterDrop;/,
    'the on-grid path must still require being at or after the drop instant');
});

// --- 2026-09-19/20: an off-grid strike must not disarm the coming drop -----
// The hot-board change shared one budget, keyed on the NEAREST drop, so a
// strike fired 1-3 minutes early was charged to a drop that had not happened.
// Measured: four off-grid strikes, four upcoming windows left armed but unable
// to fire. Harmless while the rework guard refuses either way; a real loss the
// moment it opens.
test('the hot burst and the predicted drop keep separate strike budgets', async () => {
  const { readFile } = await import('node:fs/promises');
  const src = await readFile(new URL('../watch.mjs', import.meta.url), 'utf8');

  assert.match(src, /let hotStrikes = 0;/, 'a hot burst needs its own counter');
  assert.match(src, /let hotStrikesOff = false;/, 'and its own stand-down flag');

  // The two shots must be computed from different state, and the off-grid one
  // must be excluded from the on-grid budget.
  assert.match(src, /const onGridShot = atPredictedDrop && !strikesOff && strikes < maxStrikes;/);
  assert.match(src, /const hotShot = hot && !atPredictedDrop && !hotStrikesOff && hotStrikes < maxStrikes;/);

  // Charging and standing down must both pick the budget that was actually used.
  assert.match(src, /if \(onGridShot\) strikes \+= 1;\s*\n\s*else hotStrikes \+= 1;/);
  assert.match(src, /if \(onGridShot\) strikesOff = true;\s*\n\s*else hotStrikesOff = true;/);

  // The old single-budget form must be gone.
  assert.doesNotMatch(src, /!strikesOff &&\s*\n\s*strikes < config\.autoClaim\.maxStrikesPerWindow &&\s*\n\s*\(atPredictedDrop \|\| hot\)/,
    'the shared budget is what charged an off-grid strike to the coming drop');
});

test('a hot burst resets its budget only on the cold-to-hot edge', async () => {
  // Resetting every hot cycle would give an unbounded number of untargeted
  // calls through a long burst, against an endpoint that allows about one a
  // minute.
  const { readFile } = await import('node:fs/promises');
  const src = await readFile(new URL('../watch.mjs', import.meta.url), 'utf8');
  assert.match(src, /if \(hot && !wasHot\) \{/, 'reset must be edge-triggered, not level-triggered');
  assert.match(src, /wasHot = hot;/, 'and the edge needs the previous value');
});

test('a strike refused without a request falls through to a normal check', async () => {
  // The rework guard decides from the warm held snapshot and returns before
  // any network call, so it costs nothing. Treating it as if it had spent the
  // cycle's request meant a trapped strike produced no listing and no targeted
  // volley - on 2026-09-20 that burned 51 cycles, 3 of them on a hot board,
  // including the only follow-up cycle of the 40-task 18:10 drop.
  const { readFile } = await import('node:fs/promises');
  const src = await readFile(new URL('../watch.mjs', import.meta.url), 'utf8');

  assert.match(
    src,
    /const spentRequest = verdict !== 'miss' && verdict !== 'rework-would-trap';/,
    'both locally-decided verdicts must count as having spent nothing',
  );
  assert.match(src, /summary = !spentRequest \|\| verdict === 'claimed' \? await runCheck/);

  // The old form is what skipped the check on a free refusal.
  assert.doesNotMatch(
    src,
    /summary = verdict === 'claimed' \|\| verdict === 'miss' \? await runCheck/,
    'the old condition treated a free refusal as a spent request',
  );
});

test('the rework guard returns before it touches the portal', async () => {
  // The fall-through above is only sound while the guard stays local. If it
  // ever moves below the claimNextTask call, a trapped strike would spend a
  // request AND get a second one from runCheck in the same cycle.
  const { readFile } = await import('node:fs/promises');
  const src = await readFile(new URL('./claim.mjs', import.meta.url), 'utf8');
  const body = src.slice(src.indexOf('export async function maybeBlindClaim'));
  const guard = body.indexOf("return 'rework-would-trap'");
  // The INVOCATION, not the several comments that also name it.
  const call = body.search(/await claimNextTask\(/);
  assert.ok(guard > -1 && call > -1, 'both the guard and the call must exist');
  assert.ok(
    guard < call,
    'the rework guard must refuse before any request, or the fall-through double-spends',
  );
});
