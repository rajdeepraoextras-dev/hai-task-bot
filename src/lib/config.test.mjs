// config.mjs is where the hard ceiling, the dry-run default, and the enabled
// gate live — a regression here silently loosens the whole safety model.
import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { mkdir, writeFile, rm } from 'node:fs/promises';

const DIR = path.join(os.tmpdir(), 'hai-bot-config-test-' + process.pid);
const CFG = path.join(DIR, 'config.json');
process.env.HAI_BOT_CONFIG = CFG;

const { loadConfig } = await import('./config.mjs');

test.before(() => mkdir(DIR, { recursive: true }));
test.after(() => rm(DIR, { recursive: true, force: true }));

const base = {
  telegramBotToken: '1:abc',
  telegramChatId: '42',
  projects: [{ id: 'p1', name: 'P1' }],
};
const write = (cfg) => writeFile(CFG, JSON.stringify({ ...base, ...cfg }));

test('defaults are safe: autoClaim off, dryRun on', async () => {
  await write({});
  const c = await loadConfig();
  assert.equal(c.autoClaim.enabled, false);
  assert.equal(c.autoClaim.dryRun, true);
});

test('enabled requires exactly true (not "true", not 1)', async () => {
  await write({ autoClaim: { enabled: 'true', projects: ['p1'] } });
  assert.equal((await loadConfig()).autoClaim.enabled, false);
});

test('dryRun defaults true even when enabled is set', async () => {
  await write({ autoClaim: { enabled: true, projects: ['p1'] } });
  assert.equal((await loadConfig()).autoClaim.dryRun, true);
});

test('maxConcurrentClaimed is clamped to [1, 10]', async () => {
  await write({ autoClaim: { enabled: true, projects: ['p1'], maxConcurrentClaimed: 999 } });
  assert.equal((await loadConfig()).autoClaim.maxConcurrentClaimed, 10);
  await write({ autoClaim: { enabled: true, projects: ['p1'], maxConcurrentClaimed: 0 } });
  assert.equal((await loadConfig()).autoClaim.maxConcurrentClaimed, 1);
});

test('maxClaimsPerDay is clamped to <= 50', async () => {
  await write({ autoClaim: { enabled: true, projects: ['p1'], maxClaimsPerDay: 9999 } });
  assert.equal((await loadConfig()).autoClaim.maxClaimsPerDay, 50);
});

test('minSecondsBetweenClaims floor is 1', async () => {
  await write({ autoClaim: { enabled: true, projects: ['p1'], minSecondsBetweenClaims: 0 } });
  assert.equal((await loadConfig()).autoClaim.minSecondsBetweenClaims, 1);
});

test('autoClaim.projects must be a subset of projects', async () => {
  await write({ autoClaim: { enabled: true, projects: ['p1', 'not-a-project'] } });
  await assert.rejects(loadConfig(), /ids not in projects/);
});

test('enabled with an empty autoClaim.projects is rejected', async () => {
  await write({ autoClaim: { enabled: true, projects: [] } });
  await assert.rejects(loadConfig(), /projects is empty/);
});

test('activeHours must be HH:MM', async () => {
  await write({ autoClaim: { enabled: true, projects: ['p1'], activeHours: { start: '8am', end: '23:00' } } });
  await assert.rejects(loadConfig(), /HH:MM/);
});

test('activeHours: null means always active', async () => {
  await write({ autoClaim: { enabled: true, projects: ['p1'], activeHours: null } });
  assert.equal((await loadConfig()).autoClaim.activeHours, null);
});

test('pollIntervalSeconds is clamped to [1, 3600], bad values -> 90', async () => {
  // 1s is allowed: the poll gap IS the detection latency, and the request
  // budget in hai.mjs is what actually keeps us under the portal's rate limit.
  await write({ pollIntervalSeconds: 1 });
  assert.equal((await loadConfig()).pollIntervalSeconds, 1);
  await write({ pollIntervalSeconds: 0 });
  assert.equal((await loadConfig()).pollIntervalSeconds, 1, 'zero would be a busy loop');
  await write({ pollIntervalSeconds: -5 });
  assert.equal((await loadConfig()).pollIntervalSeconds, 1, 'negative must not invert the sleep');
  await write({ pollIntervalSeconds: 99999 });
  assert.equal((await loadConfig()).pollIntervalSeconds, 3600);
  await write({ pollIntervalSeconds: 'abc' });
  assert.equal((await loadConfig()).pollIntervalSeconds, 90);
});

test('missing telegram credentials are rejected', async () => {
  await write({ telegramBotToken: 'PASTE_FROM_BOTFATHER' });
  await assert.rejects(loadConfig(), /telegramBotToken/);
});
