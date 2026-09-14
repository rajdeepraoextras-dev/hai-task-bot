import { readFile, writeFile, rename, copyFile, mkdir, open } from 'node:fs/promises';
import path from 'node:path';
import { STATE_PATH } from './paths.mjs';
import { log } from './log.mjs';

const BAK_PATH = STATE_PATH + '.bak';
const TMP_PATH = STATE_PATH + '.tmp';

function empty() {
  return {
    projects: {}, // per-project poll state (last seen tasks, notify timing)
    claims: {}, // per-project: { lastBlockedNotifyAt }
    claimLog: [], // GLOBAL: ISO timestamps of confirmed auto-claims, all projects
    dropLog: [], // GLOBAL: epoch ms of observed batch arrivals, for schedule inference
    deadTasks: {}, // taskId -> epoch ms until which it is known claimed by another fellow
    claimNextOkAt: 0, // epoch ms before which task.claimNextTask is still in cooldown
    lastClaimAttemptAt: 0, // GLOBAL: epoch ms of the last claim attempt (incl. failed / dry-run)
    lastSessionAlertAt: 0,
    lastHeartbeatAt: 0,
    loadFailed: false, // true => a state file existed but could not be read => callers must not claim
  };
}

function merge(parsed) {
  // A torn/half-zeroed write or a bad hand-edit can leave valid JSON that
  // isn't a state object (42, true, "x", [ ... ]). JSON.parse won't throw on
  // those, so guard here — the caller turns a throw into the .bak fallback /
  // loadFailed sentinel rather than silently reading it as "zero claims".
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('state file is not a JSON object');
  }
  const base = empty();
  return {
    ...base,
    ...parsed,
    projects: parsed.projects && typeof parsed.projects === 'object' ? { ...parsed.projects } : {},
    claims: parsed.claims && typeof parsed.claims === 'object' ? { ...parsed.claims } : {},
    claimLog: Array.isArray(parsed.claimLog) ? parsed.claimLog : [],
    dropLog: Array.isArray(parsed.dropLog) ? parsed.dropLog.filter((n) => Number.isFinite(n)) : [],
    deadTasks: parsed.deadTasks && typeof parsed.deadTasks === 'object' && !Array.isArray(parsed.deadTasks) ? { ...parsed.deadTasks } : {},
    claimNextOkAt: Number(parsed.claimNextOkAt) || 0,
    lastClaimAttemptAt: Number(parsed.lastClaimAttemptAt) || 0,
    loadFailed: false,
  };
}

/**
 * A file of nothing but NUL bytes (or an empty one) is what an OS-level crash
 * leaves behind: the rename committed but the data never reached disk. It is
 * distinguishable from a torn write that still holds real content, and the
 * distinction matters — there is no ledger inside a run of zeros to protect, so
 * refusing to claim forever on account of it gains nothing at all.
 */
function isBlankCorruption(raw) {
  if (typeof raw !== 'string') return false;
  if (raw.length === 0) return true;
  // charCodeAt rather than a regex: writing a NUL escape into this source
  // once put a real NUL byte in the file and silently broke the check.
  for (let i = 0; i < raw.length; i++) if (raw.charCodeAt(i) !== 0) return false;
  return true;
}

async function readOrNull(p) {
  try {
    return await readFile(p, 'utf8');
  } catch {
    return null;
  }
}

/**
 * Read state. On a genuine first run returns empty state. If a state file
 * exists but is unreadable/corrupt (torn write), tries the .bak; if that also
 * fails, returns empty state with loadFailed:true so the claim path stands down
 * instead of treating a lost ledger as "zero claims so far".
 *
 * The one exception is blank corruption (see above): when BOTH copies are just
 * zeros there is nothing to stand down to protect, so it resets and says so
 * loudly rather than silently leaving the bot switched off.
 */
export async function loadState() {
  const raw = await readOrNull(STATE_PATH);
  if (raw === null) {
    const bakOnly = await readOrNull(BAK_PATH);
    if (bakOnly === null) return empty(); // genuine first run
    try {
      return merge(JSON.parse(bakOnly));
    } catch {
      return { ...empty(), loadFailed: true };
    }
  }

  try {
    return merge(JSON.parse(raw));
  } catch {
    const bak = await readOrNull(BAK_PATH);
    try {
      return merge(JSON.parse(bak));
    } catch {
      if (isBlankCorruption(raw) && (bak === null || isBlankCorruption(bak))) {
        log(
          'state: state.json and its backup are both blank (all NUL) — an unclean shutdown lost the ledger. ' +
            'Resetting to empty so claiming can continue; the claim history for today is gone.',
        );
        return { ...empty(), wasReset: true };
      }
      return { ...empty(), loadFailed: true };
    }
  }
}

/**
 * Atomic write: serialize to <state>.tmp, back up the current file to
 * <state>.bak, then rename tmp over the real file (atomic on one volume).
 * A kill at any point leaves either the old file or the new file intact,
 * never a truncated one.
 */
export async function saveState(state) {
  await mkdir(path.dirname(STATE_PATH), { recursive: true });
  const { loadFailed, ...persist } = state; // never persist the sentinel
  void loadFailed;

  // fsync BEFORE the rename, or the rename is not actually atomic against the
  // machine losing power: the filesystem can commit the metadata while the data
  // blocks are still in cache, and the file comes back as a run of NUL bytes.
  // That is exactly what happened on 2026-09-13 — state.json AND its .bak were
  // both 8865 bytes of \0, which wedged claiming off until someone noticed.
  const fh = await open(TMP_PATH, 'w');
  try {
    await fh.writeFile(JSON.stringify(persist, null, 2));
    await fh.sync();
  } finally {
    await fh.close();
  }

  try {
    await copyFile(STATE_PATH, BAK_PATH);
  } catch {
    /* no prior file to back up */
  }
  await rename(TMP_PATH, STATE_PATH);
}
