import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { rm, mkdir, readFile, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';

process.env.HAI_BOT_DATA_DIR = path.join(os.tmpdir(), 'hai-bot-lock-test-' + process.pid);
const { acquireClaimLock, refreshClaimLock } = await import('./lock.mjs');
const { DATA_DIR } = await import('./paths.mjs');
const LOCK_PATH = path.join(DATA_DIR, 'claim.lock');

const readHolder = async () => JSON.parse(await readFile(LOCK_PATH, 'utf8')).pid;

test.beforeEach(async () => {
  await rm(DATA_DIR, { recursive: true, force: true });
  await mkdir(DATA_DIR, { recursive: true });
});
test.after(async () => rm(DATA_DIR, { recursive: true, force: true }));

test('acquire then release', async () => {
  const a = await acquireClaimLock();
  assert.equal(a.ok, true);
  assert.equal(await readHolder(), process.pid);
  await a.release();
  await assert.rejects(readFile(LOCK_PATH, 'utf8')); // file gone
});

test('a live foreign holder (legacy bare-pid lock) blocks acquisition', async () => {
  await writeFile(LOCK_PATH, String(process.ppid)); // parent pid, guaranteed alive
  const b = await acquireClaimLock();
  assert.equal(b.ok, false);
});

test('a fresh timestamped foreign lock blocks acquisition', async () => {
  await writeFile(LOCK_PATH, JSON.stringify({ pid: process.ppid, ts: Date.now() }));
  const b = await acquireClaimLock();
  assert.equal(b.ok, false);
});

test('a stale timestamped foreign lock is taken over (no PID check needed)', async () => {
  // ts far in the past => abandoned, even though pid is alive.
  await writeFile(LOCK_PATH, JSON.stringify({ pid: process.ppid, ts: Date.now() - 10 * 60 * 1000 }));
  const c = await acquireClaimLock();
  assert.equal(c.ok, true, 'stale lock should be reclaimed');
  assert.equal(await readHolder(), process.pid);
  await c.release();
});

test('a fresh timestamped lock left by a just-killed process is taken over immediately (fast restart)', async () => {
  const deadPid = Number(
    execFileSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))']).toString(),
  );
  await writeFile(LOCK_PATH, JSON.stringify({ pid: deadPid, ts: Date.now() })); // fresh ts, dead pid
  const c = await acquireClaimLock();
  assert.equal(c.ok, true, 'a dead holder means the lock is free regardless of heartbeat age');
  assert.equal(await readHolder(), process.pid);
  await c.release();
});

test('a legacy bare-pid lock held by a dead PID is taken over', async () => {
  const deadPid = Number(
    execFileSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))']).toString(),
  );
  await writeFile(LOCK_PATH, String(deadPid));
  const c = await acquireClaimLock();
  assert.equal(c.ok, true, 'stale lock should be reclaimed');
  assert.equal(await readHolder(), process.pid);
  await c.release();
});

test('refreshClaimLock keeps our timestamp current', async () => {
  const a = await acquireClaimLock();
  const t1 = JSON.parse(await readFile(LOCK_PATH, 'utf8')).ts;
  await new Promise((r) => setTimeout(r, 10));
  await refreshClaimLock();
  const t2 = JSON.parse(await readFile(LOCK_PATH, 'utf8')).ts;
  assert.ok(t2 > t1, 'timestamp advanced');
  await a.release();
});
