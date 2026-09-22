// Grading the link.
//
// The failure this exists to catch is a card that reads "good" while the link
// is quietly losing tasks. On 2026-09-22 the connection held 0% packet loss
// and a 30ms floor while spiking to 291ms; average latency looked healthy the
// whole time, and it produced 81 poll timeouts in 54 minutes. So the grade has
// to be driven by the tail and by loss, never by the average alone.
import test from 'node:test';
import assert from 'node:assert/strict';

const { netSnapshot, _resetNetcheckForTests, _feedNetcheckForTests } = await import('./netcheck.mjs');

const NOW = 1_700_000_000_000;
/** n samples at a fixed latency, plus optional extras. */
const flat = (n, ms) => Array.from({ length: n }, () => ({ at: NOW, ms, ok: true }));
const feed = (list) => _feedNetcheckForTests(list, NOW - 60_000);

test('it says nothing at all until the probe has run', () => {
  _resetNetcheckForTests();
  const r = netSnapshot(NOW);
  assert.equal(r.enabled, false, 'an unstarted probe must not produce a grade');
});

test('too few samples is reported as warming up, never as a grade', () => {
  // Two fast samples is not evidence of a good link.
  feed(flat(2, 30));
  const r = netSnapshot(NOW);
  assert.equal(r.enabled, true);
  assert.equal(r.grade, null);
  assert.equal(r.warmingUp, true);
});

test('a fast, steady link grades good', () => {
  // ~140ms is what a healthy link measures through a fresh TLS handshake,
  // which is what this probe pays every time. Grading that "fair" was the
  // first version's bug.
  feed(flat(20, 140));
  const r = netSnapshot(NOW);
  assert.equal(r.grade, 'good');
  assert.equal(r.lossPct, 0);
  assert.equal(r.stallPct, 0);
});

test('THE case that cost tasks: healthy median, frequent stalls', () => {
  // Zero loss and a perfectly healthy median, but a quarter of requests take
  // over a second. That is 2026-09-22, and it produced 81 poll timeouts in 54
  // minutes. A grader looking at the average calls it fine. It was not fine.
  feed([...flat(30, 140), ...flat(10, 2200)]);
  const r = netSnapshot(NOW);
  assert.equal(r.lossPct, 0, 'nothing was actually dropped');
  assert.ok(r.p50 <= 250, 'and the median alone looks healthy — which is the trap');
  assert.equal(r.stallPct, 25, 'but a quarter of requests stalled');
  assert.equal(r.grade, 'poor');
});

test('occasional spikes on an otherwise fine link do not read as poor', () => {
  // Measured live on 2026-09-22: 18 of 20 probes at 0.14-0.26s, two at ~1.2s,
  // and the bot completing every poll with zero timeouts. A spread-based grade
  // called this POOR, which was wrong - hence grading on stall RATE instead.
  feed([...flat(18, 190), ...flat(2, 1200)]);
  const r = netSnapshot(NOW);
  assert.equal(r.stallPct, 10);
  assert.equal(r.grade, 'fair', 'usable with hiccups — not poor, and not good either');
});

test('one boot-time outlier must not decide the grade', () => {
  // Exactly what happened on the first live run: Chromium was launching while
  // the probe fired, giving a single 3418ms sample against a 173ms median. At
  // five samples p95 IS the maximum, so that one reading graded a healthy link
  // "poor". With a full window it has to wash out.
  feed([...flat(39, 150), { at: NOW, ms: 3418, ok: true }]);
  const r = netSnapshot(NOW);
  assert.equal(r.p50, 150, 'the median is unmoved');
  assert.equal(r.stallPct, 3, 'one stall in forty is 3%');
  assert.equal(r.grade, 'good', 'a single outlier in 40 samples must not sink the grade');
});

test('but a handful of samples grades nothing at all', () => {
  // The same outlier, with too little around it to judge.
  feed([...flat(4, 150), { at: NOW, ms: 3418, ok: true }]);
  const r = netSnapshot(NOW);
  assert.equal(r.grade, null, 'five samples is not a tail');
  assert.equal(r.warmingUp, true);
  assert.equal(r.need, 20);
});

test('any real packet loss outranks good latency', () => {
  // Fast when it answers, but one in ten probes got nothing. A dropped request
  // is a poll that saw no board.
  feed([...flat(36, 140), ...Array.from({ length: 4 }, () => ({ at: NOW, ms: 5000, ok: false }))]);
  const r = netSnapshot(NOW);
  assert.equal(r.lossPct, 10);
  assert.notEqual(r.grade, 'good', 'loss must disqualify a good grade however fast the rest is');
});

test('a slow but steady link is fair, not poor', () => {
  // Consistently mediocre is survivable; it is the unpredictability that kills.
  feed(flat(20, 420));
  const r = netSnapshot(NOW);
  assert.equal(r.grade, 'fair');
});

test('a genuinely bad link grades poor', () => {
  feed([...flat(10, 600), ...flat(10, 2000)]);
  const r = netSnapshot(NOW);
  assert.equal(r.stallPct, 50);
  assert.equal(r.grade, 'poor');
});

test('timeouts count as measurements, not as missing data', () => {
  // The tail is the signal. Dropping failed probes from the stats would make
  // a link look better the worse it got.
  feed(Array.from({ length: 20 }, (_, i) => ({ at: NOW, ms: i < 10 ? 30 : 5000, ok: i < 10 })));
  const r = netSnapshot(NOW);
  assert.equal(r.lossPct, 50);
  assert.equal(r.grade, 'poor');
});

test('the probe never touches the portal or the claim path', async () => {
  // Wiring, not behaviour: a probe aimed at the portal would spend read budget
  // that the claimer needs, and a probe on the poll loop would delay a claim.
  const { readFile } = await import('node:fs/promises');
  const src = await readFile(new URL('./netcheck.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(src, /joinhandshake/, 'the probe must not hit the portal');
  assert.match(src, /setInterval\(/, 'it runs on its own timer');
  assert.match(src, /AbortController/, 'and every probe has a deadline');
  assert.match(src, /unref/, 'the timer must not hold the process open');
});

test('the snapshot is cheap and never throws on junk', () => {
  feed([{ at: NOW, ms: NaN, ok: true }, ...flat(5, 50)]);
  assert.doesNotThrow(() => netSnapshot(NOW));
});
