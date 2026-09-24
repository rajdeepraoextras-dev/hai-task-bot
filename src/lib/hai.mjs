// All calls run *inside the page* via page.evaluate so they inherit the
// logged-in session cookies for ai.joinhandshake.com (same-origin fetch).

// --- request budget --------------------------------------------------------
// The portal allows roughly 60 requests/minute and answers a burst over that
// with a 429 carrying a 15-120s Retry-After. During a task surge that penalty is
// fatal: it hands the whole queue to everyone else. So every call goes through a
// sliding-window limiter that keeps us just under the line and spends the budget
// on claims rather than on eating retry penalties.
// HAI_BOT_REQ_LIMIT=0 disables the limiter (the test suite drives these calls
// against a fake page far faster than any real minute and must not be throttled).
const REQ_LIMIT = Number(process.env.HAI_BOT_REQ_LIMIT ?? 52);
const REQ_WINDOW_MS = 60_000;
const stamps = [];

function trim(now) {
  while (stamps.length && now - stamps[0] > REQ_WINDOW_MS) stamps.shift();
}

/**
 * Slots held back from routine polling so a claim never queues behind it.
 *
 * At a 1s poll interval the loop asks for ~60 requests a minute against a
 * ceiling of 52, so the limiter saturates and every caller waits its turn -
 * including the claim fired the instant a task appears. That is the one request
 * whose latency decides whether the task is won, so polls stop short of the
 * ceiling and claims may use the whole of it.
 */
const CLAIM_RESERVE = 6;

/**
 * @param {boolean} priority true for claim mutations, which may spend the
 *   reserve; false (default) for polling, which may not.
 */
async function budget(priority = false) {
  if (!(REQ_LIMIT > 0)) return;
  const cap = priority ? REQ_LIMIT : Math.max(1, REQ_LIMIT - CLAIM_RESERVE);
  for (;;) {
    const now = Date.now();
    trim(now);
    if (stamps.length < cap) {
      stamps.push(now);
      return;
    }
    await new Promise((r) => setTimeout(r, Math.max(40, REQ_WINDOW_MS - (now - stamps[0]) + 15)));
  }
}

// --- latency recorder ------------------------------------------------------
// waitMs is time queued behind the rate limiter; netMs is the request itself.
// Kept separate because they have completely different fixes: the first means
// we are over-polling, the second is the network or the portal.
const timings = {};

function record(name, waitMs, netMs) {
  timings[name] = { waitMs, netMs, at: Date.now() };
}

/** Last recorded latency per call, for logging. Shallow copy. */
export function lastTimings() {
  const out = {};
  for (const k of Object.keys(timings)) out[k] = { ...timings[k] };
  return out;
}

/** How much of the per-minute budget is spoken for, for the dashboard. */
export function requestBudget() {
  trim(Date.now());
  return {
    used: stamps.length,
    limit: REQ_LIMIT,
    // What routine polling may spend. Claims may spend the full limit.
    pollLimit: REQ_LIMIT > 0 ? Math.max(1, REQ_LIMIT - CLAIM_RESERVE) : REQ_LIMIT,
  };
}

// Hard deadlines for the in-page requests.
//
// A poll that has not answered within three seconds has already missed the
// moment it was polling for, so abandoning it and firing a fresh one beats
// waiting on a dead socket. Claims get longer: aborting one the server may have
// processed creates an ambiguity the reconcile then has to resolve, and a claim
// taking six seconds has lost its race regardless.
const POLL_TIMEOUT_MS = 3_000;
const CLAIM_TIMEOUT_MS = 6_000;
const AUTH_TIMEOUT_MS = 5_000;

const PROJECTS_URL = 'https://ai.joinhandshake.com/fellow/projects';
const TRPC = 'https://ai.joinhandshake.com/api/trpc';

export function tasksPageUrl(projectId) {
  return `https://ai.joinhandshake.com/fellow/${projectId}/tasks`;
}

export function claimedTaskUrl(taskId) {
  return `https://ai.joinhandshake.com/annotations/fellow/task/${taskId}/continue`;
}

