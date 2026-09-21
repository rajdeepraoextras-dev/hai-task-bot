// The forecast must never imply more than the data supports.
//
// There is one fully-watched day and 1-3 observations per hour of day. Fitting
// a model to that would be overfitting noise and presenting the result as
// insight, so this is an hour-of-day average with the observed range around it
// - and it carries its own sample size, because a tidy number with no
// denominator is how a guess gets mistaken for a finding.
import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';

process.env.HAI_BOT_DATA_DIR = path.join(os.tmpdir(), 'hai-forecast-' + process.pid);

const { recordDropSize, forecastRemaining, tasksToday, _resetCensusForTests } = await import('./census.mjs');

const IST = 330;
// 2026-09-20 00:00 IST == 2026-09-19 18:30 UTC
const dayStart = (d) => Date.UTC(2026, 8, d, 0, 0) - IST * 60_000;
const at = (d, h, m = 0) => dayStart(d) + h * 3_600_000 + m * 60_000;

beforeEach(() => _resetCensusForTests());

test('with nothing recorded it declines to forecast rather than guessing zero', () => {
  const f = forecastRemaining(at(21, 12), IST);
  assert.equal(f.expected, null, 'no data must not be reported as "0 expected"');
  assert.equal(f.daysObserved, 0);
  assert.equal(f.confidence, 'none');
});

test('it averages the same hour across days and keeps the observed range', () => {
  // Hour 14 saw 10 tasks one day and 30 the next.
  recordDropSize(at(19, 14), 10);
  recordDropSize(at(20, 14), 30);
  // Ask at 13:00 on the 21st, so hour 14 is still ahead.
  const f = forecastRemaining(at(21, 13), IST);
  assert.equal(f.expected, 20, 'the mean of 10 and 30');
  assert.equal(f.lo, 10, 'and the range must survive, not be averaged away');
  assert.equal(f.hi, 30);
});

test('the current hour only counts for the part still to come', () => {
  recordDropSize(at(19, 14), 60);
  recordDropSize(at(20, 14), 60);
  // Half past 14: half the hour is gone, so half its 60 should remain.
  const f = forecastRemaining(at(21, 14, 30), IST);
  assert.equal(f.expected, 30, 'a whole hour of tasks must not be promised at half past');
});

test('hours already past do not inflate what is left', () => {
  recordDropSize(at(19, 2), 90); // a big overnight hour
  recordDropSize(at(20, 2), 90);
  const f = forecastRemaining(at(21, 20), IST); // 20:00, hour 2 long gone
  assert.equal(f.expected, 0, 'this morning cannot arrive again this evening');
});

test('confidence is blunt about a thin sample', () => {
  recordDropSize(at(19, 14), 10);
  recordDropSize(at(20, 14), 30);
  const f = forecastRemaining(at(21, 13), IST);
  assert.equal(f.confidence, 'guess', 'two days is a guess and must say so');
  assert.ok(f.daysObserved < 5);
  assert.ok(f.minSamplesPerHour >= 0, 'and the thinnest hour must be reported');
});

test('an unwatched hour is not silently treated as a quiet one', () => {
  // Only hour 14 was ever seen. Hour 20 has no observations at all - it must
  // drag confidence down rather than contributing a confident zero.
  recordDropSize(at(20, 14), 30);
  const f = forecastRemaining(at(21, 13), IST);
  assert.equal(f.minSamplesPerHour, 0, 'an hour with no data must show as no data');
});

test('tasksToday counts the local day, not UTC', () => {
  // 01:00 IST on the 21st is 19:30 UTC on the 20th. A UTC-based count would
  // put this on the wrong day and make every overnight surge vanish.
  recordDropSize(at(21, 1), 63);
  recordDropSize(at(21, 15), 39);
  recordDropSize(at(20, 23), 40); // previous IST day
  const t = tasksToday(at(21, 20), IST);
  assert.equal(t.tasks, 102, 'both of the 21st, neither of the 20th');
  assert.equal(t.drops, 2);
  assert.equal(t.big, 2);
});

test('repeated polls of one board do not inflate the day', () => {
  // A board up for a few seconds is polled repeatedly; each sighting must not
  // count as another release, or every quiet day would look enormous.
  for (let i = 0; i < 8; i++) recordDropSize(at(21, 10) + i * 400, 5);
  const t = tasksToday(at(21, 12), IST);
  assert.equal(t.drops, 1, 'one visit');
  assert.equal(t.tasks, 5, 'counted once, at its peak');
});
