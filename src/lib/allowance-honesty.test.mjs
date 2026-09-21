// The dashboard must not assert a ceiling it cannot see.
//
// allowancePer24h is a number we chose. The portal has never confirmed it -
// zero REFUSED lines in the retained log - and the claim history contradicts
// it: the rolling 24h count passed 10 on 31 separate occasions and peaked at
// 17. Yet it drove an amber hero counting hours down to "24h allowance spent",
// a banner predicting refusals, a KPI reading "11 of 10" and a meter at 110%.
//
// On 2026-09-21 that told the operator the bot was capped when the real reason
// it was losing was a stale listing. A dashboard that invents a constraint is
// worse than one that shows less.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

process.env.HAI_BOT_REQ_LIMIT = '0';

const { peakClaimsInWindow } = await import('./claim.mjs');

const DAY = 86_400_000;
const iso = (ms) => new Date(ms).toISOString();

test('the measured peak is the most in ANY window, not the most recent', () => {
  const t0 = Date.UTC(2026, 8, 10);
  // Five claims bunched in one hour, then two spread out much later.
  const log = [
    ...Array.from({ length: 5 }, (_, i) => iso(t0 + i * 600_000)),
    iso(t0 + 5 * DAY),
    iso(t0 + 6 * DAY),
  ];
  assert.equal(peakClaimsInWindow(log, DAY), 5, 'the busiest day is the answer');
});

test('a window boundary is exclusive at exactly 24h', () => {
  const t0 = Date.UTC(2026, 8, 10);
  // Two claims exactly a day apart are NOT in the same rolling window.
  assert.equal(peakClaimsInWindow([iso(t0), iso(t0 + DAY)], DAY), 1);
  // A millisecond closer and they are.
  assert.equal(peakClaimsInWindow([iso(t0), iso(t0 + DAY - 1)], DAY), 2);
});

test('the real history exceeds the believed allowance, which is the whole point', () => {
  // Reconstructed from the shape of the real claimLog: bursts of parallel wins
  // push the rolling count well past 10.
  const t0 = Date.UTC(2026, 8, 12);
  const log = [];
  for (let i = 0; i < 17; i++) log.push(iso(t0 + i * 60 * 60_000 * 1.2));
  const peak = peakClaimsInWindow(log, DAY);
  assert.ok(peak > 10, `a believed cap of 10 must not be presented as a ceiling when ${peak} has happened`);
});

test('junk in the claim log does not throw or inflate the peak', () => {
  // This runs on every dashboard poll; a malformed entry must not take it down.
  assert.equal(peakClaimsInWindow(null, DAY), 0);
  assert.equal(peakClaimsInWindow([], DAY), 0);
  assert.equal(peakClaimsInWindow(['not a date', null, undefined], DAY), 0);
  assert.equal(peakClaimsInWindow([iso(Date.UTC(2026, 8, 10)), 'rubbish'], DAY), 1);
});

test('atCap is derived from a portal refusal, never from the believed cap', async () => {
  const src = await readFile(new URL('./dashboard.mjs', import.meta.url), 'utf8');

  assert.match(src, /atCap: refusedRecently,/, 'only evidence may set atCap');
  assert.match(src, /autoclaim: the portal REFUSED/, 'and the evidence is the portal saying no');
  assert.doesNotMatch(
    src,
    /atCap: claimCap != null && inWindow >= claimCap/,
    'arithmetic against a number we chose is not evidence of a ceiling',
  );
  assert.match(src, /observedMax24h/, 'the measured peak must be published alongside the belief');
});

test('the page no longer predicts refusals it has no basis for', async () => {
  const { renderPage } = await import('./dashboard-page.mjs');
  const page = renderPage({ mode: 'served' });

  assert.doesNotMatch(page, /will probably be refused/, 'a guess must not be phrased as a forecast');
  assert.doesNotMatch(page, /allowance probably full/);
  assert.doesNotMatch(page, /refusals likely until/);
  assert.doesNotMatch(page, /24h allowance spent/, 'the hero must not announce a cap that was never hit');

  // And it must show the measured figure instead.
  assert.match(page, /observedMax24h/);
  assert.match(page, /most ever in 24h/);
});
