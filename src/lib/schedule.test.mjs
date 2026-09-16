process.env.HAI_BOT_REQ_LIMIT = '0';

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  recordDrop,
  circularPhase,
  inferSchedule,
  nextDropAt,
  msToNearestDrop,
  pollGapMs,
  describeSchedule,
  robustPhase,
  MAX_DROPS,
} from './schedule.mjs';

const T = (iso) => Date.parse(iso);

test('recordDrop keeps finite values and caps the series', () => {
  let d = [];
  for (let i = 0; i < MAX_DROPS + 10; i++) d = recordDrop(d, i * 600_000);
  assert.equal(d.length, MAX_DROPS);
  assert.equal(d[d.length - 1], (MAX_DROPS + 9) * 600_000);
});

test('recordDrop collapses the repeat detections of one batch', () => {
  // A single batch is seen by several consecutive polls seconds apart; counting
  // each one would drag the inferred phase toward however long it lingered.
  let d = recordDrop([], T('2026-09-13T15:00:10Z'));
  d = recordDrop(d, T('2026-09-13T15:00:12Z'));
  d = recordDrop(d, T('2026-09-13T15:00:13Z'));
  assert.equal(d.length, 1);
  d = recordDrop(d, T('2026-09-13T15:10:11Z'));
  assert.equal(d.length, 2);
});

test('recordDrop ignores non-finite input', () => {
  assert.deepEqual(recordDrop([], NaN), []);
  assert.deepEqual(recordDrop(undefined, undefined), []);
});

test('circularPhase handles the wrap point', () => {
  // Two drops 2s apart straddling the period boundary. An arithmetic mean of
  // (t % P) would land half a period away from both.
  const P = 600_000;
  const fit = circularPhase([10 * P - 1000, 11 * P + 1000], P);
  const phase = fit.phaseMs;
  const distToZero = Math.min(phase, P - phase);
  assert.ok(distToZero < 2000, `phase ${phase} should sit near the boundary, not mid-period`);
  assert.ok(fit.spreadMs < 5000);
});

test('inferSchedule locks onto the real drop times from the log', () => {
  // First detection of each batch, lifted verbatim from data/bot.log.
  const observed = [
    '2026-09-13T15:00:10.674Z',
    '2026-09-13T15:10:11.909Z',
    '2026-09-13T15:20:13.336Z',
    '2026-09-13T15:30:12.810Z',
    '2026-09-13T15:40:12.332Z',
    '2026-09-13T15:50:11.877Z',
    '2026-09-13T16:00:10.418Z',
    '2026-09-13T16:10:09.236Z',
    '2026-09-13T16:20:08.161Z',
  ].map(T);

  const s = inferSchedule(observed);
  assert.equal(s.locked, true);
  // The true grid, not one of its divisors: 60s and 300s also fit these points
  // tightly, and choosing either would arm several times per real drop.
  assert.equal(s.periodMs, 600_000);
  assert.ok(s.spreadMs < 5000, `spread ${s.spreadMs} should be tight`);
  assert.ok(s.r > 0.99, `concentration ${s.r} should be near 1`);

  // Predicted instant should sit within a couple of seconds of the observations.
  const off = ((observed[0] % s.periodMs) + s.periodMs) % s.periodMs;
  const diff = Math.abs(off - s.phaseMs);
  assert.ok(Math.min(diff, s.periodMs - diff) < 4000);
});

test('inferSchedule refuses to lock on too few samples', () => {
  const s = inferSchedule([0, 600_000]);
  assert.equal(s.locked, false);
  assert.match(s.reason, /not enough/);
});

test('inferSchedule refuses to lock on scattered drops', () => {
  // Deliberately irregular: no candidate period should fit.
  const s = inferSchedule([0, 71_000, 143_500, 400_000, 913_000, 1_000_000, 1_777_000]);
  assert.equal(s.locked, false);
  assert.match(s.reason, /do not fit/);
});

