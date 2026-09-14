// Guardrail tests for maybeAutoClaim. Run: npm test
// No browser / no network: page.evaluate and sendTelegram are stubbed.
import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { readFile, rm, mkdir } from 'node:fs/promises';

// Isolate the test's state file from the real bot data BEFORE importing modules
// that resolve STATE_PATH at load time.
process.env.HAI_BOT_REQ_LIMIT = '0'; // never throttle the fake page
process.env.HAI_BOT_DATA_DIR = path.join(os.tmpdir(), 'hai-bot-test-' + process.pid);

// Swallow the Telegram HTTP calls the bot makes on notify (all wrapped in .catch
// in production; here we just don't want real network or noise).
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, ...rest) =>
  String(url).includes('api.telegram.org')
    ? new Response('{"ok":true}', { status: 200 })
    : realFetch(url, ...rest);

const { STATE_PATH } = await import('./paths.mjs');
const { maybeAutoClaim } = await import('./claim.mjs');

// --- stubs -----------------------------------------------------------------

/** Build a fake Playwright page whose evaluate() answers claimed-count and
 *  claim calls from a controllable script. Returns { page, claimCalls } where
 *  claimCalls.count tracks how many times claimNextTask was actually invoked. */
function fakePage({ counts, idSets, claimResult, claimThrows }) {
  // counts: array of numbers OR nulls, consumed in order per getClaimedCount call
  // idSets: parallel array of activeIds arrays for those same calls (optional)
  let i = 0;
  const claimCalls = { count: 0 };
  const page = {
    async evaluate(fn) {
      const src = fn.toString();
      if (src.includes('listClaimedTasksForFellow')) {
        const idx = Math.min(i, counts.length - 1);
        const v = counts[idx];
        const ids = idSets ? idSets[Math.min(idx, idSets.length - 1)] || [] : [];
        i += 1;
        return { status: v == null ? 500 : 200, activeCount: v, activeIds: ids, raw: undefined };
      }
      if (src.includes('claimNextTask')) {
        claimCalls.count += 1;
        if (claimThrows) throw new Error('execution context destroyed');
        return claimResult;
      }
      throw new Error('unexpected evaluate: ' + src.slice(0, 60));
    },
  };
  page._claimCalls = claimCalls; // test-only introspection, not part of the real Page API
  return page;
}

const baseAutoClaim = {
  enabled: true,
  dryRun: false,
  projects: ['P1'],
  maxClaimsPerDay: 3,
  maxConcurrentClaimed: 10,
  minSecondsBetweenClaims: 120,
  activeHours: null,
};

const cfg = (over = {}) => ({
  telegramBotToken: 'x',
  telegramChatId: 'y',
  autoClaim: { ...baseAutoClaim, ...over },
});

const freshState = () => ({
  projects: {},
  claims: {},
  claimLog: [],
  lastClaimAttemptAt: 0,
  lastSessionAlertAt: 0,
  lastHeartbeatAt: 0,
  loadFailed: false,
});

const project = { id: 'P1', name: 'P1' };
const ALL = ['P1', 'P2'];

test.beforeEach(async () => {
  await mkdir(path.dirname(STATE_PATH), { recursive: true }).catch(() => {});
  await rm(STATE_PATH, { force: true });
  await rm(STATE_PATH + '.bak', { force: true });
  await rm(STATE_PATH + '.tmp', { force: true });
});
test.after(async () => {
  await rm(path.dirname(STATE_PATH), { recursive: true, force: true });
});

// --- tests ---------------------------------------------------------------

test('disabled', async () => {
  const r = await maybeAutoClaim({
    page: fakePage({ counts: [0, 0] }),
    config: cfg({ enabled: false }),
    project,
    state: freshState(),
    allProjectIds: ALL,
    locked: true,
  });
  assert.equal(r, 'disabled');
});

test('project not in autoClaim.projects', async () => {
  const r = await maybeAutoClaim({
    page: fakePage({ counts: [0, 0] }),
    config: cfg({ projects: ['other'] }),
    project,
    state: freshState(),
    allProjectIds: ALL,
    locked: true,
  });
  assert.equal(r, 'not-configured');
});

test('loadFailed blocks', async () => {
  const s = { ...freshState(), loadFailed: true };
  const r = await maybeAutoClaim({ page: fakePage({ counts: [0, 0] }), config: cfg(), project, state: s, allProjectIds: ALL, locked: true });
  assert.match(r, /^blocked: local state unreadable/);
});

