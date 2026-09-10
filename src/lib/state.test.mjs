import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { writeFile, rm, mkdir } from 'node:fs/promises';

process.env.HAI_BOT_DATA_DIR = path.join(os.tmpdir(), 'hai-bot-state-test-' + process.pid);
const { STATE_PATH } = await import('./paths.mjs');
const { loadState, saveState } = await import('./state.mjs');

const dir = path.dirname(STATE_PATH);

test.beforeEach(async () => {
  await rm(dir, { recursive: true, force: true });
  await mkdir(dir, { recursive: true });
});
test.after(async () => rm(dir, { recursive: true, force: true }));

test('first run returns empty state, not loadFailed', async () => {
  const s = await loadState();
  assert.equal(s.loadFailed, false);
  assert.deepEqual(s.claimLog, []);
  assert.equal(s.lastClaimAttemptAt, 0);
});

test('round-trips claimLog and lastClaimAttemptAt', async () => {
  const s = await loadState();
  s.claimLog.push('2026-09-04T00:00:00.000Z');
  s.lastClaimAttemptAt = 123456;
  await saveState(s);
  const s2 = await loadState();
  assert.deepEqual(s2.claimLog, ['2026-09-04T00:00:00.000Z']);
  assert.equal(s2.lastClaimAttemptAt, 123456);
});

test('saveState keeps a .bak of the previous good file', async () => {
  const s = await loadState();
  s.claimLog = ['a'];
  await saveState(s);
  s.claimLog = ['a', 'b'];
  await saveState(s);
  const { readFile } = await import('node:fs/promises');
  const bak = JSON.parse(await readFile(STATE_PATH + '.bak', 'utf8'));
  assert.deepEqual(bak.claimLog, ['a']); // backup is the prior version
});

test('corrupt state.json + no usable backup => loadFailed:true (do not treat as zero claims)', async () => {
  await writeFile(STATE_PATH, '{ this is not json');
  const s = await loadState();
  assert.equal(s.loadFailed, true);
});

test('corrupt state.json but valid .bak => recovers from backup', async () => {
  await writeFile(STATE_PATH + '.bak', JSON.stringify({ claimLog: ['x'], lastClaimAttemptAt: 7 }));
  await writeFile(STATE_PATH, 'TORN');
  const s = await loadState();
  assert.equal(s.loadFailed, false);
  assert.deepEqual(s.claimLog, ['x']);
  assert.equal(s.lastClaimAttemptAt, 7);
});

test('loadFailed sentinel is never persisted', async () => {
  const s = { claimLog: [], claims: {}, projects: {}, lastClaimAttemptAt: 0, loadFailed: true };
  await saveState(s);
  const { readFile } = await import('node:fs/promises');
  const raw = JSON.parse(await readFile(STATE_PATH, 'utf8'));
  assert.equal('loadFailed' in raw, false);
});
