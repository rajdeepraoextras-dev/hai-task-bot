// A paused project must stop the bot, not speed it up.
//
// 2026-09-25: Project Dynamo was paused. The portal kept listing tasks - four
// were on the board - but every claim returned
//   HTTP 403 {"message":"PROJECT_PAUSED","code":-32003,"data":{"code":"FORBIDDEN"}}
// The bot had no concept of this. A non-empty board made the cycle "hot", so it
// came straight back, fired another volley of four, collected four more 403s
// classified as "server error(s)", and would have done that indefinitely.
import test from 'node:test';
import assert from 'node:assert/strict';

const {
  isPausedResponse,
  notePaused,
  noteActive,
  statusOf,
  claimAllowed,
  PROBE_EVERY_MS,
  PROVES_ACTIVE,
} = await import('./project-status.mjs');

const PID = 'a1d39753-ae51-41df-8c86-2b7e73c6bd6b';
const NOW = 1_700_000_000_000;
// The real response, verbatim from data/bot.log.
const PAUSED = {
  status: 403,
  error: 'PROJECT_PAUSED',
  raw: '[{"error":{"json":{"message":"PROJECT_PAUSED","code":-32003,"data":{"code":"FORBIDDEN","httpStatus":403}}}}]',
};

test('it recognises the portal saying PROJECT_PAUSED', () => {
  assert.equal(isPausedResponse(PAUSED), true);
  assert.equal(isPausedResponse({ status: 403, raw: 'PROJECT_PAUSED' }), true);
});

test('a bare 403 is NOT a paused project', () => {
  // 403 also covers an expired session and permission problems. Treating those
  // as "paused" would silently stop claiming for the wrong reason.
  assert.equal(isPausedResponse({ status: 403, error: 'UNAUTHORIZED' }), false);
  assert.equal(isPausedResponse({ status: 403, error: 'FORBIDDEN' }), false);
  assert.equal(isPausedResponse({ status: 409, error: 'PROJECT_PAUSED' }), false, 'wrong status');
  assert.equal(isPausedResponse(null), false);
});

test('claiming is allowed until the portal says otherwise', () => {
  const st = {};
  assert.deepEqual(claimAllowed(st, PID, NOW), { allowed: true, probe: false });
});

test('THE case: once paused, claiming stops', () => {
  const st = {};
  notePaused(st, PID, NOW);
  const g = claimAllowed(st, PID, NOW + 1000);
  assert.equal(g.allowed, false, 'a paused project must not be claimed against');
  assert.equal(statusOf(st, PID, NOW + 1000).paused, true);
});

test('but it probes again later, so a resumed project is noticed', () => {
  const st = {};
  notePaused(st, PID, NOW);
  assert.equal(claimAllowed(st, PID, NOW + PROBE_EVERY_MS - 1000).allowed, false);
  const g = claimAllowed(st, PID, NOW + PROBE_EVERY_MS + 1000);
  assert.equal(g.allowed, true, 'the probe must be allowed through');
  assert.equal(g.probe, true, 'and be marked as a probe');
});

test('a successful probe lifts the pause immediately', () => {
  const st = {};
  notePaused(st, PID, NOW);
  noteActive(st, PID, NOW + PROBE_EVERY_MS);
  assert.equal(statusOf(st, PID, NOW).paused, false);
  assert.deepEqual(claimAllowed(st, PID, NOW + PROBE_EVERY_MS + 1), { allowed: true, probe: false });
});

test('repeated refusals do not restart the paused-since clock', () => {
  // The dashboard shows "paused for N min"; if every refusal reset `since` it
  // would sit at zero forever and hide how long this has been going on.
  const st = {};
  notePaused(st, PID, NOW);
  notePaused(st, PID, NOW + 60_000);
  notePaused(st, PID, NOW + 120_000);
  const s = statusOf(st, PID, NOW + 120_000);
  assert.equal(s.pausedForSec, 120, 'measured from the FIRST refusal');
  assert.equal(s.refusals, 3);
});

test('status survives a restart, because it lives in state', () => {
  // The bot reloads state.json on boot. If the pause were in-memory only, every
  // restart would resume hammering a paused project.
  const st = {};
  notePaused(st, PID, NOW);
  const roundTripped = JSON.parse(JSON.stringify(st));
  assert.equal(claimAllowed(roundTripped, PID, NOW + 1000).allowed, false);
  assert.equal(statusOf(roundTripped, PID, NOW + 1000).paused, true);
});

test('an unknown project is not reported as paused', () => {
  const s = statusOf({}, PID, NOW);
  assert.equal(s.paused, false);
  assert.equal(s.known, false);
});

