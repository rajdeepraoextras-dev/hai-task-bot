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
// The portal 429s the read path at around 27-29 polls a minute and the limiter
// only lets polling use REQ_LIMIT - CLAIM_RESERVE (46/min). A 429 costs a 30
// second blackout, which during the one window we care about would be worse
// than never tightening at all - so an alert window may narrow the cadence,
// but never past this.
export const ALERT_MIN_GAP_MS = 1_400;

/**
 * Are we inside a configured high-alert window, and how fast should we poll?
 *
 * Windows are wall-clock UTC times where a large release has been observed to
 * recur. The 10-minute grid is handled by the strike tiers; this is for the
 * much coarser daily rhythm, where the uncertainty is tens of minutes rather
 * than seconds and a strike window would be far too narrow to cover it.
 *
 * Returns null when outside every window. Pure, so it can be tested directly.
 */
export function alertWindowFor(now, windows) {
  if (!Array.isArray(windows) || !windows.length) return null;
  const d = new Date(now);
  const minOfDay = d.getUTCHours() * 60 + d.getUTCMinutes() + d.getUTCSeconds() / 60;
  let best = null;
  for (const w of windows) {
    const m = /^(\d{1,2}):(\d{2})$/.exec(String(w?.utc || ''));
    if (!m) continue;
    const centre = Number(m[1]) * 60 + Number(m[2]);
    const before = Number.isFinite(w.beforeMin) ? w.beforeMin : 15;
    const after = Number.isFinite(w.afterMin) ? w.afterMin : 15;
    // Distance in minutes, wrapping midnight.
    let delta = minOfDay - centre;
    if (delta > 720) delta -= 1440;
    if (delta < -720) delta += 1440;
    if (delta < -before || delta > after) continue;
    const gapMs = Math.max(ALERT_MIN_GAP_MS, Math.round((Number(w.pollSeconds) || 1.5) * 1000));
    if (!best || gapMs < best.gapMs) best = { gapMs, why: String(w.why || ""), centre, delta };
  }
  return best;
}

export function planGap({ hot, schedule, idleGapMs, strikePolling = true, now = Date.now(), alertWindows = null }) {
  if (hot) return { gapMs: HOT_GAP_MS, floorMs: HOT_FLOOR_MS, tier: 'hot' };

  // A high-alert window tightens the IDLE cadence only. The strike tiers below
  // are already faster, so they still win near a predicted drop; this covers
  // the long approach where we would otherwise be sitting at the idle gap.
  const alert = alertWindowFor(now, alertWindows);
  const baseIdle = alert ? Math.min(idleGapMs, alert.gapMs) : idleGapMs;
  if (strikePolling && schedule?.locked) {
    const p = pollGapMs(schedule, now, { idleGapMs: baseIdle, lockedIdleGapMs: baseIdle, tiers: STRIKE_TIERS });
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
      tier: p.tier || (alert ? 'alert' : 'idle'),
      msToDrop: p.msToDrop,
      alert: alert || undefined,
    };
  }
  return { gapMs: baseIdle, floorMs: IDLE_FLOOR_MS, tier: alert ? 'alert' : 'idle', alert: alert || undefined };
}
