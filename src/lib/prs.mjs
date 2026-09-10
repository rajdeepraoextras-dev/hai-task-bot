// Backend for the PR Pipeline Monitor page (src/web/pr-monitor.html).
//
// That page was built to run on Vercel with a PAT in an env var, or locally off
// a data.json snapshot rebuilt by a python loop every 60s. Neither is needed
// here: the bot is already running, already authenticated through the gh CLI,
// and already reachable over the tunnel. It serves /api/prs and /api/labels in
// exactly the shapes the page expects, so the page works unmodified.
//
// Response shape matches the original api/prs.js and build_data.py:
//   { updated, user, prs: [{ repo, num, title, url, updated, sha, head, base,
//                            checkRuns[], combined, overall, prState, github }] }
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { ghToken, ghApi } from './github.mjs';
import { log } from './log.mjs';

// The user's own repo, which holds both the monitor page and the shared labels.
const LBL_OWNER = 'rajdeepraoextras-dev';
const LBL_REPO = 'pr-pipeline-monitor';

const TTL_MS = 60 * 1000;
const CONCURRENCY = 8;

let cache = { at: 0, body: null };
let inflight = null;
let cachedLogin = null;

/**
 * Actions check-runs are the source of truth. A legacy commit status is only a
 * fallback when there are no real check-runs at all, because stale legacy
 * contexts can sit at pending or error forever and would poison every verdict.
 */
export function classify(runs, legacy) {
  const bad = new Set(['failure', 'timed_out', 'action_required', 'cancelled']);
  for (const r of runs) if (r.conclusion && bad.has(r.conclusion)) return 'red';
  for (const r of runs) if (r.status !== 'completed') return 'pending';
  for (const r of runs) if (!r.conclusion || r.conclusion === 'stale') return 'pending';
  if (runs.some((r) => ['success', 'failure'].includes(r.conclusion || ''))) return 'green';
  if (legacy === 'success') return 'green';
  if (legacy === 'failure' || legacy === 'error') return 'red';
  if (legacy === 'pending') return 'pending';
  return 'none';
}

async function mapLimit(items, n, fn) {
  const out = [];
  for (let i = 0; i < items.length; i += n) {
    out.push(...(await Promise.all(items.slice(i, i + n).map(fn))));
  }
  return out;
}

async function collect(tok) {
  if (!cachedLogin) cachedLogin = (await ghApi('/user', tok)).login;
  const login = cachedLogin;
  let searchFailures = 0;
  const search = (q, extra = '') =>
    ghApi(`/search/issues?q=${encodeURIComponent(q)}${extra}`, tok).catch((e) => {
      searchFailures += 1;
      log('prs: search failed', String(e).slice(0, 140));
      return { items: [] };
    });

  const [open, merged, closed] = await Promise.all([
    search(`is:pr is:open author:${login} archived:false`, '&per_page=100'),
    search(`is:pr is:merged author:${login}`, '&sort=updated&order=desc&per_page=20'),
    search(`is:pr is:closed is:unmerged author:${login}`, '&sort=updated&order=desc&per_page=10'),
  ]);

  // GitHub's search API rate-limits aggressively (30/min, plus burst limits).
  // If every search failed we know nothing, which is NOT the same as "you have
  // no PRs" -- caching that empty result would blank the board for a minute.
  // Throw so the caller keeps serving the last good payload instead.
  if (searchFailures === 3) throw new Error('all PR searches failed (GitHub rate limit?)');

  const items = [
    ...(open.items || []).map((i) => [i, 'open']),
    ...(merged.items || []).map((i) => [i, 'merged']),
    ...(closed.items || []).map((i) => [i, 'closed']),
  ];

  const seen = new Set();
  const prs = await mapLimit(items, CONCURRENCY, async ([it, prState]) => {
    const m = /\/repos\/(.+)$/.exec(it.repository_url || '');
    const repo = m ? m[1] : null;
    if (!repo) return null;
    const key = `${repo}#${it.number}`;
    if (seen.has(key)) return null;
    seen.add(key);
    try {
      const pr = await ghApi(`/repos/${repo}/pulls/${it.number}`, tok);
      const sha = pr.head.sha;
      const cr = await ghApi(`/repos/${repo}/commits/${sha}/check-runs?per_page=100`, tok).catch(() => null);
      const runs = ((cr && cr.check_runs) || [])
        .filter((c) => c.name !== 'dependabot')
        .map((c) => ({
          name: c.name,
          status: c.status,
          conclusion: c.conclusion,
          started_at: c.started_at,
          completed_at: c.completed_at,
          html_url: c.html_url,
          details_url: c.details_url,
        }));
      // Only spend the extra call when there are no check-runs to judge by.
      let legacy = null;
      if (!runs.length) {
        legacy = await ghApi(`/repos/${repo}/commits/${sha}/status?per_page=100`, tok)
          .then((s) => s.state || null)
          .catch(() => null);
      }
      return {
        repo,
        num: it.number,
        title: it.title,
        url: it.html_url,
        updated: it.updated_at,
        sha: sha.slice(0, 7),
        head: pr.head.ref,
        base: pr.base.ref,
        checkRuns: runs,
        combined: legacy ? { state: legacy } : null,
        overall: classify(runs, legacy),
        prState,
        github: pr.mergeable_state || null,
      };
    } catch (e) {
      return {
        repo,
        num: it.number,
        title: it.title,
        url: it.html_url,
        updated: it.updated_at,
        sha: '?',
        head: '?',
        base: '?',
        checkRuns: [],
        combined: null,
        overall: 'none',
        prState,
        github: null,
        err: String(e?.message || e).slice(0, 200),
      };
    }
  });

  return {
    updated: new Date().toISOString(),
    user: login,
    prs: prs.filter(Boolean),
    note:
      items.length === 0
        ? 'Author search returned 0 PRs. The gh token cannot see the org repos; it may need SSO authorisation for handshake-project-dynamo.'
        : null,
    source: 'hai-task-bot (gh CLI token)',
  };
}

