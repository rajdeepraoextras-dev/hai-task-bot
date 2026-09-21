// The task census: does the same work come round again?
//
// The hypothesis this exists to test is that a batch is not fresh work - that
// tasks released and not completed are re-released later alongside some new
// ones. If true, a "36 new tasks" drop is mostly recycled, the real supply is
// far smaller than drop sizes suggest, and a task that keeps reappearing is one
// other taskers keep declining.
//
// The whole answer hinges on what counts as a RETURN. A board stays up for a
// few seconds and is polled several times, so counting every sighting would
// make every task look recycled immediately and the number would be worthless.
import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';

process.env.HAI_BOT_DATA_DIR = path.join(os.tmpdir(), 'hai-census-' + process.pid);

const { recordSighting, censusSummary, _resetCensusForTests } = await import('./census.mjs');

const key = (t) => String(t.id);
const T0 = 1_700_000_000_000;
const MIN = 60_000;

beforeEach(() => _resetCensusForTests());

test('one board polled repeatedly is a single visit, not many', () => {
  // A board is typically up for 2-4s and polled every ~400ms during a strike.
  // Counting each poll would report a 100% return rate within seconds of the
  // very first drop, which would be meaningless.
  const tasks = [{ id: 'a' }, { id: 'b' }];
  for (let i = 0; i < 10; i++) recordSighting(tasks, key, T0 + i * 400);

  const s = censusSummary(T0 + 5000);
  assert.equal(s.total, 2);
  assert.equal(s.recycled, 0, 'the same board polled ten times is still one visit');
  assert.equal(s.recycledPct, 0);
});

test('a task that comes back in a later batch counts as returned', () => {
  recordSighting([{ id: 'a' }, { id: 'b' }], key, T0);
  // Ten minutes later, one of them is on the board again.
  recordSighting([{ id: 'a' }, { id: 'c' }], key, T0 + 10 * MIN);

  const s = censusSummary(T0 + 10 * MIN);
  assert.equal(s.total, 3, 'a, b and c');
  assert.equal(s.recycled, 1, 'only a was seen on two separate visits');
  assert.ok(s.recycledPct > 30 && s.recycledPct < 34, `expected ~33%, got ${s.recycledPct}`);
});

test('the return gap is measured per return, not end to end', () => {
  // A task seen at 0, 10min and 20min has returned twice, 10 minutes apart -
  // not once, 20 minutes apart. Getting this wrong would overstate the cycle.
  recordSighting([{ id: 'a' }], key, T0);
  recordSighting([{ id: 'a' }], key, T0 + 10 * MIN);
  recordSighting([{ id: 'a' }], key, T0 + 20 * MIN);

  const s = censusSummary(T0 + 20 * MIN);
  assert.equal(s.recycled, 1);
  assert.equal(s.medianReturnMs, 10 * MIN, 'span divided by the number of returns');
});

test('the worst offenders are ranked by how often they come back', () => {
  // This is the actionable end of it: a task nobody completes shows up here.
  for (let v = 0; v < 4; v++) recordSighting([{ id: 'sticky', title: 'nobody wants this' }], key, T0 + v * 10 * MIN);
  for (let v = 0; v < 2; v++) recordSighting([{ id: 'mild' }], key, T0 + v * 10 * MIN);
  recordSighting([{ id: 'fresh' }], key, T0);

  const s = censusSummary(T0 + 40 * MIN);
  assert.equal(s.top[0].id, 'sticky');
  assert.equal(s.top[0].visits, 4);
  assert.equal(s.top[0].title, 'nobody wants this', 'the title is what makes it recognisable');
  assert.equal(s.top[1].id, 'mild');
  assert.ok(!s.top.some((t) => t.id === 'fresh'), 'a task seen once has not returned');
});

test('an empty or malformed listing changes nothing', () => {
  recordSighting([], key, T0);
  recordSighting(null, key, T0);
  recordSighting(undefined, key, T0);
  const s = censusSummary(T0);
  assert.equal(s.total, 0);
  assert.equal(s.recycledPct, null, 'no data must not report 0% as though it were measured');
});

test('a fresh census reports nothing rather than a misleading zero', () => {
  // "0% recycled" on an empty census would read as evidence against the
  // hypothesis when it is simply absence of data.
  const s = censusSummary(T0);
  assert.equal(s.total, 0);
  assert.equal(s.recycled, 0);
  assert.equal(s.recycledPct, null);
  assert.equal(s.since, null);
  assert.deepEqual(s.top, []);
});
