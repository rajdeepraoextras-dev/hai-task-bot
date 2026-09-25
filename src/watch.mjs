import { loadConfig } from './lib/config.mjs';
import { launchContext } from './lib/browser.mjs';
import { acquireClaimLock, refreshClaimLock } from './lib/lock.mjs';
import { runCheck, maybeHeartbeat, strikeClaim } from './lib/check.mjs';
import { loadCensus, flushCensus } from './lib/census.mjs';
import { noteCycle, noteStrike } from './lib/runtime.mjs';
import { startSupabase } from './lib/supabase.mjs';
import { startSync } from './lib/sync.mjs';
import { sendTelegram, escapeHtml } from './lib/telegram.mjs';
import { startDashboard } from './lib/dashboard.mjs';
import { startTunnel } from './lib/tunnel.mjs';
import { log } from './lib/log.mjs';
import { planGap } from './lib/strike.mjs';
import { discoverProjects, noteProjects, loadProjects, saveProjects, WATCH_EVERY_MS } from './lib/projects-watch.mjs';
import { loudClaimAlert } from './lib/claim.mjs';
import { describeSchedule, nextDropAt, msToNearestDrop } from './lib/schedule.mjs';
import { pathToFileURL } from 'node:url';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const run = async () => {
  const config = await loadConfig();
  const context = await launchContext({ headless: config.headless, channel: config.browserChannel });
  // One page, reused for every poll cycle — avoids a full page reload (and its
  // ~15s+ network-idle wait) on every single check. Only re-navigated when the
  // auth check actually fails (see runCheck).
  let page = await context.newPage();

  startDashboard(config); // localhost status page; non-blocking, never throws

  // Watch for projects this fellow gets put on.
  //
  // Every claim endpoint is scoped to a project id from config, so without
  // this the bot cannot tell the difference between "no tasks today" and "you
  // are not on anything any more" - which is exactly the state it was in when
  // Dynamo paused. Runs on its own page and its own timer, so it never touches
  // the poll loop, and an invite is not a race: a sweep every 15 minutes is
  // soon enough.
  const sweepProjects = async () => {
    const res = await discoverProjects(context);
    if (!res.ok) {
      await log(`projects: sweep failed (${res.error}) — will retry`);
      return;
    }
    // Its own file, NOT state.json. The poll loop holds state in memory for a
    // whole cycle and writes its own copy, so a load-modify-save from this
    // timer is clobbered moments later - which is exactly what happened on the
    // first run, and would have re-alerted for the same projects every sweep.
    const store = await loadProjects();
    const fresh = noteProjects(store, res, Date.now());
    await saveProjects(store);
    if (fresh.length) {
      const names = fresh.map((p) => `${p.name} (${p.id.slice(0, 8)})`).join(', ');
      await log(`projects: NEW project(s) on this account — ${names} [found via ${res.via}]`);
      loudClaimAlert(
        config,
        fresh.length === 1 ? 'New project assigned' : `${fresh.length} new projects`,
        `${names}. Add the id to config.projects to start claiming on it.`,
        'https://ai.joinhandshake.com/fellow/projects',
      );
      sendTelegram(
        config,
        `✨ <b>New project</b>: ${escapeHtml(names)}
Add it to config.projects to start claiming.`,
      ).catch((e) => log('new-project notify failed', String(e)));
    } else {
      await log(`projects: sweep found ${res.projects.length} project(s) via ${res.via}` +
        (res.endpoints.length ? ` — trpc seen: ${res.endpoints.slice(0, 4).join(', ')}` : ''));
    }
  };
  sweepProjects().catch(() => {});
  const projectsTimer = setInterval(() => { sweepProjects().catch(() => {}); }, WATCH_EVERY_MS);
  if (projectsTimer.unref) projectsTimer.unref();
  const tunnel = startTunnel(config); // optional public https URL for the dashboard

  const lock = await acquireClaimLock();
  const wantsLiveClaim = config.autoClaim.enabled && !config.autoClaim.dryRun;
  if (!lock.ok && wantsLiveClaim) {
    await log('another bot instance holds the claim lock — this process is notify-only');
  }

  let pausedFloorMs = 0; // raised while the portal reports the project paused
  let stopping = false;
  const stop = async (sig) => {
    if (stopping) return;
    stopping = true;
    await log(`received ${sig}, shutting down`);
    tunnel?.stop();
    sync?.stop();
    await supa?.stop();
    await lock.release();
    await context.close().catch(() => {});
    process.exit(0);
  };
  process.on('SIGINT', () => stop('SIGINT'));
  process.on('SIGTERM', () => stop('SIGTERM'));

  // Bring the task census in before the first poll, so a restart does not
  // start counting every task as newly seen.
  await loadCensus();

  // Telemetry, entirely off the claim path: its own timers, its own failures.
  const supa = startSupabase(config);
  const sync = startSync(config);

  await log(
    `watch started — every ${config.pollIntervalSeconds}s${
      config.autoClaim.strikePolling !== false ? ', 0.4s around predicted drops' : ''
    } — projects: ${config.projects.map((p) => p.name).join(', ')} — autoClaim ${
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
  let extraWaitMs = 0; // one-off backoff (rate limit, or at a local concurrent cap)
  let hot = false; // tasks are on the board and claimable -> poll aggressively
  let schedule = null; // the inferred drop grid, refreshed from every cycle's state
  let scheduleLocked = null; // last logged lock state, so the transition is logged once
  let armedFor = 0; // the drop instant the current strike window is aimed at
  let strikes = 0; // blind claims fired at the current predicted drop
  let strikeWindowId = null; // which drop those belong to
  let strikesOff = false; // this window answered in a way more strikes cannot improve
  // A hot burst keeps its OWN budget. Sharing the on-grid one meant an off-grid
  // strike was charged to the nearest predicted drop and spent that drop's shot
  // minutes before it landed - four times over 2026-09-19/20, each leaving the
  // upcoming window armed but unable to fire.
  let hotStrikes = 0;
  let hotStrikesOff = false;
  let wasHot = false; // to spot the cold -> hot edge that starts a new burst
  let inAlert = false; // so entering and leaving a high-alert window is visible

  while (!stopping) {
    const started = Date.now();
    extraWaitMs = 0;
    try {
      if (lock.ok) await refreshClaimLock();

      // Reset the strike budget when a new predicted drop comes into view.
      // Keyed on the NEAREST drop so it stays stable across the instant.
      const toNearest = msToNearestDrop(schedule, Date.now());
      const windowId = toNearest === null ? null : Math.round((Date.now() + toNearest) / 1000);
      if (windowId !== strikeWindowId) {
        strikeWindowId = windowId;
        strikes = 0;
        strikesOff = false;
      }
      // A new burst begins the moment the board goes from empty to occupied.
      if (hot && !wasHot) {
        hotStrikes = 0;
        hotStrikesOff = false;
      }
      wasHot = hot;

      // Inside the strike window, claim blind instead of reading the board.
      // The listing runs behind live state, so reading first loses however
      // fast the read is. Same one request per cycle, spent on a better
      // endpoint. Only from the predicted instant onward: firing early spends
      // the one-per-minute shot on an empty board.
      const plan0 = planGap({
        hot,
        schedule,
        idleGapMs: config.pollIntervalSeconds * 1000,
        strikePolling: config.autoClaim.strikePolling !== false,
        alertWindows: config.alertWindows,
      });
      // Entering or leaving a high-alert window is worth one line each: it is
      // the only sign in the log that the cadence changed for a reason.
      if (!!plan0.alert !== inAlert) {
        inAlert = !!plan0.alert;
        await log(
          inAlert
            ? `alert window: polling every ${(plan0.alert.gapMs / 1000).toFixed(1)}s` +
              (plan0.alert.why ? ` — ${plan0.alert.why}` : '')
            : 'alert window: over, back to the normal cadence',
        );
      }

      // Leave the loop's decision where the dashboard can see it. One object
      // assignment; the alternative is the operator reading the log to find
      // out whether the strike path is even armed.
      noteCycle({
        tier: plan0.tier,
        gapMs: plan0.gapMs,
        msToDrop: plan0.msToDrop ?? null,
        alert: plan0.alert || null,
        hot,
        strikes: { spent: strikes, max: config.autoClaim.maxStrikesPerWindow, off: strikesOff },
        hotStrikes: { spent: hotStrikes, max: config.autoClaim.maxStrikesPerWindow, off: hotStrikesOff },
      });

      const atOrAfterDrop = (plan0.msToDrop ?? 0) <= 0;
      // On-grid: inside the predicted window, from the instant onward. Firing
      // during the lead-in spends the one-per-minute shot on an empty board.
      const atPredictedDrop = plan0.tier === 'strike' && atOrAfterDrop;
      // Off-grid: tasks are demonstrably on the board right now. About 13% of
      // batches arrive nowhere near the predicted instant, and the 2026-09-18
      // 17:52 batch - 44 tasks, 30 targeted posts, none won - was one of them.
      // There is no question of wasting the shot here: the board is not empty.
      const maxStrikes = config.autoClaim.maxStrikesPerWindow;
      // Two budgets, never crossed: the predicted drop's own shot, and the
      // current hot burst's. An early off-grid strike must not be able to
      // disarm the window it is racing toward.
      const onGridShot = atPredictedDrop && !strikesOff && strikes < maxStrikes;
      const hotShot = hot && !atPredictedDrop && !hotStrikesOff && hotStrikes < maxStrikes;
      const striking = config.autoClaim.blindClaim && lock.ok && (onGridShot || hotShot);

      let summary = null;
      if (striking) {
        if (onGridShot) strikes += 1;
        else hotStrikes += 1;
        const verdict = await strikeClaim(page, config, lock.ok);
        noteStrike(verdict);
        if (verdict !== 'miss') {
          const spent = onGridShot ? strikes : hotStrikes;
          await log(`strike ${spent}/${maxStrikes}${onGridShot ? '' : ' (off-grid)'}: ${verdict}`);
          // A win, a refusal or a cooldown all mean the remaining strikes on
          // THIS budget would achieve nothing. The other budget is untouched.
          //
          // 'empty' now stands the budget down too. It did not, on the theory
          // that a board might fill a moment later - but measured over 17 real
          // pairs, the second strike fired ~850ms after an 'empty' first and was
          // throttled 16 times (94%), each throttle shutting the fastest claim
          // route for a further 60s. An empty board does not become a full one
          // in 850ms, so the second shot was buying nothing and costing the
          // path. A genuinely new batch re-arms the budget via the window/hot
          // edge, which is the right trigger for trying again.
          if (onGridShot) strikesOff = true;
          else hotStrikesOff = true;
        }
        // A win still needs a normal cycle to reconcile the held list and
        // notify. Verdicts decided locally - 'miss' and the rework guard's
        // refusal - never touched the portal, so they fall through to a normal
        // check rather than costing a cycle. Everything else already spent this
        // cycle's request and must not spend a second.
        const spentRequest = verdict !== 'miss' && verdict !== 'rework-would-trap';
        summary = !spentRequest || verdict === 'claimed' ? await runCheck(page, config, lock.ok) : null;
      } else {
        summary = await runCheck(page, config, lock.ok);
      }
      if (!summary) {
        // The strike spent this cycle's request. Sleep on the same plan.
        const elapsedS = Date.now() - started;
        await sleep(Math.max(plan0.floorMs, plan0.gapMs - elapsedS));
        continue;
      }
      hot = !!summary.hot;
      // A paused project sets a floor on the gap. There is nothing to race for
      // while every claim returns 403 PROJECT_PAUSED, so polling at 2s would
      // spend the whole budget watching a board we cannot touch.
      pausedFloorMs = Number(summary.minGapMs) || 0;
      if (summary.schedule) schedule = summary.schedule;
      // The schedule object is bulky and constant between drops; keep it out of
      // the per-cycle poll line.
      const { schedule: _omit, ...loggable } = summary;
      await log('poll', loggable);
      // Debounced inside; a no-op on most cycles.
      await flushCensus(Date.now()).catch(() => {});
      await maybeHeartbeat(config);
      if (consecutiveFailures > 0) await log(`recovered after ${consecutiveFailures} failed cycle(s)`);
      consecutiveFailures = 0;
      stuckAlerted = false;

      if (schedule && scheduleLocked !== !!schedule.locked) {
        scheduleLocked = !!schedule.locked;
        await log(`schedule: ${describeSchedule(schedule)}`);
      }

      // The portal rate-limits at ~60 req/min — honour a 429's Retry-After.
      if (summary.rateLimitedForSec) {
        extraWaitMs = summary.rateLimitedForSec * 1000;
        await log(`rate limited — pausing ${summary.rateLimitedForSec}s`);
      } else if (
        // Nothing to do but poll: sitting at a local concurrent-claim ceiling,
        // or notify-only with tasks around. Slow right down to spare the API.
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
    // is hot we come straight back rather than sleeping a full interval. When
    // the drop grid is locked, the seconds around the predicted instant are
    // polled at 0.4s (see strike.mjs). The request budget in hai.mjs is what
    // actually keeps us under the portal's rate limit.
    const now = Date.now();
    const plan = planGap({
      hot,
      schedule,
      idleGapMs: Math.max(config.pollIntervalSeconds * 1000, pausedFloorMs),
      strikePolling: config.autoClaim.strikePolling !== false,
      now,
    });
    if (plan.tier === 'strike') {
      // The drop this window is aimed at: the next one, or the one that just
      // passed if we are in the tail. Logged once per window.
      const drop = plan.msToDrop != null ? now + plan.msToDrop : nextDropAt(schedule, now);
      if (drop && drop !== armedFor) {
        armedFor = drop;
        await log(
          `strike: armed — polling every ${plan.gapMs}ms around the predicted drop at ${new Date(drop)
            .toISOString()
            .slice(11, 23)}Z`,
        );
      }
    }
    const elapsed = Date.now() - started;
    await sleep(Math.max(plan.floorMs, plan.gapMs - elapsed) + extraWaitMs);
  }
};

// Only run when invoked as a script. Importing this module must not start
// the bot: without this guard, the module import test launched a second
// bot alongside the running one and hung the suite for two minutes.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  run().catch(async (e) => {
    await log('watch failed', String(e?.stack || e));
    process.exit(1);
  });
}
