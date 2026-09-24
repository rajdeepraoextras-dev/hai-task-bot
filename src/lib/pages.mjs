// The GitHub Pages copy of the dashboard.
//
// A Cloudflare quick tunnel's hostname changes on every restart, so there was
// nothing stable to bookmark. The static dashboard on GitHub Pages is that
// stable link: it reads endpoint.json from its own repo to learn where the bot
// currently is, and this module keeps that file current. One small commit per
// tunnel start, made with the same gh token the PR monitor already uses.
//
// The access token never goes to GitHub. The stable link carries it in the URL
// fragment, which browsers do not send anywhere, and the page keeps it in
// localStorage from then on.
import { ghToken } from './github.mjs';
import { log } from './log.mjs';

const API = 'https://api.github.com';
export const ENDPOINT_FILE = 'endpoint.json';
export const PAGE_FILE = 'index.html';
// A periodic snapshot of /api/status, published next to the page so the
// dashboard can render WITHOUT reaching the bot at all.
//
// The tunnel is the least reliable thing in this system: across one run it
// flapped 22 times that self-rescued on the third probe (so no recycle ever
// fired) and 11 times that did recycle. During a flap roughly one request in
// five simply hangs, which shows up as a completely blank dashboard even
// though the bot is polling normally at 28/min. This file is the fallback:
// stale by up to a minute or two, but always there.
export const STATUS_FILE = 'status.json';

function headers(tok) {
  return {
    authorization: `Bearer ${tok}`,
    accept: 'application/vnd.github+json',
    'content-type': 'application/json',
    'user-agent': 'hai-task-bot',
  };
}

export function pagesConfigured(config) {
  return Boolean(config?.pages?.repo);
}

/** The stable link to hand out: the Pages URL with the token in the fragment. */
export function pagesLink(config) {
  if (!config?.pages?.url) return null;
  const base = String(config.pages.url).replace(/\/?$/, '/');
  return config.dashboardToken ? `${base}#k=${encodeURIComponent(config.dashboardToken)}` : base;
}

/**
 * Commit the current dashboard origin to endpoint.json in the Pages repo.
 * Never throws; a failure is logged and the tunnel link still works directly.
 */
/**
 * Push the static dashboard to the Pages repo when it has changed.
 *
 * endpoint.json told the Pages copy where the bot was, but nothing kept the
 * page itself current: after the 2026-09-21 redesign the tunnel served the
 * new dashboard while the stable link still served the old one, silently.
 *
 * Git blob SHA, not a content diff: it is what the Contents API returns, so
 * an unchanged page costs one read and no commit.
 */
export async function publishPage(config, html) {
  if (!pagesConfigured(config)) return { ok: false, skipped: 'pages.repo not set' };
  const tok = await ghToken(config);
  if (!tok) return { ok: false, error: 'no token' };
  const { repo, branch } = config.pages;
  const body = Buffer.from(html);

  // How git names a blob: "blob <bytes>\0" then the content.
  const { createHash } = await import('node:crypto');
  const mine = createHash('sha1')
    .update('blob ' + body.length + '\u0000')
    .update(body)
    .digest('hex');

  try {
    let sha = null;
    const r = await fetch(`${API}/repos/${repo}/contents/${PAGE_FILE}?ref=${encodeURIComponent(branch)}`, {
      headers: headers(tok),
    });
    if (r.ok) {
      const j = await r.json();
      sha = j.sha || null;
      if (sha === mine) return { ok: true, unchanged: true };
    } else if (r.status !== 404) {
      throw new Error(`GitHub ${r.status}`);
    }

    let put = await fetch(`${API}/repos/${repo}/contents/${PAGE_FILE}`, {
      method: 'PUT',
      headers: headers(tok),
      body: JSON.stringify({
        message: 'Dashboard page update',
        content: body.toString('base64'),
        branch,
        ...(sha ? { sha } : {}),
      }),
    });
    if (put.status === 409) {
      // Someone else committed between our read and our write. The SHA we sent
      // is stale; re-read it and try once more rather than silently leaving the
      // published page a version behind.
      log(`pages: ${PAGE_FILE} conflicted, retrying once`);
      const again = await fetch(`${API}/repos/${repo}/contents/${PAGE_FILE}?ref=${encodeURIComponent(branch)}`, {
        headers: headers(tok),
      });
      const freshSha = again.ok ? (await again.json()).sha || null : null;
      if (freshSha === mine) return { ok: true, unchanged: true };
      put = await fetch(`${API}/repos/${repo}/contents/${PAGE_FILE}`, {
        method: 'PUT',
        headers: headers(tok),
        body: JSON.stringify({
          message: 'Dashboard page update',
          content: body.toString('base64'),
          branch,
          ...(freshSha ? { sha: freshSha } : {}),
        }),
      });
    }
    if (!put.ok) {
      log(`pages: could not publish ${PAGE_FILE} to ${repo}: ${put.status} ${(await put.text()).slice(0, 160)}`);
      return { ok: false, error: `GitHub ${put.status}` };
    }
    log(`pages: published ${PAGE_FILE} -> ${repo}@${branch} (${body.length} bytes)`);
    return { ok: true };
  } catch (e) {
    log(`pages: ${PAGE_FILE} publish failed: ${String(e.message || e)}`);
    return { ok: false, error: String(e.message || e) };
  }
}