test('no lock blocks', async () => {
  const r = await maybeAutoClaim({ page: fakePage({ counts: [0, 0] }), config: cfg(), project, state: freshState(), allProjectIds: ALL, locked: false });
  assert.match(r, /^blocked: another bot instance/);
});

test('outside active hours blocks', async () => {
  const now = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const h = pad((now.getHours() + 2) % 24);
  const r = await maybeAutoClaim({
    page: fakePage({ counts: [0, 0] }),
    config: cfg({ activeHours: { start: h + ':00', end: h + ':01' } }),
    project,
    state: freshState(),
    allProjectIds: ALL,
    locked: true,
  });
  assert.match(r, /^blocked: outside active hours/);
});

test('global spacing blocks', async () => {
  const s = { ...freshState(), lastClaimAttemptAt: Date.now() - 10_000 };
  const r = await maybeAutoClaim({ page: fakePage({ counts: [0, 0] }), config: cfg(), project, state: s, allProjectIds: ALL, locked: true });
  assert.match(r, /^spacing 10s\/120s/);
});

test('global daily cap blocks (counts across projects via one shared log)', async () => {
  const today = new Date().toISOString();
  const s = { ...freshState(), claimLog: [today, today, today] };
  const r = await maybeAutoClaim({ page: fakePage({ counts: [0, 0] }), config: cfg(), project, state: s, allProjectIds: ALL, locked: true });
  assert.match(r, /^blocked: 24h cap 3\/3/);
});

test('claimed-count read failure => does not claim', async () => {
  const r = await maybeAutoClaim({
    page: fakePage({ counts: [null] }),
    config: cfg(),
    project,
    state: freshState(),
    allProjectIds: ALL,
    locked: true,
  });
  assert.equal(r, 'claimed-count-unavailable');
});

test('concurrent cap counts the SUM across projects', async () => {
  // P1 holds 4, P2 holds 6 => 10 >= max 10 => blocked
  const r = await maybeAutoClaim({
    page: fakePage({ counts: [4, 6] }),
    config: cfg(),
    project,
    state: freshState(),
    allProjectIds: ALL,
    locked: true,
  });
  assert.match(r, /^blocked: holding 10\/10/);
});

test('dry run: passes guards, records attempt, does NOT add to claimLog', async () => {
  const s = freshState();
  const r = await maybeAutoClaim({
    page: fakePage({ counts: [1, 1] }),
    config: cfg({ dryRun: true }),
    project,
    state: s,
    allProjectIds: ALL,
    locked: true,
  });
  assert.equal(r, 'dry-run');
  assert.equal(s.claimLog.length, 0);
  assert.ok(s.lastClaimAttemptAt > 0);
  const persisted = JSON.parse(await readFile(STATE_PATH, 'utf8'));
  assert.ok(persisted.lastClaimAttemptAt > 0, 'attempt time persisted');
});

test('real claim: server count rises => claimed, logged, persisted', async () => {
  const s = freshState();
  // before: P1=2,P2=0 (sum 2); after P1 re-read: 3
  const r = await maybeAutoClaim({
    page: fakePage({ counts: [2, 0, 3], claimResult: { status: 200, ok: true, claimedId: 't1', link: null, error: null, raw: '{}' } }),
    config: cfg(),
    project,
    state: s,
    allProjectIds: ALL,
    locked: true,
  });
  assert.equal(r, 'claimed');
  assert.equal(s.claimLog.length, 1);
  const persisted = JSON.parse(await readFile(STATE_PATH, 'utf8'));
  assert.equal(persisted.claimLog.length, 1);
});

test('phantom claim: HTTP 200 ok but server count unchanged => NOT counted', async () => {
  const s = freshState();
  // before P1=2,P2=0 ; after P1 re-read still 2
  const r = await maybeAutoClaim({
    page: fakePage({ counts: [2, 0, 2], claimResult: { status: 200, ok: true, claimedId: null, link: null, error: null, raw: '{"task":null}' } }),
    config: cfg(),
    project,
    state: s,
    allProjectIds: ALL,
    locked: true,
  });
  assert.match(r, /^no-claim/);
  assert.equal(s.claimLog.length, 0);
});

