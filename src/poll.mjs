import { loadConfig } from './lib/config.mjs';
import { launchContext } from './lib/browser.mjs';
import { acquireClaimLock } from './lib/lock.mjs';
import { runCheck } from './lib/check.mjs';
import { log } from './lib/log.mjs';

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

run().catch(async (e) => {
  await log('poll failed', String(e?.stack || e));
  process.exit(1);
});
