// Counting polls is not counting successful polls.
//
// 2026-09-24: a thunderstorm made the wifi drop repeatedly. The bot kept
// polling at a full 28/min and kept writing a log line for every poll, but
// every one came back `"Project Dynamo":"error 0"` from a `TypeError: Failed
// to fetch`. Three separate health checks counted poll LINES, saw 28/min and
// reported the bot healthy - while it was blind for 40 minutes and would have
// seen nothing if a board had dropped. The user had to push back three times.
//
// These are the exact log lines from that episode.
import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, writeFile } from 'node:fs/promises';

process.env.HAI_BOT_REQ_LIMIT = '0';
const dir = await mkdtemp(path.join(os.tmpdir(), 'poll-health-'));
process.env.HAI_BOT_DATA_DIR = dir;

const { LOG_PATH, STATE_PATH } = await import('./paths.mjs');
const { buildStatus } = await import('./dashboard.mjs');

const PID = 'a1d39753-ae51-41df-8c86-2b7e73c6bd6b';
const CONFIG = {
  pollIntervalSeconds: 2,
  projects: [{ id: PID, name: 'Project Dynamo' }],
  autoClaim: { enabled: true, dryRun: false, maxClaimsPerDay: 0, maxConcurrentClaimed: 0 },
};
// buildStatus reads state.json; without it the status build throws before it
// ever reaches the health tally.
await writeFile(
  STATE_PATH,
  JSON.stringify({ claimLog: [], claimNextOkAt: 0, projects: { [PID]: { held: { count: 0, ids: [], at: Date.now() } } } }),
);

const OK = (t) => `[${t}] poll {"authenticated":true,"projects":{"Project Dynamo":{"tasks":0,"newTasks":0,"hasClaimable":false,"new":0,"notified":false}}}`;
// Verbatim from data/bot.log during the outage.
const BAD = (t) => `[${t}] poll {"authenticated":true,"projects":{"Project Dynamo":"error 0"}}`;

/** n lines, ending `now`, one every 2s, built by `make`. */
const lines = (n, make, endMs) =>
  Array.from({ length: n }, (_, i) => make(new Date(endMs - (n - i) * 2000).toISOString()));

async function healthFor(list) {
  await writeFile(LOG_PATH, list.join('\n') + '\n');
  const s = await buildStatus(CONFIG);
  return s.health;
}

test('a healthy run reports no failed polls', async () => {
  const h = await healthFor(lines(60, OK, Date.now()));
  assert.equal(h.polls, 60);
  assert.equal(h.pollsFailed, 0);
  assert.equal(h.pollsOk, 60);
  assert.equal(h.pollFailPct, 0);
  assert.equal(h.blind, false);
});

test('THE case: full poll rate, every poll failing, must not read as healthy', async () => {
  // This is what 28/min of nothing looks like. The old check saw 60 polls and
  // called it fine.
  const h = await healthFor(lines(60, BAD, Date.now()));
  assert.equal(h.polls, 60, 'the polls did happen');
  assert.equal(h.pollsFailed, 60, 'and every one of them failed');
  assert.equal(h.pollsOk, 0);
  assert.equal(h.pollFailPct, 100);
  assert.equal(h.blind, true, 'polling at full rate and seeing nothing IS blind');
});

test('a partial outage is measured, not rounded away', async () => {
  const now = Date.now();
  const h = await healthFor([...lines(30, OK, now - 60_000), ...lines(30, BAD, now)]);
  assert.equal(h.polls, 60);
  assert.equal(h.pollsFailed, 30);
  assert.equal(h.pollFailPct, 50);
  assert.equal(h.blind, true, '50% is the threshold, and it is inclusive');
});

test('a few stray failures are NOT called blind', async () => {
  // Isolated AbortErrors happen constantly on a healthy link. Flagging those
  // would make the signal useless.
  const now = Date.now();
  const h = await healthFor([...lines(57, OK, now - 6000), ...lines(3, BAD, now)]);
  assert.equal(h.pollsFailed, 3);
  assert.equal(h.blind, false);
});

test('blind needs a real sample, not two lines', async () => {
  const h = await healthFor(lines(4, BAD, Date.now()));
  assert.equal(h.pollsFailed, 4);
  assert.equal(h.blind, false, 'four polls is not evidence of an outage');
});

test('it keys on the portal error, not on the word error anywhere in the line', async () => {
  // A normal poll mentioning a task titled something unfortunate must not be
  // counted as a failure.
  const now = Date.now();
  const odd = (t) => `[${t}] poll {"authenticated":true,"projects":{"Project Dynamo":{"tasks":1,"title":"fix error handling","newTasks":1}}}`;
  const h = await healthFor(lines(40, odd, now));
  assert.equal(h.pollsFailed, 0, 'the word "error" in a payload is not a failed poll');
  assert.equal(h.blind, false);
});