/** Navigate to a known authenticated page. Returns the final URL. */
export async function openPortal(page) {
  await page.goto(PROJECTS_URL, { waitUntil: 'domcontentloaded', timeout: 45000 });
  // Let any auth redirect (server 302 or client bounce) settle.
  await page.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {});
  return page.url();
}

/**
 * Session health as seen from the page:
 *   'ok'      - signed in, API works
 *   'expired' - clearly signed out (login redirect or 401/403)
 *   'unknown' - could not tell (network error, Cloudflare, 5xx)
 *
 * Pass `afterNavigation` when the caller has just opened a known authenticated
 * page (openPortal). Only then is the address bar evidence of expiry.
 */
export async function checkAuth(page, { afterNavigation = false } = {}) {
  let url;
  try {
    url = new URL(page.url());
  } catch {
    return 'unknown';
  }
  // Signed-out users get bounced to the Handshake access/login gateway
  // (app.joinhandshake.com/access or ai.joinhandshake.com/auth) or to Google.
  const offPortal =
    url.hostname !== 'ai.joinhandshake.com' || /^\/(auth|access|login|sign[_-]?in)/i.test(url.pathname);

  if (offPortal) {
    // Being off the portal does not by itself prove expiry. The watch loop
    // reuses one page for every cycle, so this fired while the page sat on
    // about:blank or a redirect hop and reported a live session as expired:
    // ~12% of cycles on 2026-09-15 returned early without polling the board at
    // all, while the very same page was fetching task lists with a 200. Being
    // bounced off a page we deliberately just opened is real evidence;
    // anything else is inconclusive, so let the caller navigate and re-ask.
    return afterNavigation ? 'expired' : 'unknown';
  }

  await budget();
  return page.evaluate(
    async ({ base, timeoutMs }) => {
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), timeoutMs);
      try {
        const input = encodeURIComponent(JSON.stringify({ '0': { json: {} } }));
        const r = await fetch(`${base}/profile.getSelf?batch=1&input=${input}`, {
          credentials: 'include',
          signal: ctl.signal,
        });
        const text = await r.text();
        if (r.ok && /"result"/.test(text)) return 'ok';
        if (r.status === 401 || r.status === 403 || /UNAUTHORIZED/.test(text)) return 'expired';
        return 'unknown';
      } catch {
        // Includes the abort. A timed-out auth check is inconclusive, never
        // "expired": convicting the session here would trigger a re-login loop.
        return 'unknown';
      } finally {
        clearTimeout(timer);
      }
    },
    { base: TRPC, timeoutMs: AUTH_TIMEOUT_MS },
  );
}

/** Convenience boolean used by the login script. */
export async function isAuthenticated(page) {
  return (await checkAuth(page)) === 'ok';
}

/**
 * Ask the portal for claimable tasks on one project — ONE API call (the
 * authoritative task list; hasClaimable is derived from it). Keeping this to a
 * single request matters: the portal rate-limits at ~60 req/min and a tight
 * poll makes several calls per cycle.
 * Returns { status, hasClaimable, tasks, retryAfterSeconds, raw }.
 */
export async function getClaimableTasks(page, projectId) {
  const t0 = Date.now();
  await budget();
  const t1 = Date.now();
  const out = await page.evaluate(
    async ({ base, projectId, timeoutMs }) => {
      const input = encodeURIComponent(JSON.stringify({ '0': { json: { annotationProjectId: projectId } } }));
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), timeoutMs);
      let r;
      let text;
      // Split the listing read into its three parts. On a 50-task board this
      // call costs 1.7-3.3s against a ~450ms median on small ones, and the
      // board is gone in about 2.8s - so this is the single largest cost on
      // exactly the drops worth winning. Whether that is the server thinking,
      // the body downloading, or JSON.parse chewing decides what to fix, and
      // guessing has been wrong twice.
      const mark = { fetchMs: 0, bodyMs: 0, parseMs: 0, bytes: 0 };
      const m0 = Date.now();
      try {
        r = await fetch(`${base}/task.getAllClaimableTasksForFellow?batch=1&input=${input}`, {
          credentials: 'include',
          headers: { 'x-trpc-source': 'hai-task-bot' },
          signal: ctl.signal,
        });
        mark.fetchMs = Date.now() - m0; // to response headers
        const m1 = Date.now();
        text = await r.text();
        mark.bodyMs = Date.now() - m1; // downloading the body
        mark.bytes = text.length;
      } catch (e) {
        return { status: 0, hasClaimable: false, tasks: [], retryAfterSeconds: 0, raw: String(e).slice(0, 200) };
      } finally {
        clearTimeout(timer);
      }

      let value;
      let retryAfterSeconds = 0;
      const m2 = Date.now();
      try {
        const j = JSON.parse(text)?.[0];
        value = j?.result?.data?.json;
        retryAfterSeconds = Number(j?.error?.json?.data?.retryAfterSeconds) || 0;
      } catch {
        /* leave value undefined */
      }
      const tasks = Array.isArray(value?.tasks) ? value.tasks : [];
      mark.parseMs = Date.now() - m2;
      return {
        status: r.status,
        hasClaimable: tasks.length > 0,
        tasks,
        mark,
        retryAfterSeconds,
        raw: r.status === 200 ? undefined : `${r.status} ${text}`.slice(0, 400),
      };
    },
    { base: TRPC, projectId, timeoutMs: POLL_TIMEOUT_MS },
  );
  record('list', t1 - t0, Date.now() - t1);
  return out;
}

