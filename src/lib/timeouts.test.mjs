// Every portal request must carry a deadline.
//
// The requests run inside the signed-in page, and none of them had a timeout:
// the only deadlines anywhere were on full navigation. A hung request blocked
// the poll loop until the network gave up, producing the silent 9-18s stalls
// seen on 2026-09-16 — no error, nothing in the log. Between drops that is
// harmless; a stall starting five seconds before one eats the whole window.
//
// These are source-level checks on purpose. The fetch runs inside the browser
// page, so there is nothing to call directly from here; what matters is that
// every request is wired to an AbortController that actually fires.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const src = await readFile(new URL('./hai.mjs', import.meta.url), 'utf8');

/** The body of each exported function that talks to the portal. */
function bodyOf(name) {
  const i = src.indexOf('export async function ' + name);
  assert.ok(i >= 0, name + ' not found');
  const next = src.indexOf('\nexport ', i + 10);
  return src.slice(i, next === -1 ? src.length : next);
}

const REQUESTERS = ['checkAuth', 'getClaimableTasks', 'getClaimedCount', 'getSelfProfileId', 'claimTask', 'claimNextTask'];

test('every portal request passes an abort signal', () => {
  for (const name of REQUESTERS) {
    const b = bodyOf(name);
    const fetches = (b.match(/await fetch\(/g) || []).length;
    assert.ok(fetches >= 1, name + ' makes no request?');
    const signals = (b.match(/signal: ctl\.signal/g) || []).length;
    assert.equal(signals, fetches, name + ': ' + fetches + ' fetch(es) but ' + signals + ' signal(s)');
  }
});

test('every abort controller is actually armed with a timer', () => {
  for (const name of REQUESTERS) {
    const b = bodyOf(name);
    assert.match(b, /new AbortController\(\)/, name + ' has no controller');
    assert.match(b, /setTimeout\(\(\) => ctl\.abort\(\), timeoutMs\)/, name + ' never arms the abort');
  }
});

test('every timer is cleared, so a fast response leaves nothing pending', () => {
  for (const name of REQUESTERS) {
    const b = bodyOf(name);
    assert.match(b, /finally \{\s*clearTimeout\(timer\);/, name + ' leaks its timer');
  }
});

test('a timeout is passed in for each one, not left undefined', () => {
  for (const name of REQUESTERS) {
    const b = bodyOf(name);
    assert.match(b, /timeoutMs: (POLL|CLAIM|AUTH)_TIMEOUT_MS/, name + ' never receives a deadline');
  }
});

test('the deadlines are sane: polls tight, claims looser, all well under a drop window', () => {
  const val = (n) => {
    const m = new RegExp('const ' + n + ' = ([\\d_]+);').exec(src);
    assert.ok(m, n + ' not defined');
    return Number(m[1].replace(/_/g, ''));
  };
  const poll = val('POLL_TIMEOUT_MS');
  const claim = val('CLAIM_TIMEOUT_MS');
  const auth = val('AUTH_TIMEOUT_MS');
  // A poll must give up well inside the 12s strike window, or one stalled
  // request still costs the drop it was polling for.
  assert.ok(poll <= 4000, 'poll deadline ' + poll + 'ms is too slack to protect a drop window');
  assert.ok(poll >= 1500, 'poll deadline ' + poll + 'ms would abort healthy requests');
  // A claim may run longer: aborting one the server accepted creates an
  // ambiguity the reconcile then has to resolve.
  assert.ok(claim > poll, 'a claim must be given more room than a poll');
  assert.ok(claim <= 10000, 'claim deadline ' + claim + 'ms is longer than a whole drop window');
  assert.ok(auth >= poll && auth <= 10000, 'auth deadline ' + auth + 'ms is out of range');
});

test('a timed-out held-count read reports unknown, never zero', () => {
  // The catch must leave activeCount null. Reading an aborted request as "you
  // hold nothing" would let the bot claim straight past a real ceiling.
  const b = bodyOf('getClaimedCount');
  const c = b.slice(b.indexOf('} catch (e) {'));
  assert.match(c, /activeCount: null/, 'an aborted held-count read must not look like zero');
});

test('a timed-out auth check is inconclusive, never "expired"', () => {
  // Convicting the session on a network timeout would fire the re-login alert
  // and stand the claim path down for an hour over a transient blip.
  const b = bodyOf('checkAuth');
  const c = b.slice(b.indexOf('} catch {'));
  assert.match(c, /return 'unknown'/, 'a timed-out auth check must return unknown');
  assert.doesNotMatch(c.slice(0, 200), /return 'expired'/);
});
