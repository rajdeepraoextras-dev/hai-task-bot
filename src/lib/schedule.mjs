/**
 * Phase-locked poll scheduling.
 *
 * Tasks do not trickle onto the board at random: the log shows them arriving
 * on a fixed grid (every 10 minutes, a few seconds past the boundary), and the
 * whole batch is gone within single-digit seconds. Detection latency is the
 * entire game — every win in the log was detected ~6s past the boundary, and
 * every total loss was detected 9s or later.
 *
 * Uniform polling spends the request budget evenly across a period in which
 * nothing happens for 99% of the time. The portal's ~60 req/min ceiling means
 * uniform polling can never beat ~1.2s resolution. Concentrating the same
 * budget into a narrow window around the predicted drop buys sub-second
 * resolution exactly where it decides races.
 *
 * The period is inferred from observed drops rather than hard-coded, so a
 * change to the portal's cadence is picked up instead of silently missed, and
 * an unlocked/low-confidence schedule simply falls back to uniform polling.
 */

// Candidate periods, smallest first.
//
// Any divisor of the true period also fits tightly — the real drops land ~11s
// past a ten-minute boundary, which is equally "11s past a one-minute
// boundary" — so goodness of fit alone cannot choose between them. Picking the
// smallest is actively harmful: arming every 60s costs a burst every 60s and
// would sit on the rate limit permanently. The observed gaps between drops are
// what disambiguate, so the largest tight-fitting period consistent with them
// wins (see pickPeriod).
export const CANDIDATE_PERIODS_MS = [60_000, 120_000, 300_000, 600_000, 900_000, 1_800_000, 3_600_000];

export const MIN_SAMPLES = 4;
// Circular std below which a candidate period is considered a real match.
export const MAX_SPREAD_MS = 25_000;
/**
 * Minimum resultant length. This is the guard that actually prevents a false
 * lock: an absolute millisecond threshold is meaningless without knowing the
 * period, since ~19s of scatter is a tight cluster in an hour and pure noise
 * in a minute. `r` is scale-free — 1 is a perfect cluster, 0 is uniform.
 */
export const MIN_CONCENTRATION = 0.9;
/**
 * Fraction of observations that must land in the main cluster.
 *
 * Not every arrival is a scheduled batch: the log also shows windows reopening
 * mid-period (a task released, or one reappearing) at offsets like +49s, +92s
 * and +413s. Those are real events but they are not the grid, and a plain
 * circular mean lets a handful of them drag the phase far enough to miss the
 * drop entirely. The phase is therefore fitted to the densest cluster and the
 * stragglers are treated as outliers.
 */
export const MIN_INLIER_RATIO = 0.5;
// Half-width of the cluster an observation must fall in to count as on-grid.
export const INLIER_TOLERANCE_MS = 8_000;
// A real schedule's jitter is a small fraction of its period, whatever the scale.
export const MAX_SPREAD_FRACTION = 0.05;
export const MAX_DROPS = 60;

/**
 * Record the instant a batch was observed to appear. Keeps the series bounded
 * and ignores near-duplicates: one batch is typically detected by several
 * consecutive polls, and counting each of those as its own drop would bias the
 * inferred phase toward however long the batch lingered.
 */
export function recordDrop(drops, atMs, minGapMs = 60_000) {
  const list = Array.isArray(drops) ? drops.filter((n) => Number.isFinite(n)) : [];
  if (!Number.isFinite(atMs)) return list;
  if (list.length && atMs - list[list.length - 1] < minGapMs) return list;
  list.push(atMs);
  return list.slice(-MAX_DROPS);
}

/**
 * Circular mean of the observations modulo `periodMs`.
 *
 * A plain arithmetic mean of `t % P` is wrong at the wrap point: drops at
 * P-1ms and at 1ms are 2ms apart but average to the middle of the period.
 * Averaging unit vectors instead handles the wrap correctly, and the resultant
 * length doubles as the confidence measure.
 */