test('a resume raises a LOUD alert, not just a log line', async () => {
  // The pause message is informational - Telegram is fine. The RESUME is the
  // one worth waking for: tasks became claimable again at that instant, and
  // the point of noticing early is being there for the first drop after it.
  // So it goes through the same fan-out as a claim, which includes Pushover -
  // the only channel that beats a silenced phone.
  const { readFile } = await import('node:fs/promises');
  const check = await readFile(new URL('./check.mjs', import.meta.url), 'utf8');

  assert.match(check, /loudClaimAlert\(/, 'a resume must use the loud path');
  assert.match(check, /'Project resumed'/, 'with a clear title');
  // It must fire ONLY on a real paused -> active transition, never on every
  // successful claim, or it becomes noise and gets muted.
  assert.match(
    check,
    /const wasPaused = !!state\.projectStatus\?\.\[project\.id\]\?\.paused;/,
    'the transition must be captured BEFORE noteActive clears it',
  );
  assert.match(check, /if \(wasPaused\) \{/, 'and gated on it');

  const claim = await readFile(new URL('./claim.mjs', import.meta.url), 'utf8');
  assert.match(claim, /^export function loudClaimAlert\(/m, 'loudClaimAlert must be exported to be reused');
  // And it must still reach both channels.
  const start = claim.indexOf('export function loudClaimAlert');
  const body = claim.slice(start, claim.indexOf('\n}', start));
  assert.match(body, /telegramClaimChatId/);
  assert.match(body, /pushoverAlert\(/);
});

test('THE false alarm: a failed held-count read is not proof of a resume', () => {
  // 2026-09-26 06:14, verbatim from data/bot.log:
  //   06:14:10.356  autoclaim: a claimed-count read failed, not claiming [0]
  //   06:14:10.570  project a1d39753: claiming works again after 1557 min paused
  //   06:14:15.200  autoclaim: the portal said: "PROJECT_PAUSED" x6
  // maybeAutoClaim bailed before ever posting a claim, so the portal said
  // nothing - yet the gate read that as a resume and fired the loud alert.
  assert.equal(
    PROVES_ACTIVE.has('claimed-count-unavailable'),
    false,
    'the claim endpoint was never called, so this proves nothing',
  );
});

test('no outcome that skips the network can lift a pause', () => {
  // Every one of these returns before a claim is posted. The original gate was
  // `claimResult !== 'project-paused'`, so all of them cleared the pause.
  for (const local of [
    'claimed-count-unavailable',
    'all-taken',
    'cooldown',
    'rework-would-trap',
    'dry-run',
    'already-held',
    'needs-fix',
    'disabled',
    'not-configured',
    'blocked: local state unreadable',
    'error',
    'uncertain:0',
    'throttled',
  ]) {
    assert.equal(PROVES_ACTIVE.has(local), false, `${local} must not count as a resume`);
  }
});

test('but a real answer from the claim endpoint DOES lift it', () => {
  // Otherwise the bot stays paused forever and the whole probe is pointless.
  for (const answered of ['claimed', 'refused', 'lost-race']) {
    assert.equal(PROVES_ACTIVE.has(answered), true, `${answered} is a real portal response`);
  }
});

test('every allowlisted outcome is still a real return value in claim.mjs', async () => {
  // The wedge this guards: rename 'lost-race' in claim.mjs and PROVES_ACTIVE
  // silently stops matching, so a resumed project is never noticed and the bot
  // sits paused indefinitely. A rename must break this test, loudly.
  const { readFile } = await import('node:fs/promises');
  const claim = await readFile(new URL('./claim.mjs', import.meta.url), 'utf8');
  for (const v of PROVES_ACTIVE) {
    assert.match(claim, new RegExp(`return '${v}';`), `claim.mjs no longer returns '${v}'`);
  }
});

test('the resume gate is an allowlist, not a denylist', async () => {
  const { readFile } = await import('node:fs/promises');
  const check = await readFile(new URL('./check.mjs', import.meta.url), 'utf8');
  assert.match(
    check,
    /^\s*if \(gate\.probe && PROVES_ACTIVE\.has\(claimResult\)\) \{$/m,
    'the gate must test membership, un-negated',
  );
  assert.doesNotMatch(
    check,
    /gate\.probe && claimResult !== 'project-paused'/,
    'the denylist that caused the false alarm must be gone',
  );
});

test('the claim path is actually wired to this', async () => {
  // Wiring, not behaviour: if the detection is lost the bot silently goes back
  // to firing volleys into a 403.
  const { readFile } = await import('node:fs/promises');
  const claim = await readFile(new URL('./claim.mjs', import.meta.url), 'utf8');
  // Match the whole guard, anchored. A loose /isPausedResponse\(res\)/ still
  // matches `if (false && isPausedResponse(res))`, so it would pass against a
  // disabled check - which is exactly what happened the first time this was
  // written.
  assert.match(claim, /^\s*if \(isPausedResponse\(res\)\) \{$/m, 'claim.mjs must detect it, un-negated');
  assert.match(claim, /^\s*return 'project-paused';$/m, 'and report it distinctly');

  const check = await readFile(new URL('./check.mjs', import.meta.url), 'utf8');
  assert.match(check, /^\s*const gate = claimAllowed\(state, project\.id, Date\.now\(\)\);$/m, 'check.mjs must gate on it');
  assert.match(check, /^\s*claimResult !== 'project-paused' &&$/m, 'and a paused project must never be hot');
});
