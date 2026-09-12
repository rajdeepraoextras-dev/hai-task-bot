// The dashboard's on/off switch for auto-claiming.
//
// Deliberately a small file of its own rather than a config key or a field in
// state.json:
//   - config.json is read once at startup, so a change there would need a restart
//   - state.json is rewritten by the poll loop every cycle, and having the
//     dashboard write it too would race the bot's own saves
// This file is written only by the dashboard and read only by the claim path,
// so there is no contention. It survives restarts, which is the point: pausing
// from your phone should still hold after the PC reboots.
//
// "Paused" stops CLAIMING only. Polling, notifications, the dashboard and the
// tunnel all keep running, which is what makes it possible to un-pause remotely.
import { readFile, writeFile, rename } from 'node:fs/promises';
import path from 'node:path';
import { DATA_DIR } from './paths.mjs';

const PAUSE_PATH = path.join(DATA_DIR, 'pause.json');

/** { paused, since, by } — defaults to running when the file is missing/corrupt. */
export async function readPause() {
  try {
    const raw = JSON.parse(await readFile(PAUSE_PATH, 'utf8'));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { paused: false };
    return { paused: raw.paused === true, since: Number(raw.since) || 0, by: raw.by || null };
  } catch {
    // Missing file is the normal "running" case. A corrupt one must NOT wedge
    // the bot off, so fail open: an unreadable switch means keep working.
    return { paused: false };
  }
}

export async function setPause(paused, by = 'dashboard') {
  const body = { paused: !!paused, since: Date.now(), by };
  const tmp = `${PAUSE_PATH}.tmp`;
  await writeFile(tmp, JSON.stringify(body, null, 2));
  await rename(tmp, PAUSE_PATH);
  return body;
}
