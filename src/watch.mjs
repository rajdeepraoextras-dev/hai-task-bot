import { loadConfig } from './lib/config.mjs';
import { launchContext } from './lib/browser.mjs';
import { acquireClaimLock, refreshClaimLock } from './lib/lock.mjs';
import { runCheck, maybeHeartbeat, strikeClaim } from './lib/check.mjs';
import { sendTelegram, escapeHtml } from './lib/telegram.mjs';
import { startDashboard } from './lib/dashboard.mjs';
import { startTunnel } from './lib/tunnel.mjs';
import { log } from './lib/log.mjs';
import { pollGapMs, describeSchedule, msToNearestDrop } from './lib/schedule.mjs';
import { pathToFileURL } from 'node:url';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Gap between polls while tasks are actually on the board.
const HOT_GAP_MS = 1200;
// Gap between predicted drops once the grid is locked.
//
// This was 10s, to bank requests for the burst. That was a bad trade: roughly a
// third of arrivals are off-grid, and relaxing to 10s meant finding those up to
// ten seconds late - the exact latency that lost races before any of this work
// started. On 2026-09-13, when the bot took ten tasks, it polled a flat 2s and
// never idled.
//
// The budget allows both. A drop minute costs about 24 requests for the burst
// and about 20 for the rest of the minute at this gap, comfortably inside the
// 52/min ceiling, so the burst is an addition to yesterday's cadence rather
// than something paid for by giving it up.
const LOCKED_IDLE_GAP_MS = 2_000;
// Minimum sleep while armed. Low enough that the poll's own round trip counts
// toward the target gap instead of being added to it, but never zero — a busy
// loop would burn the request budget in seconds.
const ARMED_FLOOR_MS = 90;
// Speculative claims allowed per drop window.
//
// task.claimNextTask enforces a cooldown of roughly a minute and says so
// outright ("Please wait 52 seconds before checking for tasks again"), so a
// window gets one useful call, not twelve. Firing more produced 106 refusals in
// a day and kept the endpoint locked out. Two is allowed only so a call thrown
// away by a transient fault does not waste the whole window; the cooldown
// recorded in state is what actually gates it.
const MAX_STRIKES_PER_WINDOW = 2;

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
  let schedule = { locked: false }; // inferred drop grid, refreshed every cycle
  let armed = false; // a drop is predicted imminently -> keep caches warm
  let strikes = 0; // speculative claims fired in the current window
  let strikeWindowId = null; // which predicted drop those strikes belong to
  let strikesOff = false; // this window refused (rework trap, cap, pause)
  let lastScheduleNote = '';

  // The cadence plan for right now. Used both to decide whether we are in the
  // strike window and to size the sleep at the end of the cycle, so the two
  // can never disagree about which tier we are in.
  const planNow = () =>
    pollGapMs(schedule, Date.now(), {
      idleGapMs: config.pollIntervalSeconds * 1000,
      lockedIdleGapMs: LOCKED_IDLE_GAP_MS,
    });
  const currentTier = () => planNow().tier;

  while (!stopping) {
    const started = Date.now();
    extraWaitMs = 0;
    try {
      if (lock.ok) await refreshClaimLock();

      // Reset the strike budget when a new predicted drop comes into view.
      //
      // Keyed on the NEAREST drop, not the next one. The strike window spans
      // the drop instant, and nextDropAt rolls forward the moment it passes —
      // which silently re-armed the budget mid-window and let a window that had
      // already refused start firing again (seen live at 08:10: strike 1, then
      // strike 1 again, then strike 2).
      const toNearest = msToNearestDrop(schedule, Date.now());
      const windowId = toNearest === null ? null : Math.round((Date.now() + toNearest) / 1000);
      if (windowId !== strikeWindowId) {
        strikeWindowId = windowId;
        strikes = 0;
        strikesOff = false;
      }

      // Inside the strike window, claim blind instead of reading the board.
      // The claimable listing lags reality by seconds, so reading first loses
      // the race however fast the read is; claimNextTask answers from live
      // state. Same one request per cycle, spent on a better endpoint.
      // Fire only from the predicted instant onward, never during the lead-in.
      //
      // claimNextTask grants one call a minute, and an empty-board call spends
      // it just as surely as a winning one. At 18:40 the first strike went out
      // two seconds BEFORE the batch was due, came back "no task available",
      // and locked the endpoint for the next 58 seconds - so the shot was gone
      // before there was anything to claim. Being a moment late still gets a
      // live call; being early guarantees a wasted one.
      const plan0 = planNow();
      const atOrAfterDrop = (plan0.msToDrop ?? 0) <= 0;
      const striking =
        config.autoClaim.blindClaim &&
        lock.ok &&
        !strikesOff &&
        strikes < MAX_STRIKES_PER_WINDOW &&
        plan0.tier === 'strike' &&
        (atOrAfterDrop || hot);

      let summary = null;
      if (striking) {
        strikes += 1;
        const verdict = await strikeClaim(page, config, lock.ok);
        if (verdict !== 'miss') {
          await log(`strike ${strikes}/${MAX_STRIKES_PER_WINDOW}: ${verdict}`);
          // Either we took a task or we hit a standing refusal; both mean the
          // remaining strikes this window would achieve nothing.
          strikesOff = true;
        }
        // A win still needs a normal cycle to reconcile the held list and
        // notify; a miss skips the poll entirely, which is what keeps this to
        // one request per cycle rather than two.
        if (verdict === 'claimed') summary = await runCheck(page, config, lock.ok, { armed });
      } else {
        summary = await runCheck(page, config, lock.ok, { armed });
      }

      if (summary) {
        hot = !!summary.hot;
        if (summary.schedule) {
          schedule = summary.schedule;
          // Log only on change: this is once-a-lock information, not per-poll.
          const note = describeSchedule(schedule).replace(/, next in .*/, '');
          if (note !== lastScheduleNote) {
            lastScheduleNote = note;
            await log(`drop schedule: ${note}`);
          }
        }
        await log('poll', summary);
        await maybeHeartbeat(config);
      }
      if (consecutiveFailures > 0) await log(`recovered after ${consecutiveFailures} failed cycle(s)`);
      consecutiveFailures = 0;
      stuckAlerted = false;

      // The portal rate-limits at ~60 req/min — honour a 429's Retry-After.
      if (summary?.rateLimitedForSec) {
        extraWaitMs = summary.rateLimitedForSec * 1000;
        await log(`rate limited — pausing ${summary.rateLimitedForSec}s`);
      } else if (
        // Nothing to do but poll: sitting at the concurrent-claim ceiling, or
        // notify-only with tasks around. Slow right down to spare the API.
        Object.values(summary?.projects || {}).some(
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
    // Cadence, in priority order:
    //   hot      - tasks are on the board right now, nothing beats looking again
    //   armed    - a drop is predicted imminently, so spend the budget here
    //   idle     - uniform fallback, and the only mode before the grid is known
    //
    // Uniform polling cannot beat ~1.2s resolution without exceeding the
    // portal's rate limit, because it spends the budget evenly across ten
    // minutes in which nine and a half are empty. Aiming the same budget at the
    // predicted instant buys sub-second resolution where races are decided.
    const plan = planNow();
    armed = !!plan.armed;
    const target = hot ? HOT_GAP_MS : plan.gapMs;
    // `target` is the gap between poll *starts*, so the time the poll itself
    // took is meant to count toward it. The idle floor must not be applied
    // while armed: a ~380ms round trip plus a 320ms floor yields a 700ms
    // cycle, more than double the configured strike cadence. Armed floors are
    // small enough to let the request time be absorbed rather than added.
    const floor = hot ? 250 : plan.armed ? ARMED_FLOOR_MS : Math.min(plan.gapMs, 800);
    await sleep(Math.max(floor, target - elapsed) + extraWaitMs);
  }
};

// Only run when invoked as a script. Importing this module must not start the
// process's real work: importing watch.mjs once launched a second bot, and
// importing skip-task.mjs killed the test runner via its usage/exit path.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  run().catch(async (e) => {
    await log('watch failed', String(e?.stack || e));
    process.exit(1);
  });
}
