// Standalone status dashboard — run it separately from the bot if you want,
// though `npm run watch` already starts one on the same port.
import { loadConfig } from './lib/config.mjs';
import { startDashboard } from './lib/dashboard.mjs';
import { log } from './lib/log.mjs';
import { pathToFileURL } from 'node:url';

const run = async () => {
  let config = null;
  try {
    config = await loadConfig();
  } catch (e) {
    // Dashboard should still work (read-only) even if config is incomplete.
    await log(`dashboard: config not fully loaded (${String(e).slice(0, 120)}) — running read-only`);
  }
  const port = config?.dashboardPort ?? 7878;
  const server = startDashboard(config ?? { dashboardPort: port });
  if (!server) {
    await log('dashboard: disabled (dashboardPort is 0)');
    process.exit(0);
  }
  process.on('SIGINT', () => process.exit(0));
  process.on('SIGTERM', () => process.exit(0));
};

// Only run when invoked as a script. Importing this module must not start the
// process's real work: importing watch.mjs once launched a second bot, and
// importing skip-task.mjs killed the test runner via its usage/exit path.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  run().catch(async (e) => {
    await log('dashboard failed', String(e?.stack || e));
    process.exit(1);
  });
}
