// The Claude check card.
//
// The one property worth defending is that a verdict EXPIRES. A green "all
// good" left on screen by a session that stopped checking is worse than an
// empty card, because it reads as an active reassurance at a glance.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = await mkdtemp(join(tmpdir(), 'ccheck-'));
process.env.HAI_BOT_DATA_DIR = dir;

const { readClaudeCheck, writeClaudeCheck, CLAUDE_CHECK_PATH, STALE_AFTER_MS, ABANDONED_AFTER_MS } =
  await import('./claude-check.mjs');

const T0 = Date.parse('2026-09-21T12:00:00.000Z');
const put = (o) => writeFile(CLAUDE_CHECK_PATH, JSON.stringify(o));

test('a missing file is reported as absent, not as an error', async () => {
  await rm(CLAUDE_CHECK_PATH, { force: true });
  const r = await readClaudeCheck(T0);
  assert.equal(r.present, false);
  assert.equal(r.error, undefined);
});

test('a fresh verdict is present and not stale', async () => {
  await writeClaudeCheck({ verdict: 'ok', headline: 'Bot healthy', notes: ['a'], metrics: { polls: 25 } }, T0);
  const r = await readClaudeCheck(T0 + 60_000);
  assert.equal(r.present, true);
  assert.equal(r.verdict, 'ok');
  assert.equal(r.headline, 'Bot healthy');
  assert.equal(r.stale, false);
  assert.equal(r.abandoned, false);
  assert.deepEqual(r.metrics, { polls: 25 });
});

test('it goes stale once an hourly check has been missed', async () => {
  await writeClaudeCheck({ verdict: 'ok', headline: 'Bot healthy' }, T0);
  assert.equal((await readClaudeCheck(T0 + STALE_AFTER_MS - 1000)).stale, false);
  const r = await readClaudeCheck(T0 + STALE_AFTER_MS + 1000);
  assert.equal(r.stale, true, 'a missed check must stop reading as current');
  assert.equal(r.verdict, 'ok', 'the old verdict is still reported, just flagged');
});

test('and abandoned when nobody has checked for hours', async () => {
  await writeClaudeCheck({ verdict: 'ok', headline: 'Bot healthy' }, T0);
  const r = await readClaudeCheck(T0 + ABANDONED_AFTER_MS + 1000);
  assert.equal(r.abandoned, true);
  assert.equal(r.stale, true, 'abandoned implies stale');
});

test('an undated verdict is refused, because it can never be aged', async () => {
  // This is the stale-green failure in its purest form: no timestamp means the
  // card could show "all good" forever.
  await put({ verdict: 'ok', headline: 'looks fine' });
  const r = await readClaudeCheck(T0);
  assert.equal(r.present, false);
  assert.equal(r.error, 'undated');

  await put({ at: 'not a date', verdict: 'ok' });
  assert.equal((await readClaudeCheck(T0)).present, false);
});

test('corrupt or half-written JSON never throws', async () => {
  await writeFile(CLAUDE_CHECK_PATH, '{"at":"2026-09-21T12:00:00Z","verd');
  const r = await readClaudeCheck(T0);
  assert.equal(r.present, false);
  assert.equal(r.error, 'unreadable');
});

test('an unknown verdict degrades to warn, never to ok', async () => {
  // A typo must not paint the card green.
  await put({ at: new Date(T0).toISOString(), verdict: 'fine', headline: 'x' });
  assert.equal((await readClaudeCheck(T0)).verdict, 'warn');
  await put({ at: new Date(T0).toISOString(), headline: 'x' });
  assert.equal((await readClaudeCheck(T0)).verdict, 'warn');
});

test('a future timestamp cannot produce a negative age', async () => {
  await put({ at: new Date(T0 + 600_000).toISOString(), verdict: 'ok' });
  const r = await readClaudeCheck(T0);
  assert.ok(r.ageMs >= 0);
  assert.equal(r.stale, false);
});

test('fields are bounded so a long note cannot break the layout', async () => {
  await writeClaudeCheck(
    { verdict: 'ok', headline: 'h'.repeat(900), notes: Array.from({ length: 30 }, () => 'n'.repeat(900)) },
    T0,
  );
  const r = await readClaudeCheck(T0);
  assert.ok(r.headline.length <= 300);
  assert.ok(r.notes.length <= 8);
  assert.ok(r.notes.every((n) => n.length <= 300));
});

test('a non-array notes field does not crash the reader', async () => {
  await put({ at: new Date(T0).toISOString(), verdict: 'ok', notes: 'just a string', metrics: 'nope' });
  const r = await readClaudeCheck(T0);
  assert.deepEqual(r.notes, []);
  assert.deepEqual(r.metrics, {});
});

test('the write is atomic, so the dashboard never reads a partial file', async () => {
  const src = await (await import('node:fs/promises')).readFile(new URL('./claude-check.mjs', import.meta.url), 'utf8');
  assert.match(src, /\.tmp/, 'writes go to a temp path');
  assert.match(src, /rename\(/, 'and are renamed into place');
});