/**
 * How many tasks the fellow currently holds on ONE project (the endpoint
 * filters by annotationProjectId, so a fellow-wide total means summing this
 * across every project).
 *
 * Returns { status, activeCount, activeIds, raw }. activeCount is a number ONLY
 * when a well-formed success body was parsed; it is null on any transport error,
 * non-JSON body (Cloudflare / re-auth page), tRPC error envelope, or unexpected
 * shape. Callers MUST treat activeCount == null as "unknown -> do not claim".
 */
export async function getClaimedCount(page, projectId) {
  const t0 = Date.now();
  await budget();
  const t1 = Date.now();
  const out = await page.evaluate(
    async ({ base, projectId, timeoutMs }) => {
      const input = encodeURIComponent(JSON.stringify({ '0': { json: { annotationProjectId: projectId } } }));
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), timeoutMs);
      let r;
      let text;
      try {
        r = await fetch(`${base}/task.listClaimedTasksForFellow?batch=1&input=${input}`, {
          credentials: 'include',
          headers: { 'x-trpc-source': 'hai-task-bot' },
          signal: ctl.signal,
        });
        text = await r.text();
      } catch (e) {
        // activeCount stays null, which callers must read as "unknown, do not
        // claim". A timed-out read must never look like "you hold nothing".
        return { status: 0, activeCount: null, activeIds: [], raw: String(e).slice(0, 200) };
      } finally {
        clearTimeout(timer);
      }

      const fail = () => ({ status: r.status, activeCount: null, activeIds: [], raw: text.slice(0, 300) });

      let box;
      try {
        box = JSON.parse(text)?.[0];
      } catch {
        return fail();
      }
      if (!box || box.error || !box.result) return fail();

      const arr = box.result?.data?.json?.activeTasks;
      if (!Array.isArray(arr)) return fail();

      const ids = arr.map((t) => t?.task?.id ?? t?.taskId ?? t?.id).filter(Boolean);

      // Per-task detail for the dashboard. The API does NOT expose when *you*
      // claimed a task ($related.taskAssignments lists previous attempters, not
      // you), so the caller times tasks from when it first saw them held.
      const secs = (s) => {
        const m = /^\s*(\d+(?:\.\d+)?)\s*(second|minute|hour|day)s?\s*$/i.exec(String(s || ''));
        if (!m) return null;
        const n = Number(m[1]);
        const unit = m[2].toLowerCase();
        return Math.round(n * (unit === 'second' ? 1 : unit === 'minute' ? 60 : unit === 'hour' ? 3600 : 86400));
      };
      const tasks = arr.map((t) => {
        const stage = t?.history?.[0]?.pipelineStage;
        return {
          id: t?.task?.id ?? t?.taskId ?? t?.id ?? null,
          status: t?.status ?? t?.task?.status ?? null,
          buildStatus: t?.buildStatus ?? null,
          buildStatusUpdatedAt: t?.buildStatusUpdatedAt ?? null,
          updatedAt: t?.updatedAt ?? null,
          priority: t?.priority ?? null,
          stageName: stage?.name ?? null,
          timeLimitSec: secs(stage?.timeLimit),
          // data.pr_task_link is the task's GitHub repo (despite the name it is
          // a repo URL, not a PR URL). This is what links a task to its CI.
          repoUrl: typeof t?.data?.pr_task_link === 'string' ? t.data.pr_task_link : null,
          category: t?.data?.['attribute:Category'] ?? null,
          subCategory: t?.data?.['attribute:Sub-Category'] ?? null,
        };
      });
      // Which held tasks are bounced back for rework (task_needs_fixing /
      // task_fix_in_progress). Knowing this from the held list means we never
      // have to fire a claim mutation just to discover it.
      const reworkIds = arr
        .filter((t) => /fix|revis|rework|redo|needs|reopen/i.test(String(t?.status ?? t?.task?.status ?? '')))
        .map((t) => t?.task?.id ?? t?.taskId ?? t?.id)
        .filter(Boolean);
      // If we counted N held tasks but couldn't pull N ids, the shape drifted —
      // fail closed for the id-matching guards rather than reporting a
      // silently-incomplete held-id set.
      if (ids.length !== arr.length) {
        return { status: r.status, activeCount: null, activeIds: [], raw: `id/count mismatch: ${ids.length}/${arr.length}` };
      }

      return {
        status: r.status,
        activeCount: arr.length,
        activeIds: ids,
        reworkIds,
        tasks,
        raw: undefined,
      };
    },
    { base: TRPC, projectId, timeoutMs: POLL_TIMEOUT_MS },
  );
  record('held', t1 - t0, Date.now() - t1);
  return out;
}

