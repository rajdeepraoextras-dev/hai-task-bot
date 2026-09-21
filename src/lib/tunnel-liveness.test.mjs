// The tunnel must notice when it stops working without cloudflared exiting.
//
// Recovery used to hang entirely off child.on('exit'), which assumes a dead
// tunnel means a dead process. On 2026-09-21 the dashboard returned 522 and 000
// for about an hour while the local server answered 401 in milliseconds and
// cloudflared held a healthy pid. Nothing logged, nothing retried, and the
// GitHub Pages copy - the one link that is supposed to be stable - showed an
// empty dashboard with no explanation.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

import { tunnelAliveFromStatus } from './tunnel.mjs';

test('a refusal still proves the tunnel is routable', () => {
  // This is the whole subtlety. /healthz without a token is SUPPOSED to refuse;
  // the probe is asking whether Cloudflare reached the bot, not whether it
  // liked the request. Treating 401 as dead would recycle a healthy tunnel
  // every three minutes, forever.
  assert.equal(tunnelAliveFromStatus(401), true, 'an unauthenticated /healthz refusal means the path works');
  assert.equal(tunnelAliveFromStatus(200), true);
  assert.equal(tunnelAliveFromStatus(204), true);
  assert.equal(tunnelAliveFromStatus(404), true, 'even a wrong path proves the bot answered');
});

test('the edge failing to reach the bot counts as dead', () => {
  // Cloudflare's own family: 520 unknown, 521 origin down, 522 timed out,
  // 523 unreachable, 524 origin timeout. 522 is the one actually observed.
  for (const s of [500, 502, 503, 504, 520, 521, 522, 523, 524]) {
    assert.equal(tunnelAliveFromStatus(s), false, `HTTP ${s} must count as unreachable`);
  }
});

test('a transport failure is not mistaken for a live tunnel', () => {
  // No response at all: the probe records 0/undefined rather than a status.
  assert.equal(tunnelAliveFromStatus(0), false);
  assert.equal(tunnelAliveFromStatus(undefined), false);
  assert.equal(tunnelAliveFromStatus(null), false);
  assert.equal(tunnelAliveFromStatus(NaN), false);
});

test('the probe is wired to a timer and recycles only after repeated failure', async () => {
  const src = await readFile(new URL('./tunnel.mjs', import.meta.url), 'utf8');

  assert.match(src, /probeTimer = setInterval\(/, 'the probe must run on a timer, not once at startup');
  assert.match(src, /ok = tunnelAliveFromStatus\(r\.status\)/, 'the probe must use the tested rule');
  assert.match(
    src,
    /if \(probeFails < PROBE_FAILS_TO_RECYCLE\) return;/,
    'one failed probe is a blip; recycling on it would fight a flaky edge',
  );
  assert.match(src, /child\.kill\(\)/, 'recycling works by killing cloudflared so the exit handler respawns it');

  // A probe with no timeout would hang forever against a black-holed edge and
  // the interval would pile up requests behind it.
  assert.match(src, /new AbortController\(\)/);
  assert.match(src, /setTimeout\(\(\) => ac\.abort\(\), PROBE_TIMEOUT_MS\)/);

  // And it must stop when the bot does, or shutdown hangs on a live interval.
  assert.match(src, /clearInterval\(probeTimer\)/);
});

test('the recycle interval is long enough not to fight a flaky edge', async () => {
  const src = await readFile(new URL('./tunnel.mjs', import.meta.url), 'utf8');
  const every = Number(/const PROBE_EVERY_MS = ([0-9_]+);/.exec(src)?.[1].replace(/_/g, ''));
  const fails = Number(/const PROBE_FAILS_TO_RECYCLE = (\d+);/.exec(src)?.[1]);
  const timeout = Number(/const PROBE_TIMEOUT_MS = ([0-9_]+);/.exec(src)?.[1].replace(/_/g, ''));

  assert.ok(Number.isFinite(every) && Number.isFinite(fails) && Number.isFinite(timeout));
  assert.ok(timeout < every, 'a probe must finish before the next one starts, or they stack up');
  assert.ok(every * fails >= 120_000, 'give a wobbling edge at least two minutes before recycling');
  assert.ok(every * fails <= 600_000, 'but do not leave the dashboard dark for more than ten minutes');
});
