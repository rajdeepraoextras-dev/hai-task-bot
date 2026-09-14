// The request budget must never let routine polling starve a claim.
//
// At a 1s poll interval the loop asks for ~60 requests a minute against a
// ceiling of 52, so the limiter saturates and every caller queues — including
// the claim fired the instant a task appears, which is the one request whose
// latency decides the race.
process.env.HAI_BOT_REQ_LIMIT = '12'; // small, so the test is fast and exact

import test from 'node:test';
import assert from 'node:assert/strict';

const hai = await import('./hai.mjs');

const page = {
  async evaluate(fn) {
    const src = fn.toString();
    if (src.includes('?.profile?.id')) return 'p1';
    if (src.includes('profile.getSelf')) return 'ok';
    if (src.includes('hasClaimableTaskForFellow') || src.includes('getAllClaimableTasksForFellow')) {
      return { status: 200, hasClaimable: false, tasks: [], retryAfterSeconds: 0 };
    }
    if (src.includes('task.claimTask')) {
      return { status: 200, ok: true, serverConfirmed: true, claimedId: 'x', error: null, raw: '{}' };
    }
    return { status: 200 };
  },
};

/** Resolves 'done' if the call finishes quickly, 'blocked' if the limiter holds it. */
function raceAgainstBlock(promise, ms = 400) {
  return Promise.race([
    promise.then(() => 'done'),
    new Promise((r) => setTimeout(() => r('blocked'), ms)),
  ]);
}

test('polling stops short of the ceiling so a claim always has headroom', async () => {
  // Spend the polling allowance (limit 12 minus a reserve of 6).
  for (let i = 0; i < 6; i++) await hai.getClaimableTasks(page, 'P1');
  assert.equal(hai.requestBudget().used, 6, 'polls should have spent their allowance');

  // Polling is now AT its allowance, not merely below the overall ceiling.
  // Asserted through the reported cap rather than by issuing a blocked call:
  // a blocked request stays pending for the whole rate-limit window and hangs
  // the suite for a minute.
  const b = hai.requestBudget();
  assert.equal(b.used, b.pollLimit, 'polling should be at its cap, not just under the ceiling');
  assert.ok(b.pollLimit < b.limit, 'there must be headroom that polling cannot touch');

  // ...while a claim goes straight out, spending the reserve.
  const claim = await raceAgainstBlock(hai.claimTask(page, '39f9a77f-ee48-4a21-a8cf-8ccd58c1ee0f', 'p1'));
  assert.equal(claim, 'done', 'a claim must not queue behind polling');
});
