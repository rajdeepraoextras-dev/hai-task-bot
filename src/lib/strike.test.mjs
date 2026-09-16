// The live poll cadence: what the watch loop actually sleeps between cycles.
process.env.HAI_BOT_REQ_LIMIT = '0';

import test from 'node:test';
import assert from 'node:assert/strict';
import { planGap, STRIKE_TIERS, HOT_GAP_MS } from './strike.mjs';
import { nextDropAt } from './schedule.mjs';

const T = (iso) => Date.parse(iso);
const S = { locked: true, periodMs: 600_000, phaseMs: 5_700 };
const IDLE = 2_000;
const at = (iso, over = {}) => planGap({ hot: false, schedule: S, idleGapMs: IDLE, now: T(iso), ...over });

test('a hot board overrides everything', () => {
  const p = planGap({ hot: true, schedule: S, idleGapMs: IDLE, now: T('2026-09-16T07:03:00Z') });
  assert.equal(p.tier, 'hot');
  assert.equal(p.gapMs, HOT_GAP_MS);
  assert.ok(HOT_GAP_MS <= 1200, 'hot polling must be at least as fast as it was');
});

test('unlocked or disabled falls back to the configured interval, never slower', () => {
  assert.equal(planGap({ hot: false, schedule: { locked: false }, idleGapMs: IDLE }).gapMs, IDLE);
  assert.equal(planGap({ hot: false, schedule: null, idleGapMs: IDLE }).gapMs, IDLE);
  assert.equal(at('2026-09-16T07:10:05.700Z', { strikePolling: false }).gapMs, IDLE);
});

test('the strike tier covers the drop instant, an early drop, and the seconds after', () => {
  // Drops land ~5.7s past the boundary with a few seconds of jitter; the
  // wins in the log came at +0.3s and +1.9s after the instant, the wipeouts at
  // +4s and later. All of that must sit inside the fast tier.
  for (const off of [-5000, -3000, -600, 0, 300, 1900, 4000, 7000]) {
    const p = planGap({ hot: false, schedule: S, idleGapMs: IDLE, now: T('2026-09-16T07:10:05.700Z') + off });
    assert.equal(p.tier, 'strike', `${off}ms from the drop should be strike, got ${p.tier}`);
    assert.ok(p.gapMs <= 400, `strike gap ${p.gapMs} must be sub-second`);
  }
});

test('the run-up slows down and the rest of the period stays at the configured interval', () => {
  assert.equal(at('2026-09-16T07:09:30Z').tier, 'approach');
  assert.ok(at('2026-09-16T07:09:30Z').gapMs > IDLE, 'approach banks budget for the burst');
  // Mid-period: an off-grid arrival must still be found within the normal interval.
  const mid = at('2026-09-16T07:05:00Z');
  assert.equal(mid.gapMs, IDLE, 'between drops the configured interval applies, not a relaxed one');
  // After the tail: back to the configured interval.
  assert.equal(at('2026-09-16T07:10:20Z').gapMs, IDLE);
});

test('the trailing minute at the drop leaves room for a full claim volley', () => {
  // hai.mjs lets polling use 46 of the 52 requests per minute and reserves 6
  // for claims. In the minute ending at the drop instant plus the tail, the
  // strike burst plus approach plus bookkeeping (a held refresh every 12s and
  // one auth check) must fit inside the polling allowance, or the limiter
  // delays polls exactly when they matter.
  const drop = nextDropAt(S, T('2026-09-16T07:00:00Z'));
  const tail = STRIKE_TIERS[0].tailMs;
  const windowEnd = drop + tail;
  const windowStart = windowEnd - 60_000;
  let t = windowStart - 30_000; // start earlier so the cadence is settled by windowStart
  const polls = [];
  while (t < windowEnd) {
    polls.push(t);
    t += planGap({ hot: false, schedule: S, idleGapMs: IDLE, now: t }).gapMs;
  }
  const inWindow = polls.filter((x) => x >= windowStart).length;
  const bookkeeping = 5 + 1;
  assert.ok(
    inWindow + bookkeeping <= 46,
    `${inWindow} polls + ${bookkeeping} bookkeeping in the drop minute exceeds the 46/min polling allowance`,
  );
  // ...and it is still a real burst: many more polls than uniform 2s would give.
  const strikePolls = polls.filter((x) => x >= drop - STRIKE_TIERS[0].leadMs && x <= windowEnd).length;
  assert.ok(strikePolls >= 25, `only ${strikePolls} polls in the strike window`);
});

test('the approach never sleeps past the opening edge of the strike window', () => {
  // Taken at -5.5s a plain 6s approach gap would wake at +0.5s. The plan must
  // instead land the next poll just inside the window, before the drop.
  const drop = nextDropAt(S, T('2026-09-16T07:00:00Z'));
  for (const before of [5_500, 7_000, 9_000, 11_000]) {
    const now = drop - before;
    const p = planGap({ hot: false, schedule: S, idleGapMs: IDLE, now });
    const wake = now + p.gapMs;
    assert.ok(wake <= drop - STRIKE_TIERS[0].leadMs + 100, `from -${before}ms the loop wakes at ${wake - drop}ms, past the window edge`);
  }
  // ...and once inside, the strike cadence applies from the first poll.
  const edge = planGap({ hot: false, schedule: S, idleGapMs: IDLE, now: drop - STRIKE_TIERS[0].leadMs + 60 });
  assert.equal(edge.tier, 'strike');
});

test('the strike window opens before the fitted instant so an early drop is still caught', () => {
  const lead = STRIKE_TIERS[0].leadMs;
  assert.ok(lead >= 4000, 'drops have arrived up to ~4s before the fitted phase');
  assert.ok(STRIKE_TIERS[0].tailMs >= lead, 'the claimable seconds are all after the instant');
});

test('the watch loop reads strikePolling from autoClaim, where config.mjs puts it', async () => {
  // It was read as config.strikePolling, which is always undefined. planGap's
  // default made that behave as "on", so the switch silently did nothing.
  const { readFile } = await import('node:fs/promises');
  const src = await readFile(new URL('../watch.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(src, /config\.strikePolling/, 'strikePolling does not live at the top level of config');
  assert.match(src, /strikePolling: config\.autoClaim\.strikePolling !== false/);
});
