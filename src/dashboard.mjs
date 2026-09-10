// Standalone status dashboard — run it separately from the bot if you want,
// though `npm run watch` already starts one on the same port.
import { loadConfig } from './lib/config.mjs';
import { startDashboard } from './lib/dashboard.mjs';
import { log } from './lib/log.mjs';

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

run().catch(async (e) => {
  await log('dashboard failed', String(e?.stack || e));
  process.exit(1);
});