/**
 * The fellow's own profile id, which task.claimTask wants as `claimerId`.
 * Memoised for the life of the process — it never changes for a given login.
 * Returns null if it could not be read (callers fall back to claimNextTask).
 */
let cachedProfileId = null;
export async function getSelfProfileId(page) {
  if (cachedProfileId) return cachedProfileId;
  await budget();
  const id = await page.evaluate(
    async ({ base, timeoutMs }) => {
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), timeoutMs);
      try {
        const input = encodeURIComponent(JSON.stringify({ '0': { json: {} } }));
        const r = await fetch(`${base}/profile.getSelf?batch=1&input=${input}`, {
          credentials: 'include',
          headers: { 'x-trpc-source': 'hai-task-bot' },
          signal: ctl.signal,
        });
        const j = JSON.parse(await r.text())?.[0]?.result?.data?.json;
        return j?.profile?.id ?? null;
      } catch {
        return null;
      } finally {
        clearTimeout(timer);
      }
    },
    { base: TRPC, timeoutMs: AUTH_TIMEOUT_MS },
  );
  if (id) cachedProfileId = id;
  return id;
}

/**
 * Claim ONE SPECIFIC task (POST mutation — has real effect).
 *
 * This is the endpoint that actually works when the fellow has tasks sitting in
 * a rework state. task.claimNextTask means "give me my next task", and while any
 * of your tasks are flagged task_needs_fixing / task_fix_in_progress the server
 * answers that with one of THOSE, forever — it never reaches the open queue.
 * Naming the task id sidesteps that entirely.
 *
 * Returns the same shape as claimNextTask so callers can treat them alike.
 */
