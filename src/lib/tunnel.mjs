// Cloudflare quick tunnel: exposes the local dashboard on a public https URL
// without an account, a domain, or any router/firewall change.
//
// A quick tunnel's hostname is randomly assigned and changes every time
// cloudflared restarts, so there is nothing stable to bookmark. Instead the URL
// (with the access token already in the query string) is sent to Telegram the
// moment it comes up, and cached in data/tunnel.json for the dashboard to show.
//
// The token is what protects the page: without it every request gets a 401.
import { spawn } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { DATA_DIR } from './paths.mjs';
import { sendTelegram } from './telegram.mjs';
import { log } from './log.mjs';
import { publishEndpoint, publishPage, pagesConfigured, pagesLink } from './pages.mjs';
import { renderPage } from './dashboard-page.mjs';

const TUNNEL_PATH = path.join(DATA_DIR, 'tunnel.json');
// cloudflared's own startup chatter mentions https://api.trycloudflare.com (the
// endpoint it registers against). That is NOT the tunnel, so exclude it — a
// quick tunnel hostname is always several hyphenated words.
const URL_RE = /https:\/\/(?!api\.)[a-z0-9]+(?:-[a-z0-9]+)+\.trycloudflare\.com/i;
const RESTART_MS = 10_000;

/**
 * Start (and keep alive) a quick tunnel to the local dashboard.
 * Returns a handle with stop(); returns null when disabled or unconfigured.
 */
export function startTunnel(config) {
  if (!config?.tunnel?.enabled) return null;
  const port = config.dashboardPort;
  if (!port) {
    log('tunnel: dashboardPort is 0, nothing to expose');
    return null;
  }
  if (!config.dashboardToken) {
    log('tunnel: REFUSING to start — dashboardToken is empty, the page would be world-readable');
    return null;
  }

  const bin =
    config.tunnel.cloudflaredPath || (process.platform === 'win32' ? 'cloudflared.exe' : 'cloudflared');
  let child = null;
  let stopping = false;
  let lastUrl = null;
  let timer = null;

  const announce = async (url) => {
    if (url === lastUrl) return;
    lastUrl = url;
    const full = `${url}/?k=${encodeURIComponent(config.dashboardToken)}`;
    await writeFile(TUNNEL_PATH, JSON.stringify({ url, full, at: Date.now() }, null, 2)).catch(() => {});
    log(`tunnel: up at ${url}`);
    // Keep the GitHub Pages copy pointed at this tunnel, so its URL stays the
    // one stable link. Fire-and-forget: the direct link below works regardless.
    if (pagesConfigured(config)) {
      publishEndpoint(config, url).catch((e) => log('pages: publish failed', String(e)));
      // And the page itself. endpoint.json kept the Pages copy pointed at the
      // right bot, but nothing kept the dashboard it loads up to date: after
      // the 2026-09-21 redesign the tunnel served the new page while the
      // stable link still served the old one, with nothing to show it was
      // stale. publishPage compares SHAs first, so an unchanged page is one
      // API read and no commit.
      publishPage(config, renderPage({ mode: 'static' })).catch((e) =>
        log('pages: page publish failed', String(e)),
      );
    }
    const stable = pagesLink(config);
    await sendTelegram(
      config,
      `🌐 <b>Dashboard is online</b>\n` +
        (stable ? `Stable link — bookmark this one:\n${stable}\n\n` : '') +
        `Direct tunnel link (changes on every restart):\n${full}`,
    ).catch((e) => log('tunnel: telegram announce failed', String(e)));
  };

  const spawnOnce = () => {
    if (stopping) return;
    child = spawn(bin, ['tunnel', '--url', `http://127.0.0.1:${port}`, '--no-autoupdate'], {
      windowsHide: true,
      // No shell: shell:true concatenates args rather than escaping them
      // (DEP0190). Name the .exe so PATH resolution still works on Windows.
      shell: false,
    });

    const onData = (buf) => {
      const s = String(buf);
      const m = URL_RE.exec(s);
      if (m) announce(m[0]);
    };
    child.stdout?.on('data', onData);
    child.stderr?.on('data', onData); // cloudflared prints the URL on stderr

    child.on('error', (e) => {
      log('tunnel: could not run cloudflared', String(e));
      schedule();
    });
    child.on('exit', (code) => {
      if (stopping) return;
      log(`tunnel: cloudflared exited (${code}), restarting in ${RESTART_MS / 1000}s`);
      lastUrl = null; // force a fresh announce on the next URL
      schedule();
    });
  };

  const schedule = () => {
    clearTimeout(timer);
    if (!stopping) timer = setTimeout(spawnOnce, RESTART_MS);
  };

  spawnOnce();

  return {
    get url() {
      return lastUrl;
    },
    stop() {
      stopping = true;
      clearTimeout(timer);
      child?.kill();
    },
  };
}
