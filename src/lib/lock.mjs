import { open, unlink, readFile, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { DATA_DIR } from './paths.mjs';

const LOCK_PATH = path.join(DATA_DIR, 'claim.lock');
// The holder rewrites the lock's timestamp every poll cycle. If it hasn't been
// touched in this long, treat it as abandoned (crash, power loss, or a reused
// PID that happens to be alive) and take it over.
const STALE_MS = 90 * 1000;

function readLock(raw) {
  const s = String(raw).trim();
  try {
    const o = JSON.parse(s);
    if (o && typeof o === 'object' && !Array.isArray(o)) {
      return { pid: Number(o.pid) || 0, ts: Number(o.ts) || 0 };
    }
  } catch {
    /* not JSON */
  }
  // legacy / bare pid (note: a bare integer is itself valid JSON, so this must
  // come after the object check, not in the catch)
  return { pid: Number(s) || 0, ts: 0 };
}

function pidAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

function stamp() {
  return JSON.stringify({ pid: process.pid, ts: Date.now() });
}

const noopRelease = async () => {};

async function writeOurLock() {
  const fh = await open(LOCK_PATH, 'w');
  try {
    await fh.write(stamp());
  } finally {
    await fh.close();
  }
}

function ours() {
  return {
    ok: true,
    release: async () => {
      try {
        const { pid } = readLock(await readFile(LOCK_PATH, 'utf8'));
        if (pid === process.pid) await unlink(LOCK_PATH);
      } catch {
        /* already gone */
      }
    },
  };
}

/**
 * Best-effort exclusive lock so only ONE bot process runs the claim path at a
 * time. Notify-only polling still works without the lock. Returns { ok, release }.
 * If ok is false, this process must not auto-claim.
 */
export async function acquireClaimLock() {
  await mkdir(DATA_DIR, { recursive: true });

  try {
    const fh = await open(LOCK_PATH, 'wx'); // create exclusively
    try {
      await fh.write(stamp());
    } finally {
      await fh.close();
    }
    return ours();
  } catch (e) {
    if (e.code !== 'EEXIST') return { ok: false, release: noopRelease };
  }

  // Lock exists — take it over unless a live process is genuinely still holding
  // it. "Held" needs BOTH: the owning process is alive AND (for a timestamped
  // lock) its heartbeat is recent. So a lock left by a just-killed process is
  // reclaimed immediately (fast restart), and a stale lock whose PID got reused
  // by an unrelated process is reclaimed once the heartbeat goes cold.
  try {
    const { pid, ts } = readLock(await readFile(LOCK_PATH, 'utf8'));
    const foreign = pid && pid !== process.pid;
    const heartbeatFresh = ts === 0 || Date.now() - ts < STALE_MS;
    const held = pidAlive(pid) && heartbeatFresh;
    if (foreign && held) {
      return { ok: false, release: noopRelease };
    }
    await writeOurLock();
    return ours();
  } catch {
    return { ok: false, release: noopRelease };
  }
}

/** Call once per poll cycle while holding the lock, to keep it fresh. */
export async function refreshClaimLock() {
  try {
    const { pid } = readLock(await readFile(LOCK_PATH, 'utf8'));
    if (pid === process.pid || pid === 0) await writeOurLock();
  } catch {
    // lock vanished — recreate it so we keep holding it
    try {
      await writeOurLock();
    } catch {
      /* ignore */
    }
  }
}