test('unlocked schedules fall back to uniform polling, never to silence', () => {
  const s = { locked: false };
  const g = pollGapMs(s, Date.now(), { idleGapMs: 9000, lockedIdleGapMs: 60_000 });
  assert.equal(g.armed, false);
  // The caller's uniform interval, NOT the relaxed locked-idle gap: losing the
  // lock must never be worse than never having had one.
  assert.equal(g.gapMs, 9000);
  assert.equal(g.reason, 'unlocked');
  assert.equal(nextDropAt(s, Date.now()), null);
  assert.equal(msToNearestDrop(s, Date.now()), null);
});

test('nextDropAt lands on the following drop, never in the past', () => {
  const s = { locked: true, periodMs: 600_000, phaseMs: 10_000 };
  const now = T('2026-09-13T15:03:00Z');
  const n = nextDropAt(s, now);
  assert.equal(new Date(n).toISOString(), '2026-09-13T15:10:10.000Z');
  assert.ok(n >= now);

  // Exactly on a drop: that same instant counts, rather than skipping a period.
  assert.equal(nextDropAt(s, T('2026-09-13T15:10:10Z')), T('2026-09-13T15:10:10Z'));
});

test('msToNearestDrop stays negative just after a drop, so the window survives it', () => {
  const s = { locked: true, periodMs: 600_000, phaseMs: 10_000 };
  const justAfter = T('2026-09-13T15:10:13Z');
  const d = msToNearestDrop(s, justAfter);
  assert.ok(d < 0, 'should refer back to the drop that just happened');
  assert.equal(d, -3000);
});

test('the strike tier covers the exact window where races are won and lost', () => {
  const s = { locked: true, periodMs: 600_000, phaseMs: 10_000 };
  const at = (iso) => pollGapMs(s, T(iso));

  // Every win in the log was detected ~6s past the boundary; every wipeout 9s+.
  assert.equal(at('2026-09-13T15:10:10Z').tier, 'strike'); // the instant itself
  assert.equal(at('2026-09-13T15:10:16Z').tier, 'strike'); // +6s, the winning zone
  assert.equal(at('2026-09-13T15:10:08Z').tier, 'strike'); // 2s early
  // The old uniform cadence was 2000ms; strike has to be several times tighter
  // to be worth the complexity.
  assert.ok(at('2026-09-13T15:10:10Z').gapMs * 5 <= 2000, 'strike must be >=5x tighter than uniform polling');
});

test('gap widens with distance and returns to idle between drops', () => {
  const s = { locked: true, periodMs: 600_000, phaseMs: 10_000 };
  const at = (iso) => pollGapMs(s, T(iso), { idleGapMs: 12_000 });

  assert.equal(at('2026-09-13T15:10:20Z').tier, 'near'); // +10s
  assert.equal(at('2026-09-13T15:10:30Z').tier, 'approach'); // +20s
  const dead = at('2026-09-13T15:05:00Z'); // mid-period, nothing due
  assert.equal(dead.armed, false);
  assert.equal(dead.reason, 'between drops');

  // Monotonic: never tighter further from the drop.
  const gaps = ['15:10:10', '15:10:16', '15:10:20', '15:10:30', '15:05:00'].map(
    (t) => at(`2026-09-13T${t}Z`).gapMs,
  );
  for (let i = 1; i < gaps.length; i++) assert.ok(gaps[i] >= gaps[i - 1], `gap ${i} narrowed: ${gaps}`);
});

test('the window reaches further after the drop than before it', () => {
  // Polling before a drop finds an empty board; the claimable seconds are all
  // on the far side of the boundary. Checked through the tier boundaries
  // rather than by reading the constants back.
  const s = { locked: true, periodMs: 600_000, phaseMs: 10_000 };
  for (const tier of ['strike', 'near']) {
    const reachBefore = probeReach(s, tier, -1);
    const reachAfter = probeReach(s, tier, +1);
    assert.ok(reachAfter > reachBefore, `${tier}: tail ${reachAfter}ms should exceed lead ${reachBefore}ms`);
  }
});

