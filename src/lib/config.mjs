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
    console.warn(`[config] pollIntervalSeconds ${rawPoll} clamped to ${pollIntervalSeconds} (allowed 1-3600; the watch loop floors the effective idle gap at 800ms)`);
  }

  return {
    telegramBotToken: String(cfg.telegramBotToken),
    telegramChatId: String(cfg.telegramChatId),
    pollIntervalSeconds,
    headless: cfg.headless !== false,
    browserChannel: cfg.browserChannel ? String(cfg.browserChannel) : undefined,
    notifyOnStart: cfg.notifyOnStart !== false,
    heartbeatHours: Number(cfg.heartbeatHours) >= 0 ? Number(cfg.heartbeatHours) : 0,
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
  if (enabled && wrapsMidnight) {
    console.warn(
      `[config] autoClaim.activeHours ${activeHours.start}-${activeHours.end} spans midnight; ` +
        `the daily cap (${num(ac.maxClaimsPerDay, 5, 0, 50)}) resets at 00:00 local, so one overnight ` +
        `window can claim up to twice that (still bounded by maxConcurrentClaimed).`,
    );
  }

  const normalized = {
    enabled,
    dryRun: ac.dryRun !== false, // default TRUE — safe until explicitly turned off
    // Speculative task.claimNextTask inside the drop window.
    //
    // OFF by default, and off in production. The bot's best day (2026-09-13,
    // ten tasks) used targeted claims only; blind claiming was added later to
    // beat the portal's stale listing and has never won a race. It also spends
    // a once-a-minute cooldown that an empty board consumes just as surely as a
    // win, so a mistimed call costs the whole window.
    blindClaim: ac.blindClaim === true,
    projects: list.filter((id) => projectIds.has(id)),
    maxClaimsPerDay: num(ac.maxClaimsPerDay, 5, 0, 50),
    maxConcurrentClaimed: num(ac.maxConcurrentClaimed, 10, 1, 10),
    minSecondsBetweenClaims: num(ac.minSecondsBetweenClaims, 120, 1, 86400),
    activeHours,
  };

  if (enabled && normalized.projects.length === 0) {
    problems.push('autoClaim.enabled is true but autoClaim.projects is empty');
  }

  return normalized;
}
