// The held snapshot must never be stale at the moment a batch lands.
process.env.HAI_BOT_REQ_LIMIT = '0';

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

const src = await readFile(path.join(import.meta.dirname, 'check.mjs'), 'utf8');

/** Reads `const NAME = N * 1000;` out of check.mjs. */
function constMs(name) {
  const m = new RegExp('const ' + name + ' = (\\d+) \\* 1000;').exec(src);
  assert.ok(m, `${name} not found in check.mjs`);
  return Number(m[1]) * 1000;
}

test('the constants are actually being read', () => {
  // Guards the parser itself: a regex that matches nothing would make both
  // checks below vacuous rather than failing loudly.
  assert.ok(constMs('HELD_REFRESH_MS') > 0);
  assert.ok(constMs('HELD_HOT_REFRESH_MS') > 0);
});

test('the idle refresh is faster than the hot threshold it must satisfy', () => {
  // When tasks appear the requirement tightens to HELD_HOT_REFRESH_MS. If the
  // idle interval is longer than that, the snapshot is guaranteed stale exactly
  // when a batch lands, and a blocking held-count read lands between seeing the
  // tasks and claiming them — on the one request whose latency decides the race.
  const idle = constMs('HELD_REFRESH_MS');
  const hot = constMs('HELD_HOT_REFRESH_MS');
  assert.ok(
    idle < hot,
    `idle refresh ${idle}ms must be shorter than the hot threshold ${hot}ms, ` +
      'or every batch finds a stale snapshot',
  );
});

test('the refresh rate stays affordable', () => {
  // It buys latency with requests; past a point that starves polling.
  const perMinute = 60000 / constMs('HELD_REFRESH_MS');
  assert.ok(perMinute <= 10, `${perMinute}/min of held reads is too much of the budget`);
});
