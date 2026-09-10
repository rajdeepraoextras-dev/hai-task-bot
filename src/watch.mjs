import { loadConfig } from './lib/config.mjs';
import { launchContext } from './lib/browser.mjs';
import { acquireClaimLock, refreshClaimLock } from './lib/lock.mjs';
import { runCheck, maybeHeartbeat } from './lib/check.mjs';
import { sendTelegram, escapeHtml } from './lib/telegram.mjs';
import { startDashboard } from './lib/dashboard.mjs';
import { startTunnel } from './lib/tunnel.mjs';
import { log } from './lib/log.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const run = async () => {
  const config = await loadConfig();
  const context = await launchContext({ headless: config.headless, channel: config.browserChannel });
  // One page, reused for every poll cycle — avoids a full page reload (and its
  // ~15s+ network-idle wait) on every single check. Only re-navigated when the
  // auth check actually fails (see runCheck).
  let page = await context.newPage();

  startDashboard(config); // localhost status page; non-blocking, never throws
  const tunnel = startTunnel(config); // optional public https URL for the dashboard

  const lock = await acquireClaimLock();
  const wantsLiveClaim = config.autoClaim.enabled && !config.autoClaim.dryRun;
  if (!lock.ok && wantsLiveClaim) {
    await log('another bot instance holds the claim lock — this process is notify-only');
  }

  let stopping = false;
  const stop = async (sig) => {
    if (stopping) return;
    stopping = true;
    await log(`received ${sig}, shutting down`);
    tunnel?.stop();
    await lock.release();
    await context.close().catch(() => {});
    process.exit(0);
  };
  process.on('SIGINT', () => stop('SIGINT'));
  process.on('SIGTERM', () => stop('SIGTERM'));

  await log(
    `watch started — every ${config.pollIntervalSeconds}s — projects: ${config.projects
      .map((p) => p.name)
      .join(', ')} — autoClaim ${
      config.autoClaim.enabled
        ? config.autoClaim.dryRun
          ? 'DRY-RUN'
          : lock.ok
            ? 'LIVE'
            : 'notify-only (no lock)'
        : 'off'
    }`,
  );
  if (config.notifyOnStart) {
    await sendTelegram(
      config,
      `🤖 HAI task bot started. Watching ${escapeHtml(config.projects.map((p) => p.name).join(', '))} every ${config.pollIntervalSeconds}s. Auto-claim: ${
        config.autoClaim.enabled ? (config.autoClaim.dryRun ? 'dry-run' : lock.ok ? 'LIVE' : 'notify-only') : 'off'
      }.`,
    ).catch((e) => log('start notice failed', String(e)));
  }

  let consecutiveFailures = 0;
  let stuckAlerted = false;
  let extraWaitMs = 0; // one-off backoff (rate limit, or at the concurrent cap)

  while (!stopping) {
    const started = Date.now();
    extraWaitMs = 0;
    try {
      if (lock.ok) await refreshClaimLock();
      const summary = await runCheck(page, config, lock.ok);
      await log('poll', summary);
      await maybeHeartbeat(config);
      if (consecutiveFailures > 0) await log(`recovered after ${consecutiveFailures} failed cycle(s)`);
      consecutiveFailures = 0;
      stuckAlerted = false;

      // The portal rate-limits at ~60 req/min — honour a 429's Retry-After.
      if (summary.rateLimitedForSec) {
        extraWaitMs = summary.rateLimitedForSec * 1000;
        await log(`rate limited — pausing ${summary.rateLimitedForSec}s`);
      } else if (
        // Nothing to do but poll: sitting at the concurrent-claim ceiling, or
        // notify-only with tasks around. Slow right down to spare the API.
        Object.values(summary.projects || {}).some(
          (p) => typeof p === 'object' && /^blocked: holding \d+\/\d+/.test(p.autoClaim || ''),
        )
      ) {
        extraWaitMs = Math.max(0, 45000 - config.pollIntervalSeconds * 1000);
      }
    } catch (e) {
      // A shutdown signal tearing the context down mid-poll rejects the same
      // way a crash does — don't misreport it.
      if (stopping) break;
      consecutiveFailures += 1;
      await log(`poll error (#${consecutiveFailures})`, String(e?.stack || e));
      if (String(e).includes('Target closed') || String(e).includes('has been closed')) {
        try {
          page = await context.newPage();
          await log('page crashed, opened a replacement page');
        } catch (e2) {
          await log('could not open a replacement page, restarting process', String(e2));
          await sendTelegram(config, '⚠️ HAI task bot: browser crashed, restarting.').catch(() => {});
          await lock.release();
          await context.close().catch(() => {});
          process.exit(1);
        }
      }
      if (consecutiveFailures >= 5 && !stuckAlerted) {
        stuckAlerted = true;
        await sendTelegram(
          config,
          `⚠️ HAI task bot: ${consecutiveFailures} poll cycles failed in a row — it may be stuck. Last error: ${escapeHtml(String(e).slice(0, 160))}`,
        ).catch(() => {});
      }
    }
    const elapsed = Date.now() - started;
    await sleep(Math.max(5000, config.pollIntervalSeconds * 1000 - elapsed) + extraWaitMs);
  }
};

run().catch(async (e) => {
  await log('watch failed', String(e?.stack || e));
  process.exit(1);
});