export function circularPhase(drops, periodMs) {
  const pts = drops.filter((n) => Number.isFinite(n));
  if (!pts.length) return null;
  let sx = 0;
  let sy = 0;
  for (const t of pts) {
    const a = (2 * Math.PI * (((t % periodMs) + periodMs) % periodMs)) / periodMs;
    sx += Math.cos(a);
    sy += Math.sin(a);
  }
  sx /= pts.length;
  sy /= pts.length;
  const r = Math.min(1, Math.hypot(sx, sy));
  let ang = Math.atan2(sy, sx);
  if (ang < 0) ang += 2 * Math.PI;
  // Circular standard deviation, converted back into milliseconds. r -> 1 is a
  // tight cluster; r -> 0 is uniform scatter (and an infinite spread).
  const spreadMs = r <= 1e-9 ? Infinity : (Math.sqrt(-2 * Math.log(r)) * periodMs) / (2 * Math.PI);
  return { phaseMs: (ang * periodMs) / (2 * Math.PI), spreadMs, r, samples: pts.length };
}

/**
 * Circular distance between two offsets within a period.
 */
function circDist(a, b, periodMs) {
  const d = Math.abs(a - b) % periodMs;
  return Math.min(d, periodMs - d);
}

/**
 * Phase of the densest cluster, ignoring off-grid stragglers.
 *
 * Each observation is tried as a cluster centre and the one capturing the most
 * neighbours wins; the phase is then the circular mean of that cluster only.
 * O(n^2) over at most MAX_DROPS points, which is nothing, and far more stable
 * than a mean over everything.
 */
export function robustPhase(drops, periodMs, toleranceMs = INLIER_TOLERANCE_MS) {
  const pts = drops.filter((n) => Number.isFinite(n));
  if (!pts.length) return null;
  const offs = pts.map((t) => ((t % periodMs) + periodMs) % periodMs);

  let bestCentre = offs[0];
  let bestCount = -1;
  for (const c of offs) {
    let n = 0;
    for (const o of offs) if (circDist(o, c, periodMs) <= toleranceMs) n++;
    if (n > bestCount) {
      bestCount = n;
      bestCentre = c;
    }
  }

  const inlierIdx = offs.map((o, i) => [o, i]).filter(([o]) => circDist(o, bestCentre, periodMs) <= toleranceMs);
  const fit = circularPhase(
    inlierIdx.map(([o]) => o),
    periodMs,
  );
  if (!fit) return null;
  return {
    ...fit,
    inliers: inlierIdx.length,
    total: pts.length,
    inlierRatio: inlierIdx.length / pts.length,
    // Timestamps of the on-grid observations, for the period sanity check.
    inlierTimes: inlierIdx.map(([, i]) => pts[i]),
  };
}

/**
 * Pick the period the observations actually sit on. Returns a schedule with
 * `locked: false` when there is not enough evidence — callers must treat that
 * as "poll uniformly", never as "nothing is coming".
 */
export function inferSchedule(
  drops,
  {
    minSamples = MIN_SAMPLES,
    maxSpreadMs = MAX_SPREAD_MS,
    minConcentration = MIN_CONCENTRATION,
    maxSpreadFraction = MAX_SPREAD_FRACTION,
    minInlierRatio = MIN_INLIER_RATIO,
  } = {},
) {
  const pts = (Array.isArray(drops) ? drops : []).filter((n) => Number.isFinite(n));
  if (pts.length < minSamples) return { locked: false, samples: pts.length, reason: 'not enough drops observed' };

  let best = null;
  for (const periodMs of CANDIDATE_PERIODS_MS) {
    const fit = robustPhase(pts, periodMs);
    if (!fit) continue;
    if (fit.inliers < minSamples) continue;
    if (fit.inlierRatio < minInlierRatio) continue;
    const tight = fit.spreadMs <= Math.min(maxSpreadMs, periodMs * maxSpreadFraction);
    if (!tight || fit.r < minConcentration) continue;

    // A period longer than the typical spacing of the on-grid drops would skip
    // real ones. Measured over inliers only: the off-grid arrivals sit close to
    // their neighbours and would drag the median down, vetoing the true period.
    const gaps = [];
    const t = fit.inlierTimes;
    for (let i = 1; i < t.length; i++) if (t[i] > t[i - 1]) gaps.push(t[i] - t[i - 1]);
    const ceiling = gaps.length ? median(gaps) * 1.5 : Infinity;
    if (periodMs > ceiling) continue;

    // Keep going: the largest admissible period arms least often for the same
    // coverage, and every smaller one that fits is just a divisor of it.
    best = {
      locked: true,
      periodMs,
      phaseMs: fit.phaseMs,
      spreadMs: fit.spreadMs,
      r: fit.r,
      samples: fit.total,
      inliers: fit.inliers,
      inlierRatio: fit.inlierRatio,
    };
  }
  return best || { locked: false, samples: pts.length, reason: 'drops do not fit any candidate period' };
}

