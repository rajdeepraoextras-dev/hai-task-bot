// Maps a Handshake task to its GitHub repo and reports that repo's CI state.
//
// Each Dynamo task carries data.pr_task_link, a repo URL like
//   https://github.com/handshake-project-dynamo/dynamo-<hash>-<slug>
// The work happens on a PR in that repo, and the pipeline (validation, pass2,
// deep_review, qc_gate, gate, ...) runs as GitHub check runs on the PR head.
//
// Refreshing is lazy and cached: the dashboard asks for whatever is known and
// kicks off a background refresh when the cache is stale, so no page load ever
// waits on GitHub and the poll loop is untouched.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { log } from './log.mjs';

const execFileP = promisify(execFile);

const TTL_MS = 3 * 60 * 1000; // CI states do not change faster than this matters
const ERROR_TTL_MS = 10 * 60 * 1000; // back off harder after a failure
const CONCURRENCY = 4;
const API = 'https://api.github.com';

const cache = new Map(); // repo -> { at, data, error }
let refreshing = false;
let token = null;
let tokenPromise = null;

/** Personal access token: config first, otherwise borrow the gh CLI's. */
export async function ghToken(config) {
  if (config?.githubToken) return config.githubToken;
  if (token) return token;
  // Memoise the PROMISE, not a "tried" flag. Setting a flag before the await
  // let a second concurrent caller (the page fetch racing the PR warm at
  // startup) sail past and receive null.
  if (!tokenPromise) {
    tokenPromise = (async () => {
      try {
        // Name the .exe explicitly on Windows rather than going through a shell:
        // shell:true concatenates args instead of escaping them (DEP0190).
        const bin = process.platform === 'win32' ? 'gh.exe' : 'gh';
        const { stdout } = await execFileP(bin, ['auth', 'token']);
        token = stdout.trim() || null;
        if (!token) log('github: gh auth token returned nothing');
      } catch (e) {
        log('github: no token available (install/auth the gh CLI, or set githubToken)', String(e).slice(0, 120));
        token = null;
      }
      return token;
    })();
  }
  return tokenPromise;
}

/** "https://github.com/owner/name" (or .git / trailing slash) -> "owner/name" */
export function repoSlug(url) {
  const m = /github\.com[/:]([^/]+)\/([^/#?]+?)(?:\.git)?\/?$/i.exec(String(url || ''));
  return m ? `${m[1]}/${m[2]}` : null;
}

export async function ghApi(path, tok) {
  const r = await fetch(`${API}${path}`, {
    headers: {
      authorization: `Bearer ${tok}`,
      accept: 'application/vnd.github+json',
      'x-github-api-version': '2022-11-28',
      'user-agent': 'hai-task-bot',
    },
  });
  if (!r.ok) {
    const body = await r.text();
    const err = new Error(`${r.status} ${body.slice(0, 160)}`);
    err.status = r.status;
    throw err;
  }
  return r.json();
}

/**
 * CI state for one repo: newest open PR (falling back to the newest PR of any
 * state), and the check runs on its head commit.
 */
async function fetchRepo(slug, tok) {
  const pulls = await ghApi(`/repos/${slug}/pulls?state=all&per_page=20&sort=created&direction=desc`, tok);
  if (!Array.isArray(pulls) || pulls.length === 0) {
    return { slug, pr: null, checks: null, state: 'no-pr' };
  }
  const pr = pulls.find((p) => p.state === 'open') || pulls[0];
  const runs = await ghApi(`/repos/${slug}/commits/${pr.head.sha}/check-runs?per_page=100`, tok);
  const list = Array.isArray(runs?.check_runs) ? runs.check_runs : [];

  const counts = { total: list.length, success: 0, failure: 0, running: 0, skipped: 0, other: 0 };
  const failing = [];
  for (const c of list) {
    if (c.status !== 'completed') {
      counts.running += 1;
      continue;
    }
    if (c.conclusion === 'success') counts.success += 1;
    else if (c.conclusion === 'skipped') counts.skipped += 1;
    else if (c.conclusion === 'failure' || c.conclusion === 'timed_out' || c.conclusion === 'cancelled') {
      counts.failure += 1;
      failing.push({ name: c.name, conclusion: c.conclusion, url: c.html_url });
    } else counts.other += 1;
  }

  const state =
    counts.total === 0 ? 'no-checks' : counts.failure > 0 ? 'failing' : counts.running > 0 ? 'running' : 'passing';

  // Newest check start tells you when CI last did anything.
  const times = list.map((c) => Date.parse(c.started_at || '')).filter((n) => !Number.isNaN(n));

  return {
    slug,
    pr: {
      number: pr.number,
      title: pr.title,
      url: pr.html_url,
      state: pr.state,
      draft: !!pr.draft,
      headSha: pr.head.sha.slice(0, 8),
      updatedAt: pr.updated_at,
    },
    openPrCount: pulls.filter((p) => p.state === 'open').length,
    prCount: pulls.length,
    checks: { ...counts, failing: failing.slice(0, 12) },
    lastRunAt: times.length ? Math.max(...times) : null,
    state,
  };
}

/** Whatever is cached for these repo URLs. Never blocks. */
export function getCiFor(urls) {
  const out = {};
  for (const url of urls) {
    const slug = repoSlug(url);
    if (!slug) continue;
    const hit = cache.get(slug);
    if (hit) out[url] = { ...hit.data, error: hit.error || null, fetchedAt: hit.at, slug };
  }
  return out;
}

/**
 * Refresh any stale repo in the background. Safe to call on every dashboard
 * request; it self-throttles and only ever runs one sweep at a time.
 */
export function refreshCi(config, urls) {
  if (refreshing) return;
  const slugs = [...new Set(urls.map(repoSlug).filter(Boolean))];
  const now = Date.now();
  const stale = slugs.filter((s) => {
    const hit = cache.get(s);
    if (!hit) return true;
    return now - hit.at > (hit.error ? ERROR_TTL_MS : TTL_MS);
  });
  if (!stale.length) return;

  refreshing = true;
  (async () => {
    const tok = await ghToken(config);
    if (!tok) {
      for (const s of stale) cache.set(s, { at: Date.now(), data: { slug: s, state: 'no-token' }, error: 'no token' });
      return;
    }
    const queue = [...stale];
    const workers = Array.from({ length: Math.min(CONCURRENCY, queue.length) }, async () => {
      for (;;) {
        const slug = queue.shift();
        if (!slug) return;
        try {
          cache.set(slug, { at: Date.now(), data: await fetchRepo(slug, tok), error: null });
        } catch (e) {
          const msg = String(e.message || e).slice(0, 160);
          cache.set(slug, { at: Date.now(), data: { slug, state: 'error' }, error: msg });
          if (e.status === 401 || e.status === 403) {
            token = null;
            tokenPromise = null; // force a genuine re-read next sweep
          }
          log(`github: ${slug} failed`, msg);
        }
      }
    });
    await Promise.all(workers);
  })()
    .catch((e) => log('github: refresh sweep failed', String(e).slice(0, 200)))
    .finally(() => {
      refreshing = false;
    });
}