/**
 * Cached PR + checks payload.
 *
 * A cold collect takes ~25s (three searches plus two calls per PR), which is far
 * too slow to sit in front of a page load. So: fresh cache is returned outright,
 * a STALE cache is returned immediately while a refresh runs behind it, and only
 * the very first caller ever waits. Concurrent callers share one fetch.
 */
export async function buildPrs(config) {
  const fresh = cache.body && Date.now() - cache.at < TTL_MS;
  if (fresh) return cache.body;
  if (cache.body) {
    // Stale: refresh in the background, answer now with what we have.
    if (!inflight) void refresh(config);
    return { ...cache.body, stale: true, ageMs: Date.now() - cache.at };
  }
  if (inflight) return inflight;
  return refresh(config);
}

/** Kick a collect off, populating the cache. Safe to call unawaited. */
export function warmPrs(config) {
  if (!inflight && !cache.body) void refresh(config).catch(() => {});
}

async function refresh(config) {
  const tok = await ghToken(config);
  if (!tok) return { error: 'No GitHub token. Run `gh auth login` on the PC, or set githubToken in config.json.' };

  inflight = collect(tok)
    .then((body) => {
      cache = { at: Date.now(), body };
      return body;
    })
    .catch((e) => {
      const msg = String(e?.message || e);
      log('prs: collect failed', msg.slice(0, 200));
      // Serve stale rather than nothing when GitHub is rate limiting us.
      if (cache.body) return { ...cache.body, stale: true, error: msg.slice(0, 200) };
      return { error: /rate limit/i.test(msg) ? 'GitHub API rate limit exceeded; resets hourly.' : msg.slice(0, 300) };
    })
    .finally(() => {
      inflight = null;
    });

  return inflight;
}

// --- the page itself ------------------------------------------------------
// Served live from pr-pipeline-monitor@main so edits to that repo show up here
// without re-vendoring or redeploying. The copy in src/web/ is the fallback for
// when GitHub is unreachable, the token is missing, or the fetch returns
// something that does not look like the page.

const PAGE_TTL_MS = 10 * 60 * 1000;
const PAGE_PATH = 'index.html';
const LOCAL_PAGE = fileURLToPath(new URL('../web/pr-monitor.html', import.meta.url));

let pageCache = { at: 0, html: null, source: null };
let pageInflight = null;

function looksLikeThePage(html) {
  return typeof html === 'string' && html.length > 2000 && /PR Pipeline Monitor/i.test(html);
}

async function fetchRemotePage(config) {
  const tok = await ghToken(config);
  if (!tok) throw new Error('no token');
  const r = await fetch(
    `https://api.github.com/repos/${LBL_OWNER}/${LBL_REPO}/contents/${PAGE_PATH}?ref=main`,
    { headers: { authorization: `Bearer ${tok}`, accept: 'application/vnd.github+json', 'user-agent': 'hai-task-bot' } },
  );
  if (!r.ok) throw new Error(`GitHub ${r.status}`);
  const j = await r.json();
  const html = Buffer.from(j.content || '', 'base64').toString('utf8');
  if (!looksLikeThePage(html)) throw new Error('fetched content does not look like the monitor page');
  return html;
}