/** How far either side of the drop a tier still applies (ms). dir -1 = before. */
function probeReach(s, tier, dir) {
  const drop = nextDropAt(s, T('2026-09-13T15:00:00Z'));
  let last = 0;
  for (let off = 0; off <= 60_000; off += 100) {
    if (pollGapMs(s, drop + dir * off).tier === tier) last = off;
  }
  return last;
}

test('a full period stays inside the request budget', () => {
  // The whole point is concentrating ~52 req/min into the window. If a single
  // period costs far more than that, the limiter throttles exactly when it
  // matters most and the optimisation is self-defeating.
  const s = { locked: true, periodMs: 600_000, phaseMs: 10_000 };
  const start = T('2026-09-13T15:00:00Z');
  let t = start;
  let polls = 0;
  while (t < start + s.periodMs) {
    t += pollGapMs(s, t, { idleGapMs: 12_000 }).gapMs;
    polls++;
    assert.ok(polls < 5000, 'gap schedule failed to advance');
  }
  // Budget is per-minute; the burst is what has to fit.
  // Modelled with the real between-drops gap, not a relaxed one: the burst has
  // to fit ALONGSIDE yesterday's cadence, not instead of it.
  let burst = 0;
  let b = T('2026-09-13T15:09:45Z');
  const burstEnd = b + 60_000;
  while (b < burstEnd) {
    b += pollGapMs(s, b, { idleGapMs: 2_500, lockedIdleGapMs: 2_500 }).gapMs;
    burst++;
  }
  assert.ok(burst <= 52, `burst minute uses ${burst} requests, over the 52/min budget`);
});

test('describeSchedule reports both states without throwing', () => {
  const s = { locked: true, periodMs: 600_000, phaseMs: 10_000, spreadMs: 1500, samples: 9 };
  const d = describeSchedule(s, T('2026-09-13T15:05:00Z'));
  assert.match(d, /every 10m/);
  assert.match(d, /9 samples/);
  // Mid-period the nearest drop is behind us, but "next" must still be ahead.
  assert.doesNotMatch(d, /next in -/, `countdown went negative: ${d}`);
  assert.match(describeSchedule({ locked: false, reason: 'no data', samples: 0 }), /unlocked/);
});

test('robustPhase fits the cluster and ignores off-grid stragglers', () => {
  const P = 600_000;
  // Six on-grid drops around +10s, plus three real-but-unscheduled arrivals.
  // Those mid-period events are in the log (+49s, +92s, +413s) and are window
  // reopenings, not batches.
  const grid = [0, 1, 2, 3, 4, 5].map((k) => k * P + 10_000 + (k % 3) * 400);
  const strays = [6 * P + 49_000, 7 * P + 92_000, 8 * P + 413_000];
  const fit = robustPhase([...grid, ...strays], P);

  assert.equal(fit.inliers, 6);
  assert.equal(fit.total, 9);
  assert.ok(Math.abs(fit.phaseMs - 10_400) < 1500, `phase ${fit.phaseMs} pulled off the cluster`);
});

test('a plain circular mean would be dragged off the grid by those strays', () => {
  // Guards the reason robustPhase exists: if this ever stops being true the
  // extra machinery is dead weight.
  const P = 600_000;
  const grid = [0, 1, 2, 3, 4, 5].map((k) => k * P + 10_000);
  const strays = [6 * P + 49_000, 7 * P + 92_000, 8 * P + 413_000];
  const naive = circularPhase([...grid, ...strays], P);
  const robust = robustPhase([...grid, ...strays], P);
  const err = (f) => Math.abs(f.phaseMs - 10_000);
  // The strike window is only a few seconds wide, so seconds of phase error
  // are the difference between hitting the drop and missing it entirely.
  assert.ok(err(robust) < 500, `robust should sit on the cluster, was ${err(robust)}ms`);
  assert.ok(err(naive) > 2000, `naive should be dragged off, was only ${err(naive)}ms`);
  // On the real 60-drop history the naive fit is worse still: it fails the
  // concentration check outright and never locks at all.
});

