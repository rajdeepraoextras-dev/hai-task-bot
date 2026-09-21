import { readFile } from 'node:fs/promises';
import { CONFIG_PATH } from './paths.mjs';

export async function loadConfig() {
  let raw;
  try {
    raw = await readFile(CONFIG_PATH, 'utf8');
  } catch {
    throw new Error(`config.json not found at ${CONFIG_PATH}. Copy config.example.json to config.json and fill it in.`);
  }

  let cfg;
  try {
    cfg = JSON.parse(raw);
  } catch (e) {
    throw new Error(`config.json is not valid JSON: ${e.message}`);
  }

  const problems = [];
  if (!cfg.telegramBotToken || cfg.telegramBotToken.startsWith('PASTE')) {
    problems.push('telegramBotToken is not set');
  }
  if (!cfg.telegramChatId || String(cfg.telegramChatId).startsWith('PASTE')) {
    problems.push('telegramChatId is not set');
  }
  if (!Array.isArray(cfg.projects) || cfg.projects.length === 0) {
    problems.push('projects must be a non-empty array');
  }
  const projects = Array.isArray(cfg.projects)
    ? cfg.projects.map((p) => ({ id: String(p.id), name: String(p.name || p.id) }))
    : [];

  const autoClaim = normalizeAutoClaim(cfg.autoClaim, projects, problems);

  if (problems.length) {
    throw new Error(`config.json problems:\n  - ${problems.join('\n  - ')}`);
  }

  const rawPoll = Number(cfg.pollIntervalSeconds);
  const pollIntervalSeconds = Number.isFinite(rawPoll) ? Math.min(3600, Math.max(1, rawPoll)) : 90;
  if (Number.isFinite(rawPoll) && rawPoll !== pollIntervalSeconds) {
    console.warn(`[config] pollIntervalSeconds ${rawPoll} clamped to ${pollIntervalSeconds} (allowed 1-3600; the request budget in hai.mjs keeps us under the portal's rate limit)`);
  }

  return {
    telegramBotToken: String(cfg.telegramBotToken),
    telegramChatId: String(cfg.telegramChatId),
    // Optional second chat that ONLY ever receives claim alerts. iOS custom
    // notification sounds are per-chat, so this is what lets a loud tone mean
    // "you have a task" rather than firing on every availability ping. Free,
    // unlike Pushover - but it cannot beat the physical mute switch, which is
    // the one thing Apple reserves for the Critical Alerts entitlement.
    telegramClaimChatId: cfg.telegramClaimChatId ? String(cfg.telegramClaimChatId) : '',
    pollIntervalSeconds,
    headless: cfg.headless !== false,
    browserChannel: cfg.browserChannel ? String(cfg.browserChannel) : undefined,
    notifyOnStart: cfg.notifyOnStart !== false,
    heartbeatHours: Number(cfg.heartbeatHours) >= 0 ? Number(cfg.heartbeatHours) : 0,
    // How long you actually have on a claimed task. NOT the pipeline stage's
    // own timeLimit, which the API reports as 10h on Attempt and 5h on Attempt
    // 2 - those describe the stage, not the fellow's working deadline, and
    // counting down from them called tasks overdue with hours still to run.
    taskDeadlineHours: (() => {
      const n = Number(cfg.taskDeadlineHours);
      return Number.isFinite(n) && n > 0 ? Math.min(168, n) : 24;
    })(),
    // Local status dashboard: 0 disables it, otherwise a localhost port.
    dashboardPort:
      cfg.dashboardPort === 0
        ? 0
        : Number.isFinite(Number(cfg.dashboardPort)) && Number(cfg.dashboardPort) > 0
          ? Number(cfg.dashboardPort)
          : 7878,
    // Bind address. Stays on loopback by default; the Cloudflare tunnel connects
    // to it locally, so there is no reason to open it to the LAN unless asked.
    dashboardHost: cfg.dashboardHost ? String(cfg.dashboardHost) : '127.0.0.1',
    // Shared secret required by every dashboard request once the page is
    // reachable from outside this machine. Empty means no gate, which is only
    // safe while dashboardHost is loopback.
    dashboardToken: cfg.dashboardToken ? String(cfg.dashboardToken) : '',
    // Cloudflare quick tunnel. Off unless explicitly enabled, and tunnel.mjs
    // refuses to run without a dashboardToken.
    tunnel: {
      enabled: cfg.tunnel?.enabled === true,
      cloudflaredPath: cfg.tunnel?.cloudflaredPath ? String(cfg.tunnel.cloudflaredPath) : '',
    },
    // Loud alert on the phone when a task is actually claimed. Telegram cannot
    // make a noise on a muted iPhone; Pushover holds Apple's Critical Alerts
    // entitlement and can. Claims only - nothing else is worth waking for.
    pushover: cfg.pushover && cfg.pushover.token && cfg.pushover.user
      ? {
          token: String(cfg.pushover.token),
          user: String(cfg.pushover.user),
          enabled: cfg.pushover.enabled !== false,
          priority: Number.isFinite(Number(cfg.pushover.priority)) ? Number(cfg.pushover.priority) : 2,
          sound: cfg.pushover.sound ? String(cfg.pushover.sound) : 'persistent',
        }
      : null,
    // Durable copy of the telemetry. Off the claim path entirely: a reconciler
    // on its own timer reads the local files and upserts them. The bot works
    // exactly as before when this is absent or unreachable.
    supabase: cfg.supabase && cfg.supabase.url && cfg.supabase.key
      ? {
          url: String(cfg.supabase.url),
          key: String(cfg.supabase.key),
          enabled: cfg.supabase.enabled !== false,
        }
      : null,
    // Wall-clock UTC windows where a large release has been observed to recur.
    // The 10-minute grid is the strike tiers' job; this covers the daily rhythm,
    // where the uncertainty is tens of minutes. Rate is clamped in strike.mjs so
    // a window can never poll hard enough to trip the portal's read throttle.
    alertWindows: Array.isArray(cfg.alertWindows)
      ? cfg.alertWindows
          .filter((w) => w && /^\d{1,2}:\d{2}$/.test(String(w.utc || '')))
          .map((w) => ({
            utc: String(w.utc),
            beforeMin: Number.isFinite(w.beforeMin) ? Number(w.beforeMin) : 15,
            afterMin: Number.isFinite(w.afterMin) ? Number(w.afterMin) : 15,
            pollSeconds: Number.isFinite(w.pollSeconds) ? Number(w.pollSeconds) : 1.5,
            why: w.why ? String(w.why) : '',
          }))
      : [],
    // Origins allowed to call the API cross-site (the GitHub Pages copy of the
    // dashboard). The token is still required on every request.
    dashboardAllowOrigins: Array.isArray(cfg.dashboardAllowOrigins)
      ? cfg.dashboardAllowOrigins.map(String).filter(Boolean)
      : cfg.dashboardAllowOrigin
        ? [String(cfg.dashboardAllowOrigin)]
        : [],
    // Static copy of the dashboard on GitHub Pages. When set, the bot commits
    // the current tunnel URL to endpoint.json in that repo whenever the tunnel
    // comes up, so the Pages URL is the one stable link to bookmark.
    pages: {
      repo: cfg.pages?.repo ? String(cfg.pages.repo) : '',
      branch: cfg.pages?.branch ? String(cfg.pages.branch) : 'main',
      url: cfg.pages?.url ? String(cfg.pages.url) : '',
    },
    projects,
    autoClaim,
  };
}

