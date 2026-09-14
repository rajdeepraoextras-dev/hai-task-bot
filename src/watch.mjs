import { loadConfig } from './lib/config.mjs';
import { launchContext } from './lib/browser.mjs';
import { acquireClaimLock, refreshClaimLock } from './lib/lock.mjs';
import { runCheck, maybeHeartbeat, strikeClaim } from './lib/check.mjs';
import { sendTelegram, escapeHtml } from './lib/telegram.mjs';
import { startDashboard } from './lib/dashboard.mjs';
import { startTunnel } from './lib/tunnel.mjs';
import { log } from './lib/log.mjs';
import { pathToFileURL } from 'node:url';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Gap between polls while tasks are actually on the board.
const HOT_GAP_MS = 1200;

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
  let hot = false; // tasks are on the board and claimable -> poll aggressively

  while (!stopping) {
    const started = Date.now();
    extraWaitMs = 0;
    try {
      if (lock.ok) await refreshClaimLock();
      // Blind claim: ask the server directly for a task, independent of the
      // claimable listing.
      //
      // The listing is served from a cache several seconds behind reality - it
      // hands back tasks other fellows already hold, which is why every
      // targeted attempt on 2026-09-14 lost. task.claimNextTask answers from
      // live state instead, and at 19:00 it took a task while the board still
      // read zero.
      //
      // Fired every cycle with no scheduling of its own: the endpoint's own
      // ~60s cooldown, tracked in claim.mjs, sets the real rate, so this costs
      // about one request a minute.
      if (config.autoClaim.blindClaim && lock.ok) {
        const verdict = await strikeClaim(page, config, lock.ok);
        if (verdict === 'claimed') await log('blind claim: took a task via claimNextTask');
      }

      const summary = await runCheck(page, config, lock.ok);
      hot = !!summary.hot;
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
      hot = false; // a broken cycle proves nothing about the board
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
    // Cadence. Tasks get taken within seconds of appearing, so while the board
    // is hot we come straight back rather than sleeping a full interval; the
    // request budget in hai.mjs is what actually keeps us under the portal's
    // rate limit. Idle cycles keep the configured interval.
    const elapsed = Date.now() - started;
    const target = hot ? HOT_GAP_MS : config.pollIntervalSeconds * 1000;
    // 1s polling, as configured. The old 5s floor silently overrode the config
    // no matter what it said; the request budget in hai.mjs is the real guard
    // against the portal's rate limit, and a 1s gap costs ~30 of the 52/min it
    // allows. A task that appears just after a poll is already being fought
    // over by the time we look again, so the gap IS the detection latency.
    const floor = hot ? 250 : 400;
    await sleep(Math.max(floor, target - elapsed) + extraWaitMs);
  }
};

// Only run when invoked as a script. Importing this module must not start the
// process's real work: importing watch.mjs has twice launched a second bot
// alongside the running one.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  run().catch(async (e) => {
    await log('watch failed', String(e?.stack || e));
    process.exit(1);
  });
}
