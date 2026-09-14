// The rework block must be logged as a state change, not on every check.
process.env.HAI_BOT_REQ_LIMIT = '0';

import test from 'node:test';
import assert from 'node:assert/strict';

const { noteReworkBlock, clearReworkBlock } = await import('./claim.mjs');

test('an unchanged block is announced once, not every cycle', () => {
  const t0 = Date.now();
  assert.equal(noteReworkBlock('P1', ['a'], t0), true, 'first sighting should be logged');
  for (let i = 1; i <= 200; i++) {
    assert.equal(noteReworkBlock('P1', ['a'], t0 + i * 1000), false, `cycle ${i} should stay quiet`);
  }
});

test('a change in which tasks are blocking is announced', () => {
  const t0 = Date.now();
  noteReworkBlock('P2', ['a'], t0);
  assert.equal(noteReworkBlock('P2', ['a', 'b'], t0 + 1000), true, 'a new blocking task is news');
  assert.equal(noteReworkBlock('P2', ['b', 'a'], t0 + 2000), false, 'order alone is not a change');
});

test('a persisting block is repeated hourly, so it is not forgotten', () => {
  const t0 = Date.now();
  noteReworkBlock('P3', ['a'], t0);
  assert.equal(noteReworkBlock('P3', ['a'], t0 + 59 * 60_000), false);
  assert.equal(noteReworkBlock('P3', ['a'], t0 + 61 * 60_000), true);
});

test('once cleared, a recurrence is announced again', () => {
  const t0 = Date.now();
  noteReworkBlock('P4', ['a'], t0);
  assert.equal(noteReworkBlock('P4', ['a'], t0 + 1000), false);
  clearReworkBlock('P4');
  assert.equal(noteReworkBlock('P4', ['a'], t0 + 2000), true, 'the block returning is news');
});