const HHMM = /^([01]?\d|2[0-3]):[0-5]\d$/;

function hhmmToMin(s) {
  const [h, m] = String(s).split(':').map(Number);
  return h * 60 + m;
}

function normalizeAutoClaim(raw, projects, problems) {
  const ac = raw && typeof raw === 'object' ? raw : {};
  const enabled = ac.enabled === true;

  // Which projects auto-claim is allowed on. Default: none (must be explicit).
  const projectIds = new Set(projects.map((p) => p.id));
  const list = Array.isArray(ac.projects) ? ac.projects.map(String) : [];
  const unknown = list.filter((id) => !projectIds.has(id));
  if (enabled && unknown.length) {
    problems.push(`autoClaim.projects has ids not in projects: ${unknown.join(', ')}`);
  }

  const num = (v, dflt, min, max) => {
    const n = Number(v);
    if (!Number.isFinite(n)) return dflt;
    return Math.min(max, Math.max(min, n));
  };

  const activeHours =
    ac.activeHours && typeof ac.activeHours === 'object'
      ? { start: String(ac.activeHours.start ?? '00:00'), end: String(ac.activeHours.end ?? '23:59') }
      : null;
  if (enabled && activeHours && (!HHMM.test(activeHours.start) || !HHMM.test(activeHours.end))) {
    problems.push('autoClaim.activeHours.start/end must be "HH:MM" 24-hour');
  }
  const wrapsMidnight =
    activeHours &&
    HHMM.test(activeHours.start) &&
    HHMM.test(activeHours.end) &&
    hhmmToMin(activeHours.start) > hhmmToMin(activeHours.end);
  if (enabled && wrapsMidnight && num(ac.maxClaimsPerDay, 0, 0, 50) > 0) {
    console.warn(
      `[config] autoClaim.activeHours ${activeHours.start}-${activeHours.end} spans midnight; ` +
        `the daily cap (${num(ac.maxClaimsPerDay, 5, 0, 50)}) resets at 00:00 local, so one overnight ` +
        `window can claim up to twice that (still bounded by maxConcurrentClaimed).`,
    );
  }

  const normalized = {
    enabled,
    dryRun: ac.dryRun !== false, // default TRUE — safe until explicitly turned off
    projects: list.filter((id) => projectIds.has(id)),
    // Local ceilings. Both are OFF at 0 (the default for the daily one): the
    // portal enforces its own limits and answers a claim it will not allow, so
    // the bot reports what the server said rather than second-guessing it.
    maxClaimsPerDay: num(ac.maxClaimsPerDay, 0, 0, 50),
    maxConcurrentClaimed: num(ac.maxConcurrentClaimed, 10, 0, 10),
    // What the portal is believed to allow per rolling 24h. Informational only:
    // it drives a log note and the dashboard, never a block.
    allowancePer24h: num(ac.allowancePer24h, 10, 0, 100),
    // Parallel task.claimTask posts per cycle. The portal throttles the claim
    // endpoint separately, so the volley narrows itself when that happens.
    volleySize: num(ac.volleySize, 6, 1, 10),
    // Poll at 400ms around each predicted drop once the grid is locked.
    strikePolling: ac.strikePolling !== false,
    // Claim via task.claimNextTask at the predicted instant, without reading
    // the board first. Halves the reaction, and is refused outright while any
    // held task is in a fixing state (see claim.mjs). Off by default: it is
    // the path that cost 50 tasks on 2026-09-10 when that guard did not exist.
    blindClaim: ac.blindClaim === true,
    // Speculative calls allowed per predicted drop. The endpoint grants about
    // one a minute, so more than a couple is wasted.
    maxStrikesPerWindow: num(ac.maxStrikesPerWindow, 2, 1, 6),
    minSecondsBetweenClaims: num(ac.minSecondsBetweenClaims, 120, 1, 86400),
    activeHours,
  };

  if (enabled && normalized.projects.length === 0) {
    problems.push('autoClaim.enabled is true but autoClaim.projects is empty');
  }

  return normalized;
}
