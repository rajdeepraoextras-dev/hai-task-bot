/**
 * Poll cadence policy for the watch loop.
 *
 * Detection latency is the whole game: a batch is gone within single-digit
 * seconds of landing, and it lands on a grid (every 10 minutes, a few seconds
 * past the boundary — see schedule.mjs). Uniform 2s polling therefore arrives
 * anywhere from 0 to 2s late. Concentrating requests into a narrow window
 * around the predicted instant buys sub-second detection exactly where it
 * decides races, and the seconds before the drop are cheap: a poll against an
 * empty board.
 *
 * The idle cadence between drops stays at the configured interval rather than
 * relaxing: roughly a third of arrivals are off-grid (a task released or
 * reappearing), and those were three of the ten wins on 2026-09-15.
 */
import { pollGapMs } from './schedule.mjs';

// Gap between polls while tasks are actually on the board.
export const HOT_GAP_MS = 1_000;

/**
 * Tiers around the predicted drop. Lead covers a drop arriving up to 5s early
 * (the fitted phase has a few seconds of jitter); tail keeps the fast cadence
 * through the seconds after it, when the first claims decide everything. The
 * approach tier slows the run-up so the trailing-minute request budget has
 * room for the strike burst plus a full claim volley.
 */
export const STRIKE_TIERS = [
  { name: 'strike', leadMs: 5_000, tailMs: 7_000, gapMs: 400 },
  { name: 'approach', leadMs: 50_000, tailMs: 7_000, gapMs: 6_000 },
];

// Minimum sleep per tier. Low while striking so the poll's own round trip
// counts toward the gap instead of being added to it; never zero.
export const STRIKE_FLOOR_MS = 100;
export const HOT_FLOOR_MS = 250;
export const IDLE_FLOOR_MS = 400;
// How far inside the strike window the approach's last poll is aimed.
const EDGE_MS = 50;

/**
 * The gap to sleep before the next poll.
 *
 * @param {object}  a
 * @param {boolean} a.hot           tasks are on the board right now
 * @param {object}  a.schedule      inferSchedule() result (may be unlocked or null)
 * @param {number}  a.idleGapMs     the configured interval
 * @param {boolean} [a.strikePolling=true]
 * @param {number}  [a.now]
 * @returns {{ gapMs:number, floorMs:number, tier:string, msToDrop?:number }}
 */
export function planGap({ hot, schedule, idleGapMs, strikePolling = true, now = Date.now() }) {
  if (hot) return { gapMs: HOT_GAP_MS, floorMs: HOT_FLOOR_MS, tier: 'hot' };
  if (strikePolling && schedule?.locked) {
    const p = pollGapMs(schedule, now, { idleGapMs, lockedIdleGapMs: idleGapMs, tiers: STRIKE_TIERS });
    let gapMs = p.gapMs;
    // Never sleep past the opening edge of the strike window. A 6s approach
    // gap taken at -5.5s would otherwise wake at +0.5s, after the drop, with
    // the whole lead-in skipped. Land the next poll just inside the window.
    const lead = STRIKE_TIERS[0].leadMs;
    if (p.tier !== 'strike' && p.msToDrop != null && p.msToDrop > lead) {
      gapMs = Math.min(gapMs, p.msToDrop - lead + EDGE_MS);
    }
    return {
      gapMs,
      floorMs: p.tier === 'strike' ? STRIKE_FLOOR_MS : IDLE_FLOOR_MS,
      tier: p.tier || 'idle',
      msToDrop: p.msToDrop,
    };
  }
  return { gapMs: idleGapMs, floorMs: IDLE_FLOOR_MS, tier: 'idle' };
}
