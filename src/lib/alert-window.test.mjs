// High-alert windows: poll harder around a daily release slot.
//
// The 10-minute grid is the strike tiers' job. This covers the much coarser
// daily rhythm - the observed pattern is a big release near 23:30-23:40 IST on
// consecutive nights, where the uncertainty is tens of minutes rather than
// seconds, so a 12-second strike window could never cover it.
//
// The binding constraint is that the portal 429s the READ path at around 27-29
// polls a minute, and a 429 costs a 30 second blackout. Taking that blackout
// during the one window we tightened for would be strictly worse than never
// tightening at all, so the rate is clamped no matter what the config asks for.
import test from 'node:test';
import assert from 'node:assert/strict';

import { alertWindowFor, planGap, ALERT_MIN_GAP_MS, HOT_GAP_MS } from './strike.mjs';

const at = (hh, mm, ss = 0) => Date.UTC(2026, 8, 21, hh, mm, ss);
const W = [{ utc: '18:15', beforeMin: 15, afterMin: 20, pollSeconds: 1.5, why: 'nightly big release' }];

test('inside the window, outside it, and on each edge', () => {
  assert.ok(alertWindowFor(at(18, 15), W), 'dead centre');
  assert.ok(alertWindowFor(at(18, 0), W), 'the leading edge is inside');
  assert.ok(alertWindowFor(at(18, 35), W), 'the trailing edge is inside');
  assert.equal(alertWindowFor(at(17, 59), W), null, 'a minute early is outside');
  assert.equal(alertWindowFor(at(18, 36), W), null, 'a minute late is outside');
  assert.equal(alertWindowFor(at(6, 15), W), null, 'twelve hours away is outside');
});

test('a window spanning midnight still matches', () => {
  // 23:55 UTC with 15 minutes either side has to cover 00:05 the next day.
  const mid = [{ utc: '23:55', beforeMin: 15, afterMin: 15 }];
  assert.ok(alertWindowFor(Date.UTC(2026, 8, 21, 23, 58), mid), 'just before midnight');
  assert.ok(alertWindowFor(Date.UTC(2026, 8, 22, 0, 5), mid), 'just after midnight');
  assert.equal(alertWindowFor(Date.UTC(2026, 8, 22, 0, 25), mid), null, 'well past it');
});

test('the poll rate is clamped however greedy the config is', () => {
  // This is the guard that matters. 46/min is all the limiter gives polling,
  // and the portal has thrown 429s at 27-29/min.
  const greedy = [{ utc: '18:15', beforeMin: 5, afterMin: 5, pollSeconds: 0.05 }];
  const got = alertWindowFor(at(18, 15), greedy);
  assert.equal(got.gapMs, ALERT_MIN_GAP_MS, 'a 50ms request must be clamped, not honoured');
  assert.ok(ALERT_MIN_GAP_MS >= 1_300, 'the floor must keep polling under the 46/min cap');
  assert.ok(60_000 / ALERT_MIN_GAP_MS <= 46, `${(60_000 / ALERT_MIN_GAP_MS).toFixed(0)}/min would exceed the poll allowance`);
});

test('an alert window tightens the idle cadence but never loosens it', () => {
  // A window asking for 1.5s must not slow a bot already polling every 1s.
  const fast = planGap({ hot: false, schedule: null, idleGapMs: 1_000, now: at(18, 15), alertWindows: W });
  assert.equal(fast.gapMs, 1_000, 'the faster of the two wins');

  const slow = planGap({ hot: false, schedule: null, idleGapMs: 2_000, now: at(18, 15), alertWindows: W });
  assert.equal(slow.gapMs, 1_500, 'a 2s idle is tightened to the window rate');
  assert.equal(slow.tier, 'alert');
});

test('outside the window nothing changes', () => {
  const p = planGap({ hot: false, schedule: null, idleGapMs: 2_000, now: at(12, 0), alertWindows: W });
  assert.equal(p.gapMs, 2_000);
  assert.equal(p.tier, 'idle');
  assert.equal(p.alert, undefined);
});

test('a hot board still outranks an alert window', () => {
  // Tasks actually on the board beats any prediction about when they might be.
  const p = planGap({ hot: true, schedule: null, idleGapMs: 2_000, now: at(18, 15), alertWindows: W });
  assert.equal(p.gapMs, HOT_GAP_MS);
  assert.equal(p.tier, 'hot');
});

test('malformed or absent config is ignored rather than throwing', () => {
  // This runs in the poll loop; a bad config entry must not take the bot down.
  assert.equal(alertWindowFor(at(18, 15), null), null);
  assert.equal(alertWindowFor(at(18, 15), []), null);
  assert.equal(alertWindowFor(at(18, 15), [{ utc: 'tea time' }]), null);
  assert.equal(alertWindowFor(at(18, 15), [{}]), null);
  assert.equal(alertWindowFor(at(18, 15), [null]), null);
});

test('overlapping windows take the tightest', () => {
  const two = [
    { utc: '18:15', beforeMin: 30, afterMin: 30, pollSeconds: 1.9 },
    { utc: '18:20', beforeMin: 10, afterMin: 10, pollSeconds: 1.5 },
  ];
  assert.equal(alertWindowFor(at(18, 18), two).gapMs, 1_500, 'the narrower, faster window wins where they overlap');
  assert.equal(alertWindowFor(at(18, 40), two).gapMs, 1_900, 'outside the inner one, the outer still applies');
});