test('the real log history locks onto the ten-minute grid', () => {
  // Regression guard for the actual production data: 203 arrivals, of which a
  // meaningful minority are off-grid.
  const P = 600_000;
  const onGrid = Array.from({ length: 20 }, (_, k) => k * P + 9_500 + ((k * 811) % 4000) - 2000);
  const offGrid = [3 * P + 413_500, 5 * P + 97_100, 9 * P + 123_000, 12 * P + 146_900, 15 * P + 49_900];
  const s = inferSchedule([...onGrid, ...offGrid].sort((a, b) => a - b));
  assert.equal(s.locked, true);
  assert.equal(s.periodMs, P);
  assert.ok(s.inlierRatio >= 0.5);
  assert.ok(Math.abs(s.phaseMs - 9_500) < 3000, `phase ${s.phaseMs}`);
});

test('a majority of off-grid noise refuses to lock', () => {
  // Inlier ratio is the guard: mostly-noise must not produce a confident phase
  // that sends the burst to the wrong instant.
  const P = 600_000;
  const grid = [0, 1, 2].map((k) => k * P + 10_000);
  const noise = Array.from({ length: 12 }, (_, k) => (k + 4) * P + ((k * 97_337) % P));
  const s = inferSchedule([...grid, ...noise].sort((a, b) => a - b));
  assert.equal(s.locked, false);
});

test('the strike window opens before the predicted drop, not after it', () => {
  // The 16:50 failure: the drop landed ~5s earlier than the fitted phase, the
  // strike window opened after it, and the batch was caught only at `near`
  // cadence and lost. A window that opens late is worth nothing, so it must
  // cover a drop arriving several seconds early.
  const s = { locked: true, periodMs: 600_000, phaseMs: 10_000 };
  for (const early of [1000, 3000, 5000]) {
    const g = pollGapMs(s, T('2026-09-13T16:50:10Z') - early);
    assert.equal(g.tier, 'strike', `a drop ${early / 1000}s early must still be in strike`);
  }
});

test('a window id keyed on the nearest drop is stable across the drop instant', () => {
  // The strike window spans the drop, so anything keyed on the NEXT drop rolls
  // over mid-window and re-arms a budget that was meant to be spent. Seen live
  // at 08:10: strike 1/12, then strike 1/12 again, then strike 2/12.
  const s = { locked: true, periodMs: 600_000, phaseMs: 10_000 };
  const drop = T('2026-09-14T08:10:10Z');
  const idAt = (ms) => Math.round((ms + msToNearestDrop(s, ms)) / 1000);

  const before = idAt(drop - 2000);
  const atDrop = idAt(drop);
  const after = idAt(drop + 5000);
  assert.equal(before, atDrop, 'id must not change as the drop arrives');
  assert.equal(atDrop, after, 'id must not change once the drop has passed');

  // ...but it must still differ for the following window.
  assert.notEqual(idAt(drop + s.periodMs), atDrop);

  // The old keying (next drop) is what broke: it changes across the instant.
  assert.notEqual(nextDropAt(s, drop - 2000), nextDropAt(s, drop + 5000));
});

test('the strike window distinguishes before the drop from after it', () => {
  // claimNextTask allows one call a minute and an empty-board call spends it,
  // so the watch loop only fires from the predicted instant onward. That
  // decision reads msToDrop, which must be positive before and negative after.
  const s = { locked: true, periodMs: 600_000, phaseMs: 10_000 };
  const drop = T('2026-09-14T13:10:10Z');

  const before = pollGapMs(s, drop - 2000);
  assert.equal(before.tier, 'strike', 'still inside the window');
  assert.ok(before.msToDrop > 0, 'before the drop must read as ahead');

  const after = pollGapMs(s, drop + 3000);
  assert.equal(after.tier, 'strike');
  assert.ok(after.msToDrop < 0, 'after the drop must read as behind');

  // Exactly on the instant counts as fireable, not as lead-in.
  assert.ok(pollGapMs(s, drop).msToDrop <= 0);
});