export async function claimTask(page, taskId, claimerId) {
  const t0 = Date.now();
  await budget(true); // a claim may spend the reserve
  const t1 = Date.now();
  const out = await page.evaluate(
    async ({ base, taskId, claimerId, timeoutMs }) => {
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), timeoutMs);
      let r;
      let text;
      try {
        r = await fetch(`${base}/task.claimTask?batch=1`, {
          method: 'POST',
          credentials: 'include',
          headers: { 'content-type': 'application/json', 'x-trpc-source': 'hai-task-bot' },
          body: JSON.stringify({ '0': { json: { taskId, claimerId } } }),
          signal: ctl.signal,
        });
        text = await r.text();
      } catch (e) {
        // An aborted claim may still have been processed by the server; the
        // caller's reconcile against the held count is what resolves that.
        return {
          status: 0, ok: false, targeted: true, serverConfirmed: false,
          claimedId: null, claimedTaskStatus: null, link: null,
          error: String(e).slice(0, 200), raw: '',
        };
      } finally {
        clearTimeout(timer);
      }
      let value;
      let error;
      try {
        const j = JSON.parse(text);
        value = j?.[0]?.result?.data?.json;
        error = j?.[0]?.error?.json?.message ?? j?.[0]?.error?.message;
      } catch {
        error = 'unparseable response';
      }
      return {
        status: r.status,
        ok: r.status === 200 && !error,
        targeted: true,
        // We asked for one named task, so a clean 200 means that task is ours.
        // The caller still reconciles against the held count before counting it.
        serverConfirmed: r.status === 200 && !error,
        claimedId: value?.task?.id ?? value?.taskId ?? value?.id ?? taskId,
        claimedTaskStatus: value?.task?.status ?? value?.status ?? null,
        link: value?.route ?? value?.link ?? value?.redirectTo ?? null,
        error: error ?? null,
        raw: text.slice(0, 600),
      };
    },
    { base: TRPC, taskId, claimerId, timeoutMs: CLAIM_TIMEOUT_MS },
  );
  record('claim', t1 - t0, Date.now() - t1);
  return out;
}

/**
 * Claim the next available task on a project (POST mutation — has real effect).
 * Returns { status, ok, claimedId, link, error, raw }.
 * Caller is responsible for every guardrail check BEFORE calling this.
 *
 * FALLBACK ONLY — prefer claimTask() when a specific task id is known. See the
 * note on claimTask for why "next" is a trap once you have rework outstanding.
 */
export async function claimNextTask(page, projectId) {
  await budget(true); // a claim may spend the reserve
  return page.evaluate(
    async ({ base, projectId, timeoutMs }) => {
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), timeoutMs);
      let r;
      let text;
      try {
        r = await fetch(`${base}/task.claimNextTask?batch=1`, {
          method: 'POST',
          credentials: 'include',
          headers: { 'content-type': 'application/json', 'x-trpc-source': 'hai-task-bot' },
          body: JSON.stringify({ '0': { json: { annotationProjectId: projectId } } }),
          signal: ctl.signal,
        });
        text = await r.text();
      } catch (e) {
        return {
          status: 0, ok: false, serverConfirmed: false, claimedId: null,
          claimedTaskStatus: null, link: null, error: String(e).slice(0, 200), raw: '',
        };
      } finally {
        clearTimeout(timer);
      }
      let value;
      let error;
      try {
        const j = JSON.parse(text);
        value = j?.[0]?.result?.data?.json;
        error = j?.[0]?.error?.json?.message ?? j?.[0]?.error?.message;
      } catch {
        error = 'unparseable response';
      }
      const claimedId =
        value?.task?.id ?? value?.taskId ?? value?.id ?? value?.claimedTask?.id ?? null;
      const claimedTaskStatus = value?.task?.status ?? value?.claimedTask?.status ?? null;
      const link = value?.route ?? value?.link ?? value?.redirectTo ?? null;
      return {
        status: r.status,
        ok: r.status === 200 && !error,
        // The response's own verdict. NOT sufficient on its own to count a
        // claim — task.claimNextTask returns status:"claimed" even when it is
        // just re-affirming a task you already hold. The caller decides using
        // this together with the held-count delta and claimedTaskStatus.
        serverConfirmed: value?.status === 'claimed' && Boolean(claimedId),
        claimedId,
        claimedTaskStatus,
        link,
        error: error ?? null,
        raw: text.slice(0, 600),
      };
    },
    { base: TRPC, projectId, timeoutMs: CLAIM_TIMEOUT_MS },
  );
}

/** Stable identifier for a task object across polls. */
export function taskKey(task) {
  return String(task?.id ?? task?.taskId ?? task?.annotationTaskId ?? task?.uuid ?? JSON.stringify(task));
}

/** True if `k` is a real task uuid we can hand to task.claimTask. */
export function isTaskId(k) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(k));
}

/** Human label for a task object (fields vary; be defensive). */
export function taskLabel(task) {
  return (
    task?.title ??
    task?.name ??
    task?.taskName ??
    task?.displayName ??
    task?.summary ??
    taskKey(task)
  );
}