test('regression 2026-09-05 #1: recurring already-held task never gets attempted, never spams "claimed"', async () => {
  // The exact production incident: a task you already hold (e.g. bounced back
  // for a fix) shows up in the claimable list every so often. The bot must
  // recognize it's not new BEFORE ever calling claimNextTask.
  const s = freshState();
  const page = fakePage({
    counts: [1, 0], // P1 holds 1 (that exact task), P2 holds 0
    idSets: [['task-already-held']],
    claimResult: { status: 200, ok: true, serverConfirmed: true, claimedId: 'task-already-held', link: null, error: null, raw: '{"status":"claimed"}' },
  });
  const r = await maybeAutoClaim({
    page,
    config: cfg(),
    project,
    state: s,
    allProjectIds: ALL,
    locked: true,
    claimableTaskIds: ['task-already-held'],
  });
  assert.equal(r, 'already-held');
  assert.equal(s.claimLog.length, 0, 'not counted as a claim');
  assert.equal(s.lastClaimAttemptAt, 0, 'no mutation attempted, spacing untouched');
  assert.equal(page._claimCalls.count, 0, 'claimNextTask must never even be called');
});

test('regression 2026-09-05 #2: defensive fallback catches it even without claimableTaskIds', async () => {
  // Same incident, but simulating a poll where the claimable list wasn't
  // available (only the hasClaimable boolean) — the post-claim check must
  // still catch "the confirmed id is one I already had".
  const s = freshState();
  const r = await maybeAutoClaim({
    page: fakePage({
      counts: [1, 0, 1],
      idSets: [['task-already-held'], [], ['task-already-held']],
      claimResult: { status: 200, ok: true, serverConfirmed: true, claimedId: 'task-already-held', link: null, error: null, raw: '{"status":"claimed"}' },
    }),
    config: cfg(),
    project,
    state: s,
    allProjectIds: ALL,
    locked: true,
    // claimableTaskIds intentionally omitted
  });
  assert.equal(r, 'already-held');
  assert.equal(s.claimLog.length, 0);
});

test('genuinely new task id (not in your held list) still claims normally', async () => {
  const s = freshState();
  const r = await maybeAutoClaim({
    page: fakePage({
      counts: [1, 0, 1], // count unchanged, but the id is different -> still real
      idSets: [['old-task'], [], ['old-task']],
      claimResult: { status: 200, ok: true, serverConfirmed: true, claimedId: 'brand-new-task', link: null, error: null, raw: '{"status":"claimed"}' },
    }),
    config: cfg(),
    project,
    state: s,
    allProjectIds: ALL,
    locked: true,
    claimableTaskIds: ['brand-new-task'],
  });
  assert.equal(r, 'claimed');
  assert.equal(s.claimLog.length, 1);
});

test('lost response: claimNextTask throws but server count rose => counted as claimed', async () => {
  const s = freshState();
  const r = await maybeAutoClaim({
    page: fakePage({ counts: [1, 0, 2], claimThrows: true }),
    config: cfg(),
    project,
    state: s,
    allProjectIds: ALL,
    locked: true,
  });
  assert.equal(r, 'claimed');
  assert.equal(s.claimLog.length, 1);
});

test('claim throws and count did NOT rise => transient retry, but spacing clock advanced (write-ahead)', async () => {
  const s = freshState();
  const r = await maybeAutoClaim({
    page: fakePage({ counts: [1, 0, 1], claimThrows: true }),
    config: cfg(),
    project,
    state: s,
    allProjectIds: ALL,
    locked: true,
  });
  // A transport failure is transient: the loop comes straight back, so this
  // reports retry rather than firing a Telegram alarm on every blip.
  assert.match(r, /^retry:/);
  assert.equal(s.claimLog.length, 0, 'nothing counted as claimed');
  assert.ok(s.lastClaimAttemptAt > 0, 'write-ahead advanced the spacing clock despite the throw');
  const persisted = JSON.parse(await readFile(STATE_PATH, 'utf8'));
  assert.ok(persisted.lastClaimAttemptAt > 0);
});

test('claim call throws AND reconcile read also fails => uncertain (not counted, spacing advanced)', async () => {
  const s = freshState();
  const r = await maybeAutoClaim({
    page: fakePage({ counts: [1, 0, null], claimThrows: true }),
    config: cfg(),
    project,
    state: s,
    allProjectIds: ALL,
    locked: true,
  });
  assert.match(r, /^uncertain/);
  assert.equal(s.claimLog.length, 0);
  assert.ok(s.lastClaimAttemptAt > 0);
});

