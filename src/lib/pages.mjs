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
