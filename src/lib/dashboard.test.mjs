// Tests for the dashboard's log classifier.
//
// The health panel's counts are only useful if they mean what they say: a
// number in the "Errors" box should send the user looking for a fault. Twice
// now that box has been wrong — first counting ordinary lost races, then
// counting the claim diagnostics that quote the portal's JSON verbatim.
process.env.HAI_BOT_REQ_LIMIT = '0';

import test from 'node:test';
import assert from 'node:assert/strict';

const { classify } = await import('./dashboard.mjs');

test('claim diagnostics are not counted as bot errors', () => {
  // These lines quote the portal's JSON verbatim, which carries an "error" key
  // even for an ordinary lost race. Counting them as failures both inflated the
  // health panel and would hide a genuine error in the noise.
  const sample =
    'autoclaim: sample response — [{"error":{"json":{"message":"Task 67fe5088 already has an active claim by profile abc","code":-32009}}}]';
  assert.notEqual(classify(sample), 'error');
  assert.notEqual(
    classify('autoclaim: volley won nothing on Project Dynamo — 2x [409: already has an active claim]'),
    'error',
  );
});

test('a lost race is contention, not a fault', () => {
  assert.notEqual(
    classify('autoclaim: lost 5/5 race(s) on Project Dynamo — other fellows claimed those tasks first'),
    'error',
  );
  assert.notEqual(
    classify('autoclaim: 2 volley(s), 4 attempt(s) on Project Dynamo — 0 won, 4 lost to other fellows, 1 server error(s)'),
    'error',
  );
});

test('real failures still register as errors', () => {
  // The counterweight: if the rules above ever swallow everything, the panel
  // becomes decorative.
  assert.equal(classify('poll error (#1) page.goto: net::ERR_NETWORK_IO_SUSPENDED'), 'error');
  assert.equal(classify('github: repo failed 404 {"message":"Not Found"}'), 'error');
  assert.equal(classify('state.json unreadable (and no usable backup)'), 'error');
});

test('the ordinary traffic is classified as what it is', () => {
  assert.equal(classify('poll {"authenticated":true}'), 'poll');
  assert.equal(classify('rate limited — pausing 30s'), 'ratelimit');
  assert.equal(classify('notified: Project Dynamo 3 new task(s)'), 'notify');
  assert.equal(classify('watch started — every 2s'), 'lifecycle');
});