/**
 * Publish an arbitrary JSON file into the Pages repo. Shared by the endpoint
 * and status publishers so the sha-race handling lives in one place.
 */
async function publishJson(config, file, body, message) {
  if (!pagesConfigured(config)) return { ok: false, skipped: 'pages.repo not set' };
  const tok = await ghToken(config);
  if (!tok) return { ok: false, error: 'no token' };
  const { repo, branch } = config.pages;

  const getSha = async () => {
    const r = await fetch(`${API}/repos/${repo}/contents/${file}?ref=${encodeURIComponent(branch)}`, {
      headers: headers(tok),
    });
    if (r.status === 404) return null;
    if (!r.ok) throw new Error(`GitHub ${r.status}`);
    return (await r.json()).sha || null;
  };
  const put = (sha) =>
    fetch(`${API}/repos/${repo}/contents/${file}`, {
      method: 'PUT',
      headers: headers(tok),
      body: JSON.stringify({
        message,
        content: Buffer.from(body).toString('base64'),
        branch,
        ...(sha ? { sha } : {}),
      }),
    });

  try {
    let r = await put(await getSha());
    if (r.status === 409 || r.status === 422) r = await put(await getSha()); // sha race
    if (!r.ok) return { ok: false, error: String(r.status), detail: (await r.text()).slice(0, 160) };
    return { ok: true };
  } catch (e) {
    return { ok: false, error: String(e).slice(0, 200) };
  }
}

/**
 * Publish the status snapshot. Deliberately quiet: this runs on a timer, so
 * logging every success would bury the log, and logging every failure would
 * bury it during a GitHub outage. The caller decides what to say.
 */
export async function publishStatus(config, status) {
  const body = JSON.stringify({ ...status, publishedAt: new Date().toISOString() }, null, 2) + '\n';
  return publishJson(config, STATUS_FILE, body, 'Status snapshot');
}

export async function publishEndpoint(config, url) {
  if (!pagesConfigured(config)) return { ok: false, skipped: 'pages.repo not set' };
  const tok = await ghToken(config);
  if (!tok) {
    log('pages: no GitHub token, endpoint.json not published');
    return { ok: false, error: 'no token' };
  }
  const { repo, branch } = config.pages;
  const body = JSON.stringify({ url, at: Date.now(), updated: new Date().toISOString() }, null, 2) + '\n';

  const getSha = async () => {
    const r = await fetch(`${API}/repos/${repo}/contents/${ENDPOINT_FILE}?ref=${encodeURIComponent(branch)}`, {
      headers: headers(tok),
    });
    if (r.status === 404) return null;
    if (!r.ok) throw new Error(`GitHub ${r.status}`);
    return (await r.json()).sha || null;
  };
  const put = (sha) =>
    fetch(`${API}/repos/${repo}/contents/${ENDPOINT_FILE}`, {
      method: 'PUT',
      headers: headers(tok),
      body: JSON.stringify({
        message: `Dashboard endpoint: ${url}`,
        content: Buffer.from(body).toString('base64'),
        branch,
        ...(sha ? { sha } : {}),
      }),
    });

  try {
    let r = await put(await getSha());
    if (r.status === 409 || r.status === 422) r = await put(await getSha()); // sha race
    if (!r.ok) {
      log(`pages: could not publish ${ENDPOINT_FILE} to ${repo}: ${r.status} ${(await r.text()).slice(0, 160)}`);
      return { ok: false, error: String(r.status) };
    }
    log(`pages: published ${ENDPOINT_FILE} -> ${repo}@${branch} (${url})`);
    return { ok: true };
  } catch (e) {
    log(`pages: publish failed`, String(e).slice(0, 200));
    return { ok: false, error: String(e).slice(0, 200) };
  }
}
