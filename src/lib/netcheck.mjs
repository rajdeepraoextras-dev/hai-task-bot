// Is the connection good enough to win a race right now?
//
// This is not a speed test. Bandwidth is irrelevant here - the bot moves a few
// KB per poll. What decides whether a task is won is LATENCY, and specifically
// the tail of it: on 2026-09-22 the link showed 0% packet loss and a 30ms
// floor while spiking to 291ms, and that jitter alone produced 81 poll
// timeouts in 54 minutes and five tunnel recycles. Average latency looked
// fine the whole time. So this measures the spread, not the average.
//
// The existing latency panel reads listMs out of the poll log, which the bot
// only records on a NON-EMPTY board. That is the right signal for "how fast
// was that race" and useless for "how is the link right now", because the
// board is empty most of the time. Hence a probe of our own.
//
// Cost control: the portal read path is rate-limited and a claim is decided in
// about a second, so this must never spend portal budget or sit in front of a
// poll. It probes a neutral endpoint on its own timer, and every failure is
// swallowed.
import { log } from './log.mjs';

// Cloudflare's trace endpoint: tiny response, anycast, no auth, and not the
// portal - so a sample costs nothing we care about.
const PROBE_URL = 'https://1.1.1.1/cdn-cgi/trace';
const PROBE_EVERY_MS = 10_000;
const PROBE_TIMEOUT_MS = 5_000;
// 60 samples at 10s is a 10-minute window: recent enough to mean "now", long
// enough that p95 is a real percentile.
const KEEP = 60;

// Do not grade a tail off a handful of samples. With n below about 20,
// sorted[floor(n*0.95)] IS the maximum, so one outlier decides the grade - and
// the first probes after a restart are exactly when outliers happen, because
// Chromium is launching and loading the portal at the same time. Seen on
// 2026-09-22: five samples, p50 173ms (matching curl to the same host) but one
// 3418ms boot sample, graded "poor" on a link that was fine.
const MIN_SAMPLES = 20;

// Thresholds calibrated against what THIS probe measures, which is not what
// ping measures. Probes are 10s apart and undici's keep-alive has expired by
// then, so every sample pays a fresh DNS + TCP + TLS handshake: measured on
// 2026-09-22, a healthy link gives ~150-200ms here while ICMP to the same host
// gives ~40ms. Calibrating these from ping numbers graded a perfectly good
// link "fair" - the first cut of this file did exactly that.
//
// The grade is NOT built on p95 - p50. That was the second mistake: on a link
// where ~10% of requests legitimately spike (measured: 18 of 20 samples at
// 0.14-0.26s, two at ~1.2s), a spread-based grade is pinned by whatever the
// worst sample happened to be, and at small n the p95 IS that sample. It read
// POOR while the bot completed every poll with zero timeouts.
//
// What matters is how OFTEN a request stalls long enough to lose a race, so
// that is what is measured. A stall is a full second - four to six times the
// normal round trip, and long enough that a board can clear inside it.
const STALL_MS = 1_000;
const GOOD_P50 = 250;
const GOOD_STALL_PCT = 5;
const FAIR_P50 = 500;
const FAIR_STALL_PCT = 20;

let samples = []; // { at, ms, ok }
let timer = null;
let started = 0;

const pct = (sorted, p) =>
  sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))] : null;

async function probeOnce(now = Date.now()) {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), PROBE_TIMEOUT_MS);
  const t0 = Date.now();
  try {
    const r = await fetch(PROBE_URL, { signal: ac.signal, cache: 'no-store' });
    // Drain the body so the timing covers a complete exchange, not just headers.
    await r.text().catch(() => '');
    record({ at: now, ms: Date.now() - t0, ok: r.ok || r.status > 0 });
  } catch {
    // A timeout IS the measurement we care about - the tail that loses races.
    record({ at: now, ms: PROBE_TIMEOUT_MS, ok: false });
  } finally {
    clearTimeout(t);
  }
}

function record(s) {
  samples.push(s);
  if (samples.length > KEEP) samples.splice(0, samples.length - KEEP);
}

/**
 * Grade the link. Returns null when there is not enough data to be honest -
 * a card that says "good" off two samples is worse than one that says nothing.
 */
export function netSnapshot(now = Date.now()) {
  if (!started) return { enabled: false };
  const usable = samples.filter((s) => s.ok);
  const failed = samples.length - usable.length;

  if (samples.length < MIN_SAMPLES) {
    return { enabled: true, grade: null, samples: samples.length, need: MIN_SAMPLES, warmingUp: true };
  }

  const ms = usable.map((s) => s.ms).sort((a, b) => a - b);
  const p50 = pct(ms, 0.5);
  const p95 = pct(ms, 0.95);
  const jitter = p50 != null && p95 != null ? p95 - p50 : null;
  const lossPct = Math.round((failed / samples.length) * 100);
  // Timeouts are stalls too - the worst kind - so count them in both.
  const stalls = samples.filter((x) => !x.ok || x.ms >= STALL_MS).length;
  const stallPct = Math.round((stalls / samples.length) * 100);

  // Any real loss outranks the latency numbers: a dropped request is a poll
  // that saw nothing, which is the failure that actually costs tasks.
  let grade = 'poor';
  if (lossPct === 0 && p50 != null && p50 <= GOOD_P50 && stallPct <= GOOD_STALL_PCT) grade = 'good';
  else if (lossPct <= 5 && p50 != null && p50 <= FAIR_P50 && stallPct <= FAIR_STALL_PCT) grade = 'fair';

  return {
    enabled: true,
    grade,
    p50,
    p95,
    jitter,
    lossPct,
    stallPct,
    stallMs: STALL_MS,
    samples: samples.length,
    windowSec: Math.round((KEEP * PROBE_EVERY_MS) / 1000),
    lastAt: samples.length ? new Date(samples[samples.length - 1].at).toISOString() : null,
    ageSec: samples.length ? Math.round((now - samples[samples.length - 1].at) / 1000) : null,
  };
}

/** Begin probing on our own timer. Never blocks the poll loop. */
export function startNetcheck() {
  if (timer) return { stop() {} };
  started = Date.now();
  samples = [];
  probeOnce().catch(() => {});
  timer = setInterval(() => {
    probeOnce().catch(() => {});
  }, PROBE_EVERY_MS);
  if (timer.unref) timer.unref();
  log(`netcheck: probing every ${PROBE_EVERY_MS / 1000}s — link latency and jitter, off the portal budget`);
  return {
    stop() {
      clearInterval(timer);
      timer = null;
      started = 0;
    },
  };
}

/** Test hooks. */
export function _resetNetcheckForTests() {
  clearInterval(timer);
  timer = null;
  samples = [];
  started = 0;
}
export function _feedNetcheckForTests(list, startedAt = 1) {
  started = startedAt;
  samples = list.slice(-KEEP);
}