async function refreshPage(config) {
  pageInflight = fetchRemotePage(config)
    .then((html) => {
      const changed = pageCache.html && pageCache.html !== html;
      pageCache = { at: Date.now(), html, source: 'github' };
      if (changed) log('prs: monitor page updated from pr-pipeline-monitor@main');
      return html;
    })
    .catch(async (e) => {
      log('prs: could not fetch the monitor page from GitHub, using the bundled copy', String(e?.message || e).slice(0, 140));
      // Cache the local copy too, so a broken token does not re-hit GitHub every
      // single request; the TTL still lets it recover on its own later.
      const html = await readFile(LOCAL_PAGE, 'utf8');
      pageCache = { at: Date.now(), html, source: 'bundled' };
      return html;
    })
    .finally(() => {
      pageInflight = null;
    });
  return pageInflight;
}

/** The monitor page. Stale-while-revalidate, never blocks on GitHub twice. */
export async function getPrPage(config) {
  if (pageCache.html && Date.now() - pageCache.at < PAGE_TTL_MS) return pageCache.html;
  if (pageCache.html) {
    if (!pageInflight) void refreshPage(config);
    return pageCache.html;
  }
  if (pageInflight) return pageInflight;
  return refreshPage(config);
}

/** Which copy is currently being served: 'github' or 'bundled'. */
export function prPageSource() {
  return pageCache.source;
}

// --- labels ---------------------------------------------------------------
// The page keeps per-repo labels ("Fresh task" / "Stale Task") in labels.json
// on main in the pr-pipeline-monitor repo, so they follow the user across
// devices. GET reads it; POST commits it (only ever on an explicit save click).

const LBL_PATH = 'labels.json';
const COLORS = ['green', 'blue', 'amber', 'purple', 'pink', 'red'];

async function getLabelFile(tok) {
  const r = await fetch(
    `https://api.github.com/repos/${LBL_OWNER}/${LBL_REPO}/contents/${LBL_PATH}?ref=main`,
    { headers: { authorization: `Bearer ${tok}`, accept: 'application/vnd.github+json', 'user-agent': 'hai-task-bot' } },
  );
  if (r.status === 404) return { labels: {}, sha: null };
  if (!r.ok) throw new Error(`GitHub ${r.status}`);
  const j = await r.json();
  try {
    return { labels: JSON.parse(Buffer.from(j.content || '', 'base64').toString('utf8')), sha: j.sha };
  } catch {
    return { labels: {}, sha: j.sha };
  }
}

function sanitize(labels) {
  const clean = {};
  for (const raw of Object.keys(labels || {}).slice(0, 200)) {
    const k = String(raw).slice(0, 120);
    const list = (labels[raw] || [])
      .slice(0, 5)
      .map((l) => ({ t: String(l?.t || '').slice(0, 24), c: COLORS.includes(l?.c) ? l.c : 'blue' }))
      .filter((l) => l.t);
    if (list.length) clean[k] = list;
  }
  return clean;
}

export async function getLabels(config) {
  const tok = await ghToken(config);
  if (!tok) return { labels: {} };
  try {
    return { labels: (await getLabelFile(tok)).labels };
  } catch (e) {
    return { labels: {}, error: String(e?.message || e).slice(0, 200) };
  }
}

export async function putLabels(config, body) {
  const tok = await ghToken(config);
  if (!tok) throw new Error('no token');
  const clean = sanitize(body?.labels);
  const commit = async (sha) =>
    fetch(`https://api.github.com/repos/${LBL_OWNER}/${LBL_REPO}/contents/${LBL_PATH}`, {
      method: 'PUT',
      headers: {
        authorization: `Bearer ${tok}`,
        accept: 'application/vnd.github+json',
        'content-type': 'application/json',
        'user-agent': 'hai-task-bot',
      },
      body: JSON.stringify({
        message: 'Update repo labels',
        content: Buffer.from(JSON.stringify(clean, null, 1)).toString('base64'),
        branch: 'main',
        ...(sha ? { sha } : {}),
      }),
    });

  let r = await commit((await getLabelFile(tok)).sha);
  if (r.status === 409 || r.status === 422) r = await commit((await getLabelFile(tok)).sha); // sha race
  if (!r.ok) throw new Error(`GitHub ${r.status}: ${(await r.text()).slice(0, 200)}`);
  return { ok: true };
}