function median(xs) {
  const a = [...xs].sort((p, q) => p - q);
  const m = a.length >> 1;
  return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
}

/** Epoch ms of the next predicted drop at or after `now`. */
export function nextDropAt(schedule, now) {
  if (!schedule?.locked) return null;
  const { periodMs, phaseMs } = schedule;
  const base = Math.floor(now / periodMs) * periodMs + phaseMs;
  return base >= now ? base : base + periodMs;
}

/**
 * Signed ms from now to the nearest predicted drop (negative = just missed it).
 * The nearest drop, not the next one: a few seconds *after* a drop is the most
 * valuable time to be polling hard, so the window has to survive the boundary.
 */
export function msToNearestDrop(schedule, now) {
  const next = nextDropAt(schedule, now);
  if (next === null) return null;
  const prev = next - schedule.periodMs;
  return Math.abs(next - now) <= Math.abs(now - prev) ? next - now : prev - now;
}

/**
 * The poll gap to use right now.
 *
 * Tiered rather than a flat in/out window: resolution matters most within a
 * second or two of the predicted instant, and spending the same rate across a
 * wide window would just exhaust the request budget before the drop lands.
 * `lead` is wider than `tail` on purpose — being early costs one cheap poll,
 * being late costs the whole batch.
 */
export function pollGapMs(schedule, now, opts = {}) {
  const { idleGapMs = 12_000, lockedIdleGapMs = 10_000, tiers = DEFAULT_TIERS } = opts;
  const delta = msToNearestDrop(schedule, now);
  // No lock means no prediction to aim at, so fall all the way back to the
  // caller's uniform interval. Degrading to the relaxed locked-idle gap here
  // would make losing the lock strictly worse than never having had one.
  if (delta === null) return { gapMs: idleGapMs, armed: false, reason: 'unlocked' };

  // Early (delta > 0) gets more slack than late (delta < 0).
  const ahead = delta > 0 ? delta : 0;
  const behind = delta < 0 ? -delta : 0;
  for (const t of tiers) {
    if (ahead <= t.leadMs && behind <= t.tailMs) {
      return { gapMs: t.gapMs, armed: true, msToDrop: delta, tier: t.name };
    }
  }
  // Between predicted drops the board is reliably empty, so poll slowly and
  // bank the budget for the burst. Still non-zero: an off-grid drop has to be
  // caught eventually, and it is what re-locks the phase if the grid moves.
  return { gapMs: lockedIdleGapMs, armed: false, msToDrop: delta, reason: 'between drops' };
}

/**
 * Tuned so the minute containing a drop stays inside the ~52 req/min budget —
 * a burst that trips the limiter would throttle precisely when it matters, and
 * schedule.test.mjs asserts the whole period fits.
 *
 * Both sides are generous relative to the ~3s fitted jitter, because a window
 * that opens late is worthless: on 2026-09-13 at 16:50 the board went from
 * empty to claimed inside 5s, and a strike window opening 2s after the drop
 * caught it only at the coarser `near` cadence and lost the race by ~3s.
 * Polling a little early costs one request against an empty board.
 */
export const DEFAULT_TIERS = [
  { name: 'strike', leadMs: 6_000, tailMs: 8_000, gapMs: 400 },
  { name: 'near', leadMs: 14_000, tailMs: 15_000, gapMs: 1_800 },
  { name: 'approach', leadMs: 26_000, tailMs: 26_000, gapMs: 5_000 },
];

/** Human-readable one-liner for logs and the dashboard. */
export function describeSchedule(schedule, now = Date.now()) {
  if (!schedule?.locked) return `unlocked (${schedule?.reason || 'no data'}, ${schedule?.samples || 0} samples)`;
  // nextDropAt, not msToNearestDrop: mid-period the nearest drop is the one
  // that already happened, and reporting "next in -288s" reads as a bug.
  const delta = nextDropAt(schedule, now) - now;
  const mins = Math.round(schedule.periodMs / 60_000);
  return `every ${mins}m, phase ±${Math.round(schedule.spreadMs / 1000)}s, ${schedule.samples} samples, next in ${(delta / 1000).toFixed(1)}s`;
}