test('spacing is global: a second project cannot claim right after the first in the same cycle', async () => {
  const s = freshState();
  // First: P1 claims
  await maybeAutoClaim({
    page: fakePage({ counts: [0, 0, 1], claimResult: { status: 200, ok: true, claimedId: 't1', link: null, error: null, raw: '{}' } }),
    config: cfg({ projects: ['P1', 'P2'] }),
    project: { id: 'P1', name: 'P1' },
    state: s,
    allProjectIds: ALL,
    locked: true,
  });
  // Then: P2 in the same cycle
  const r = await maybeAutoClaim({
    page: fakePage({ counts: [1, 0, 2], claimResult: { status: 200, ok: true, claimedId: 't2', link: null, error: null, raw: '{}' } }),
    config: cfg({ projects: ['P1', 'P2'] }),
    project: { id: 'P2', name: 'P2' },
    state: s,
    allProjectIds: ALL,
    locked: true,
  });
  assert.match(r, /^spacing/);
  assert.equal(s.claimLog.length, 1, 'only the first project claimed');
});

// Real UUIDs: isTaskId rejects anything that is not one, so a placeholder like
// "T1" would be filtered out before any claim was attempted.
const T1 = '39f9a77f-ee48-4a21-a8cf-8ccd58c1ee0f';
const T2 = '9e8736f2-da0e-4fbf-a75f-781ac0cccf87';

/**
 * Page stub that supports TARGETED claims (task.claimTask), which the shared
 * fakePage above does not: it only answers claimNextTask.
 */
function targetedPage({ held = 0, heldIds = [], attempted = [], reply }) {
  return {
    async evaluate(fn, arg) {
      const src = fn.toString();
      if (src.includes('?.profile?.id')) return 'me';
      if (src.includes('listClaimedTasksForFellow')) {
        return { status: 200, activeCount: held, activeIds: heldIds, reworkIds: [], tasks: [], raw: undefined };
      }
      if (src.includes('task.claimTask')) {
        const id = arg?.taskId;
        attempted.push(id);
        return (
          reply || {
            status: 409,
            ok: false,
            serverConfirmed: false,
            claimedId: id,
            claimedTaskStatus: null,
            link: null,
            error: `Task ${id} already has an active claim by profile someone-else`,
            raw: '{}',
          }
        );
      }
      throw new Error('unexpected evaluate: ' + src.slice(0, 60));
    },
  };
}

test('a task the server says belongs to someone else is not attempted again', async () => {
  // Task 39f9a77f was attempted eight times across four windows, failing every
  // time with the same "already has an active claim by profile 1bb133bc",
  // because the cached listing kept offering it after it was taken. Attempts
  // spent re-fighting dead ids are attempts not spent on winnable tasks.
  const attempted = [];
  const state = freshState();
  const args = {
    page: targetedPage({ attempted }),
    config: cfg({ minSecondsBetweenClaims: 0 }),
    project,
    state,
    allProjectIds: ALL,
    locked: true,
    claimableTaskIds: [T1],
  };

  await maybeAutoClaim(args);
  assert.deepEqual(attempted, [T1], 'the first attempt should happen');
  assert.ok(state.deadTasks?.[T1] > Date.now(), 'T1 should be remembered as taken');

  const verdict = await maybeAutoClaim(args);
  assert.deepEqual(attempted, [T1], 'must not re-attempt a task known to be taken');
  assert.match(verdict, /all-listed-are-dead/);
});

test('the dead list expires, so a released task becomes claimable again', async () => {
  const attempted = [];
  const state = freshState();
  state.deadTasks = { [T1]: Date.now() - 1000 }; // expired
  await maybeAutoClaim({
    page: targetedPage({ attempted }),
    config: cfg({ minSecondsBetweenClaims: 0 }),
    project,
    state,
    allProjectIds: ALL,
    locked: true,
    claimableTaskIds: [T1],
  });
  assert.deepEqual(attempted, [T1], 'an expired entry must not block the task forever');
});

test('dead ids are skipped but live ones in the same listing are still tried', async () => {
  const attempted = [];
  const state = freshState();
  state.deadTasks = { [T1]: Date.now() + 60_000 };
  await maybeAutoClaim({
    page: targetedPage({ attempted }),
    config: cfg({ minSecondsBetweenClaims: 0 }),
    project,
    state,
    allProjectIds: ALL,
    locked: true,
    claimableTaskIds: [T1, T2],
  });
  assert.ok(!attempted.includes(T1), 'the known-dead id should be skipped');
  assert.ok(attempted.includes(T2), 'the untried id should still be attempted');
});

