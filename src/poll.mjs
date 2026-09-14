import { loadConfig } from './lib/config.mjs';
import { launchContext } from './lib/browser.mjs';
import { acquireClaimLock } from './lib/lock.mjs';
import { runCheck } from './lib/check.mjs';
import { log } from './lib/log.mjs';
import { pathToFileURL } from 'node:url';

const run = async () => {
  const config = await loadConfig();
  const context = await launchContext({ headless: config.headless, channel: config.browserChannel });

  // Only auto-claim if no other instance (e.g. a running `npm run watch`) holds
  // the lock. A one-shot poll next to a live watcher stays notify-only.
  const lock = await acquireClaimLock();
  if (!lock.ok && config.autoClaim.enabled && !config.autoClaim.dryRun) {
    await log('claim lock held by another process — this poll is notify-only');
  }

  try {
    const page = await context.newPage();
    const summary = await runCheck(page, config, lock.ok);
    await log('poll', summary);
  } finally {
    await lock.release();
    await context.close();
  }
};

// Only run when invoked as a script. Importing this module must not start the
// process's real work: importing watch.mjs once launched a second bot, and
// importing skip-task.mjs killed the test runner via its usage/exit path.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  run().catch(async (e) => {
    await log('poll failed', String(e?.stack || e));
    process.exit(1);
  });
}
