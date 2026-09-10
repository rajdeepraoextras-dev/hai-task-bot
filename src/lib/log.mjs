import { appendFile, mkdir, stat, rename, rm } from 'node:fs/promises';
import { DATA_DIR, LOG_PATH } from './paths.mjs';

const MAX_LOG_BYTES = 8 * 1024 * 1024; // rotate at ~8 MB, keep one previous file
const ROTATE_CHECK_EVERY = 200; // stat the file only every N writes

let ready = false;
let writes = 0;

async function ensureDir() {
  if (ready) return;
  await mkdir(DATA_DIR, { recursive: true });
  ready = true;
}

async function rotateIfBig() {
  if (writes++ % ROTATE_CHECK_EVERY !== 0) return;
  try {
    const s = await stat(LOG_PATH);
    if (s.size > MAX_LOG_BYTES) {
      await rm(LOG_PATH + '.1', { force: true });
      await rename(LOG_PATH, LOG_PATH + '.1');
    }
  } catch {
    /* first run / race — ignore */
  }
}

export async function log(...parts) {
  const line = `[${new Date().toISOString()}] ${parts
    .map((p) => (typeof p === 'string' ? p : JSON.stringify(p)))
    .join(' ')}`;
  console.log(line);
  try {
    await ensureDir();
    await rotateIfBig();
    await appendFile(LOG_PATH, line + '\n');
  } catch {
    /* logging must never throw */
  }
}
