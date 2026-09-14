// Tests for the dashboard's status payload and log classifier.
process.env.HAI_BOT_REQ_LIMIT = '0';

import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import { mkdtemp, writeFile, mkdir } from 'node:fs/promises';

process.env.HAI_BOT_DATA_DIR = await mkdtemp(path.join(os.tmpdir(), 'hai-dash-'));

const { buildStatus, classify } = await import('./dashboard.mjs');
const { STATE_PATH } = await import('./paths.mjs');

const cfg = {
  projects: [{ id: 'P1', name: 'Project Dynamo' }],
  autoClaim: { enabled: true, dryRun: false, maxClaimsPerDay: 10, maxConcurrentClaimed: 10, projects: ['P1'] },
  pollIntervalSeconds: 1,
};

test('held and rework counts reflect the real state, not an empty object', async () => {
  // These were computed before out.projects existed, so they reduced over
  // nothing and always reported zero — the panel said "0 held, blind claim
  // ready" while a rework task was held and blocking it.
  await writeFile(
    STATE_PATH,
    JSON.stringify({
      projects: {
        P1: {
          held: { count: 1, ids: ['t1'], reworkIds: ['t1'], at: Date.now(), tasks: [{ id: 't1' }] },
        },
      },
      claims: {},
      claimLog: [],
    }),
  );

  const s = await buildStatus(cfg);
  assert.equal(s.claimWindow.held, 1, 'a held task must be counted');
  assert.equal(s.claimWindow.reworkHeld, 1, 'a held rework must be counted');
  assert.equal(s.claimWindow.blindBlocked, true, 'holding a rework blocks blind claiming');
});

test('an empty held snapshot reports zero without throwing', async () => {
  await writeFile(STATE_PATH, JSON.stringify({ projects: {}, claims: {}, claimLog: [] }));
  const s = await buildStatus(cfg);
  assert.equal(s.claimWindow.held, 0);
  assert.equal(s.claimWindow.reworkHeld, 0);
  assert.equal(s.claimWindow.blindBlocked, false);
});

test('a lost race is contention, not a fault', () => {
  assert.notEqual(
    classify('autoclaim: lost 5/5 race(s) on Project Dynamo — other fellows claimed those tasks first'),
    'error',
  );
});

test('real failures still register as errors', () => {
  assert.equal(classify('poll error (#1) page.goto: net::ERR_NETWORK_IO_SUSPENDED'), 'error');
  assert.equal(classify('github: repo failed 404 {"message":"Not Found"}'), 'error');
});

test('the ordinary traffic is classified as what it is', () => {
  assert.equal(classify('poll {"authenticated":true}'), 'poll');
  assert.equal(classify('rate limited — pausing 30s'), 'ratelimit');
  assert.equal(classify('watch started — every 1s'), 'lifecycle');
});
