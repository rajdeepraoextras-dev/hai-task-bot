import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { writeFile, readFile, rm, mkdir } from 'node:fs/promises';

process.env.HAI_BOT_DATA_DIR = path.join(os.tmpdir(), 'hai-bot-state-test-' + process.pid);
const { STATE_PATH } = await import('./paths.mjs');
const { loadState, saveState } = await import('./state.mjs');

const dir = path.dirname(STATE_PATH);

test.beforeEach(async () => {
  // Remove the state FILES rather than the whole directory. Tearing the
  // directory down and recreating it before every test raced with Windows
  // (an occasional write landed before the new dir was really there), which
  // showed up as a flaky "empty state file" failure roughly one run in three.
  await mkdir(dir, { recursive: true });
  await Promise.all(
    [STATE_PATH, STATE_PATH + '.bak', STATE_PATH + '.tmp'].map((f) => rm(f, { force: true })),
  );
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

// --- 2026-09-13: both copies came back as pure NUL ------------------------
// An OS-level crash committed the rename while the data was still in cache, so
// state.json AND state.json.bak were each 8865 bytes of \0. loadState refused to
// treat that as "zero claims" (correct), but with no recovery path that left
// claiming switched off for about nine hours before anyone noticed.

const NUL = String.fromCharCode(0);

test('both copies blank (all NUL) => resets and keeps working, does NOT wedge off', async () => {
  await writeFile(STATE_PATH, NUL.repeat(8865));
  await writeFile(STATE_PATH + '.bak', NUL.repeat(8865));
  const s = await loadState();
  assert.equal(s.loadFailed, false, 'must not stand down: there is no ledger inside zeros to protect');
  assert.equal(s.wasReset, true, 'and it says so, rather than resetting silently');
  assert.deepEqual(s.claimLog, []);
});

test('an empty state file is treated the same way', async () => {
  await writeFile(STATE_PATH, '');
  await writeFile(STATE_PATH + '.bak', '');
  const s = await loadState();
  assert.equal(s.loadFailed, false);
  assert.equal(s.wasReset, true);
});

test('blank primary but a GOOD backup recovers the real ledger, no reset', async () => {
  // saveState backs up the PREVIOUS file, so write the good copy to .bak
  // directly rather than relying on that ordering.
  const good = { projects: {}, claims: {}, claimLog: ['2026-09-13T01:00:00.000Z'], lastClaimAttemptAt: 0 };
  await writeFile(STATE_PATH + '.bak', JSON.stringify(good));
  await writeFile(STATE_PATH, NUL.repeat(4096)); // primary nuked, .bak intact
  const s = await loadState();
  assert.deepEqual(s.claimLog, ['2026-09-13T01:00:00.000Z'], 'the backup is preferred over resetting');
  assert.equal(s.wasReset, undefined);
  assert.equal(s.loadFailed, false);
});

test('PARTIAL corruption still fails closed — that one might hold a real ledger', async () => {
  await writeFile(STATE_PATH, '{"claimLog":["2026-09-13T01:00:00.000Z","2026-0');
  await writeFile(STATE_PATH + '.bak', '{"claimLog":["2026-09-13T0');
  const s = await loadState();
  assert.equal(s.loadFailed, true, 'truncated JSON is ambiguous: stand down rather than risk double-claiming');
  assert.equal(s.wasReset, undefined);
});

test('saveState flushes to disk before renaming', async () => {
  // The durability fix: without an fsync the rename can land while the bytes
  // are still in cache, which is how the file became zeros in the first place.
  const src = await readFile(new URL('./state.mjs', import.meta.url), 'utf8');
  assert.match(src, /fh\.sync\(\)/, 'saveState must fsync the temp file before rename');
  const syncAt = src.indexOf('fh.sync()');
  const renameAt = src.indexOf('rename(TMP_PATH', syncAt);
  assert.ok(renameAt > syncAt, 'the fsync has to come BEFORE the rename to be worth anything');
});
