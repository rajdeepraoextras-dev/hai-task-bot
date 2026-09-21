// The "Claude check" card: a written verdict on whether the bot is actually fine.
//
// Everything else on this dashboard is a number the bot reports about itself. A
// bot that has quietly stopped claiming still reports healthy polls, which is
// exactly the failure that cost a whole night once. This card is the other
// thing: a periodic read of the log by someone looking for trouble, written
// down in plain words.
//
// The important property is that it EXPIRES. A verdict of "all good" frozen at
// 03:00 is worse than no card at all, because it reads as reassurance at a
// glance. So the card carries the age of its own verdict and goes stale on its
// own, without anyone having to remember to invalidate it.
import { readFile, writeFile, rename } from 'node:fs/promises';
import { join } from 'node:path';
import { DATA_DIR } from './paths.mjs';

export const CLAUDE_CHECK_PATH = join(DATA_DIR, 'claude-check.json');

// Checks are hourly. Past 95 minutes one has been missed, and the verdict stops
// being evidence about right now.
export const STALE_AFTER_MS = 95 * 60 * 1000;
// Past this, nobody is watching at all - say so loudly rather than showing an
// old opinion in small grey text.
export const ABANDONED_AFTER_MS = 4 * 60 * 60 * 1000;

const VERDICTS = new Set(['ok', 'warn', 'bad']);

/**
 * Read the last written verdict. Never throws: a missing, half-written or
 * corrupt file must not take the dashboard down with it.
 *
 * @param {number} [now] injectable for tests
 */
export async function readClaudeCheck(now = Date.now()) {
  let raw;
  try {
    raw = await readFile(CLAUDE_CHECK_PATH, 'utf8');
  } catch {
    return { present: false };
  }

  let o;
  try {
    o = JSON.parse(raw);
  } catch {
    return { present: false, error: 'unreadable' };
  }
  if (!o || typeof o !== 'object') return { present: false, error: 'unreadable' };

  const at = Date.parse(o.at);
  // A verdict with no usable timestamp cannot be aged, and an un-ageable
  // verdict is precisely the stale-green problem. Refuse it.
  if (!Number.isFinite(at)) return { present: false, error: 'undated' };

  const ageMs = Math.max(0, now - at);
  const verdict = VERDICTS.has(o.verdict) ? o.verdict : 'warn';

  return {
    present: true,
    at: new Date(at).toISOString(),
    ageMs,
    stale: ageMs > STALE_AFTER_MS,
    abandoned: ageMs > ABANDONED_AFTER_MS,
    verdict,
    headline: String(o.headline || '').slice(0, 300),
    notes: Array.isArray(o.notes) ? o.notes.map((n) => String(n).slice(0, 300)).slice(0, 8) : [],
    metrics: o.metrics && typeof o.metrics === 'object' ? o.metrics : {},
    nextAt: Number.isFinite(Date.parse(o.nextAt)) ? new Date(Date.parse(o.nextAt)).toISOString() : null,
  };
}

/**
 * Write a verdict. Writes to a temp file and renames, so the dashboard can
 * never read a half-written file.
 */
export async function writeClaudeCheck(entry, now = Date.now()) {
  const body = {
    at: new Date(now).toISOString(),
    verdict: VERDICTS.has(entry?.verdict) ? entry.verdict : 'warn',
    headline: String(entry?.headline || '').slice(0, 300),
    notes: Array.isArray(entry?.notes) ? entry.notes.map((n) => String(n).slice(0, 300)).slice(0, 8) : [],
    metrics: entry?.metrics && typeof entry.metrics === 'object' ? entry.metrics : {},
    nextAt: entry?.nextAt || null,
  };
  const tmp = CLAUDE_CHECK_PATH + '.tmp';
  await writeFile(tmp, JSON.stringify(body, null, 2) + '\n');
  await rename(tmp, CLAUDE_CHECK_PATH);
  return body;
}