test('the cap is a rolling 24h window, not a calendar day', async () => {
  // The bug that made a whole morning futile: the portal allows 10 claims per
  // ROLLING 24 hours. Counting per calendar day reset the tally at local
  // midnight while the server's window was still full, so the bot raced flat
  // out for tasks the account could not accept. Claims made late "yesterday"
  // must still count now.
  const justUnder24h = new Date(Date.now() - 23 * 3600 * 1000).toISOString();
  const s = { ...freshState(), claimLog: [justUnder24h, justUnder24h, justUnder24h] };
  const r = await maybeAutoClaim({
    page: fakePage({ counts: [0, 0] }), config: cfg(), project, state: s, allProjectIds: ALL, locked: true,
  });
  assert.match(r, /^blocked: 24h cap 3\/3/, 'claims from 23h ago must still count');
});

test('a claim older than 24h no longer occupies a slot', async () => {
  const wellOver24h = new Date(Date.now() - 25 * 3600 * 1000).toISOString();
  const s = { ...freshState(), claimLog: [wellOver24h, wellOver24h, wellOver24h] };
  const r = await maybeAutoClaim({
    page: fakePage({ counts: [0, 0], claimResult: { status: 200, ok: true, serverConfirmed: false, claimedId: null, error: null, raw: '{}' } }),
    config: cfg(), project, state: s, allProjectIds: ALL, locked: true,
  });
  assert.ok(!/24h cap/.test(r), `aged-out claims must free the slot, got "${r}"`);
});

test('nextSlotFreesAt reports when the oldest live claim ages out', async () => {
  const { nextSlotFreesAt } = await import('./claim.mjs');
  const now = new Date('2026-09-14T09:00:00Z');
  const log = ['2026-09-13T12:30:00Z', '2026-09-13T14:00:00Z', '2026-09-12T01:00:00Z'];
  // The 09-12 entry is already outside the window and must be ignored.
  assert.equal(new Date(nextSlotFreesAt(log, now)).toISOString(), '2026-09-14T12:30:00.000Z');
  assert.equal(nextSlotFreesAt([], now), null);
});

test('the claimNextTask cooldown is parsed from the portal\'s own words', async () => {
  const { cooldownMsFrom } = await import('./claim.mjs');
  // The shape actually seen: a sentence, no Retry-After field.
  assert.equal(cooldownMsFrom({ error: 'Please wait 52 seconds before checking for tasks again.' }), 52_000);
  assert.equal(cooldownMsFrom({ raw: '{"message":"Please wait 7 seconds before checking for tasks again."}' }), 7_000);
  // The documented field wins when present.
  assert.equal(cooldownMsFrom({ retryAfterSeconds: 30 }), 30_000);
  // Unknown shape still yields a sane hold rather than hammering.
  assert.equal(cooldownMsFrom({ error: 'slow down' }), 60_000);
  // Never holds off absurdly long on a malformed value.
  assert.equal(cooldownMsFrom({ retryAfterSeconds: 99999 }), 300_000);
});

test('a rate-limited claim holds off instead of retrying, and raises no alarm', async () => {
  const state = freshState();
  const page = fakePage({
    counts: [0, 0],
    claimResult: {
      status: 429, ok: false, serverConfirmed: false, claimedId: null, error: null,
      raw: '[{"error":{"json":{"message":"Please wait 52 seconds before checking for tasks again.","code":-32029}}}]',
    },
  });
  const args = { page, config: cfg({ minSecondsBetweenClaims: 0 }), project, state, allProjectIds: ALL, locked: true };

  const first = await maybeAutoClaim(args);
  assert.match(first, /^retry:429/, 'a rate limit is the portal pacing us, not a failure');
  assert.ok(state.claimNextOkAt > Date.now() + 40_000, 'the wait it asked for should be recorded');

  // The next attempt must spend no request at all.
  const before = page._claimCalls.count;
  const second = await maybeAutoClaim(args);
  assert.match(second, /^cooldown:/, `expected a cooldown skip, got "${second}"`);
  assert.equal(page._claimCalls.count, before, 'must not call the endpoint while it is cooling down');
});
