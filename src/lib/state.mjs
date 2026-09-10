import { readFile, writeFile, rename, copyFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { STATE_PATH } from './paths.mjs';

const BAK_PATH = STATE_PATH + '.bak';
const TMP_PATH = STATE_PATH + '.tmp';

function empty() {
  return {
    projects: {}, // per-project poll state (last seen tasks, notify timing)
    claims: {}, // per-project: { lastBlockedNotifyAt }
    claimLog: [], // GLOBAL: ISO timestamps of confirmed auto-claims, all projects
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
    lastClaimAttemptAt: Number(parsed.lastClaimAttemptAt) || 0,
    loadFailed: false,
  };
}

/**
 * Read state. On a genuine first run returns empty state. If a state file
 * exists but is unreadable/corrupt (torn write), tries the .bak; if that also
 * fails, returns empty state with loadFailed:true so the claim path stands down
 * instead of treating a lost ledger as "zero claims so far".
 */
export async function loadState() {
  let raw;
  try {
    raw = await readFile(STATE_PATH, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') {
      try {
        raw = await readFile(BAK_PATH, 'utf8');
      } catch {
        return empty();
      }
    } else {
      return { ...empty(), loadFailed: true };
    }
  }

  try {
    return merge(JSON.parse(raw));
  } catch {
    try {
      return merge(JSON.parse(await readFile(BAK_PATH, 'utf8')));
    } catch {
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
  await writeFile(TMP_PATH, JSON.stringify(persist, null, 2));
  try {
    await copyFile(STATE_PATH, BAK_PATH);
  } catch {
    /* no prior file to back up */
  }
  await rename(TMP_PATH, STATE_PATH);
}
