// Rebuild data/state.json after the ledger was lost.
//
// state.json and state.json.bak were both found to be pure NUL bytes on
// 2026-09-13 — the signature of an OS-level crash committing a rename before
// the data reached disk. loadState correctly refused to treat that as "zero
// claims", but that also meant claiming stayed switched off until a human
// stepped in.
//
// The claim ledger is reconstructable: every confirmed claim was logged. This
// replays bot.log (tolerating the NUL bytes the same crash left in it) and
// writes a valid state file with the claim history restored. Per-project poll
// bookkeeping is deliberately left empty: it is derived, and repopulates on the
// next cycle.
import { readFile, writeFile, rename } from 'node:fs/promises';
import { STATE_PATH, LOG_PATH } from './lib/paths.mjs';
import { pathToFileURL } from 'node:url';

const LINE = /^\[([^\]]+)\]\s+(.*)$/;

const run = async () => {
  const logs = [];
  for (const p of [LOG_PATH + '.1', LOG_PATH]) {
    try {
      // latin1 never throws on invalid bytes; we only need the ASCII parts.
      logs.push(await readFile(p, 'latin1'));
    } catch {
      /* that rotation may not exist */
    }
  }

  const claimLog = [];
  for (const chunk of logs) {
    for (const rawLine of chunk.split('\n')) {
      const line = rawLine.replace(/\0/g, '');
      const m = LINE.exec(line);
      if (!m) continue;
      const [, ts, rest] = m;
      const t = Date.parse(ts);
      if (Number.isNaN(t)) continue;

      // New format: "autoclaim: claimed 2 [abc12345 def67890] on ..."
      // Old format: "autoclaim: claimed <uuid> on ..."
      const many = /^autoclaim: claimed (\d+) \[/.exec(rest);
      if (many) {
        for (let i = 0; i < Number(many[1]); i++) claimLog.push(new Date(t).toISOString());
        continue;
      }
      if (/^autoclaim: claimed [0-9a-f-]{8}/i.test(rest)) claimLog.push(new Date(t).toISOString());
    }
  }

  claimLog.sort();
  const state = {
    projects: {},
    claims: {},
    claimLog: claimLog.slice(-300),
    lastClaimAttemptAt: 0,
    lastSessionAlertAt: 0,
    lastHeartbeatAt: 0,
  };

  const tmp = STATE_PATH + '.tmp';
  await writeFile(tmp, JSON.stringify(state, null, 2));
  await rename(tmp, STATE_PATH);
  await writeFile(STATE_PATH + '.bak', JSON.stringify(state, null, 2));

  const byDay = {};
  for (const iso of claimLog) (byDay[iso.slice(0, 10)] ||= []).push(iso);
  console.log(`recovered ${claimLog.length} claims into ${STATE_PATH}`);
  for (const [d, list] of Object.entries(byDay).sort()) console.log(`  ${d}  ${list.length}`);
};

// Only run when invoked as a script. Importing this module must not start the
// process's real work: importing watch.mjs once launched a second bot, and
// importing skip-task.mjs killed the test runner via its usage/exit path.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  run().catch((e) => {
    console.error('recovery failed', e);
    process.exit(1);
  });
}
