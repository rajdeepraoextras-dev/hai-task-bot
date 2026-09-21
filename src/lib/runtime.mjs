// A window onto what the poll loop is doing right now.
//
// watch.mjs computes a cadence plan and a strike verdict on every cycle and
// throws both away after branching on them. The dashboard runs in the same
// process, so the loop can simply leave its last decision here and the status
// builder can read it - no plumbing, no extra I/O, no cost on the claim path.
//
// This exists because of a specific blind spot. Over 2026-09-20/21 the bot
// refused 151 blind strikes locally, because the rework guard will not call
// claimNextTask while a task of ours is in a fixing state - it would hand that
// same task back. Blind claiming is the one path that beats a stale listing,
// and it was switched off for about 21 hours. The dashboard's only hint was a
// banner saying some tasks need a fix, which reads like housekeeping and never
// said "and this has disabled your fastest claim route entirely".

let last = {
  at: 0,
  tier: null, // idle | alert | approach | strike | hot
  gapMs: null,
  msToDrop: null,
  alert: null, // { gapMs, why, centre, delta } when a high-alert window is open
  hot: false,
  strikes: null, // { spent, max, off } for the predicted-drop budget
  hotStrikes: null, // and for the off-grid burst budget
  lastStrikeVerdict: null, // rework-would-trap | empty | throttled | claimed | cooldown
  lastStrikeAt: 0,
};

/** Called by the poll loop once per cycle. Cheap: one object assignment. */
export function noteCycle(patch) {
  last = { ...last, ...patch, at: Date.now() };
}

/** Called when a blind strike returns a verdict worth remembering. */
export function noteStrike(verdict, atMs = Date.now()) {
  if (!verdict || verdict === 'miss') return;
  last = { ...last, lastStrikeVerdict: verdict, lastStrikeAt: atMs };
}

/** What the loop last decided. Never throws; returns a stale-but-shaped object. */
export function runtimeSnapshot(nowMs = Date.now()) {
  return {
    ...last,
    ageSec: last.at ? Math.round((nowMs - last.at) / 1000) : null,
    lastStrikeAgoSec: last.lastStrikeAt ? Math.round((nowMs - last.lastStrikeAt) / 1000) : null,
  };
}

/** Test hook. */
export function _resetRuntimeForTests() {
  last = {
    at: 0, tier: null, gapMs: null, msToDrop: null, alert: null, hot: false,
    strikes: null, hotStrikes: null, lastStrikeVerdict: null, lastStrikeAt: 0,
  };
}
