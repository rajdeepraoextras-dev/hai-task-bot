// The auth verdict is cached, but a dead session must not stay trusted.
process.env.HAI_BOT_REQ_LIMIT = '0';

import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp } from 'node:fs/promises';

process.env.HAI_BOT_DATA_DIR = await mkdtemp(path.join(os.tmpdir(), 'hai-auth-'));

const { runCheck, forceAuthRecheck } = await import('./check.mjs');

const config = () => ({
  telegramBotToken: 'x', telegramChatId: 'y',
  projects: [{ id: 'P1', name: 'Project Dynamo' }],
  pollIntervalSeconds: 2,
  autoClaim: { enabled: false, dryRun: true, projects: [], maxClaimsPerDay: 10, maxConcurrentClaimed: 10, minSecondsBetweenClaims: 1, activeHours: null },
});

function countingPage({ claimableStatus = 200 } = {}) {
  const counts = { auth: 0 };
  return {
    counts,
    url: () => 'https://ai.joinhandshake.com/fellow/projects',
    async goto() {}, async waitForLoadState() {}, async close() {},
    async evaluate(fn) {
      const src = fn.toString();
      if (src.includes('?.profile?.id')) return 'p1';
      if (src.includes('profile.getSelf')) { counts.auth += 1; return 'ok'; }
      if (src.includes('hasClaimableTaskForFellow') || src.includes('getAllClaimableTasksForFellow')) {
        return { status: claimableStatus, hasClaimable: false, tasks: [], retryAfterSeconds: 0 };
      }
      if (src.includes('listClaimedTasksForFellow')) {
        return { status: 200, activeCount: 0, activeIds: [], reworkIds: [], tasks: [] };
      }
      return { status: 200 };
    },
  };
}

test('the session is not re-checked on every poll', async () => {
  // checkAuth on every cycle doubled the cost of a poll. At a 2s interval that
  // saturated the request limiter, and a claim volley then queued behind
  // throttled polls for seven seconds while 33 tasks were taken by others.
  forceAuthRecheck();
  const page = countingPage();
  for (let i = 0; i < 5; i++) await runCheck(page, config(), false);
  assert.equal(page.counts.auth, 1, `auth was checked ${page.counts.auth} times across 5 polls`);
});

test('a 401 drops the cached verdict immediately', async () => {
  // Otherwise a dead session would be polled for a full minute before anyone
  // noticed.
  forceAuthRecheck();
  const page = countingPage({ claimableStatus: 401 });
  await runCheck(page, config(), false);
  const afterFirst = page.counts.auth;
  await runCheck(page, config(), false);
  assert.ok(page.counts.auth > afterFirst, 'a 401 must force a re-check next cycle');
});
