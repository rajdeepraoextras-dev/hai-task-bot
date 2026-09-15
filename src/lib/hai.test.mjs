process.env.HAI_BOT_REQ_LIMIT = '0'; // never throttle the fake page
// Parsing tests for hai.mjs. The page.evaluate callbacks run here in Node with
// a stubbed global fetch, so the REAL extraction code is exercised against
// realistic tRPC payloads (the fake pages in the other suites hand-build the
// return value and never run this code).
import test from 'node:test';
import assert from 'node:assert/strict';
import { getClaimedCount, claimNextTask, getClaimableTasks, checkAuth } from './hai.mjs';

/** A fake Playwright page whose evaluate() actually runs the callback with a
 *  fetch stub routing by tRPC procedure name. */
function pageWithRoutes(routes) {
  return {
    async evaluate(fn, arg) {
      const real = globalThis.fetch;
      globalThis.fetch = async (url) => {
        const m = String(url).match(/\/trpc\/([^?]+)/);
        const proc = m ? m[1] : '';
        const spec = routes[proc];
        if (!spec) return new Response('[]', { status: 404 });
        const { status = 200, body = '[]' } = typeof spec === 'function' ? spec() : spec;
        return new Response(body, { status });
      };
      try {
        return await fn(arg);
      } finally {
        globalThis.fetch = real;
      }
    },
  };
}

const trpcOk = (json) => JSON.stringify([{ result: { data: { json } } }]);
const trpcErr = (message, httpStatus = 400) =>
  JSON.stringify([{ error: { json: { message, code: -32600, data: { httpStatus } } } }]);

// A real listClaimedTasksForFellow activeTasks element (keys from a live capture).
const REAL_ACTIVE_TASK = {
  id: '6548fb00-4a72-4695-aaea-0243cb8335c5',
  externalTaskId: null,
  templateVersionId: 'fd6ae193-d543-48c1-97be-5133babc3f16',
  createdAt: '2026-07-25T03:21:51.477Z',
  pipelineStageId: 'fe1fbfaa-8e9c-4dbb-af51-4792d73791b8',
  priority: 0,
  status: 'task_fix_in_progress',
  annotationProjectId: 'a1d39753-ae51-41df-8c86-2b7e73c6bd6b',
  buildStatus: 'failing',
  claimedBy: 'someone',
};

test('getClaimedCount: activeIds is the top-level task id from the real activeTasks[] shape', async () => {
  const page = pageWithRoutes({
    'task.listClaimedTasksForFellow': {
      body: trpcOk({ activeTasks: [REAL_ACTIVE_TASK], pastTasks: [], availableCategoryValues: {} }),
    },
  });
  const c = await getClaimedCount(page, 'a1d39753');
  assert.equal(c.status, 200);
  assert.equal(c.activeCount, 1);
  assert.deepEqual(c.activeIds, ['6548fb00-4a72-4695-aaea-0243cb8335c5']);
});

test('getClaimedCount: empty held list', async () => {
  const page = pageWithRoutes({
    'task.listClaimedTasksForFellow': { body: trpcOk({ activeTasks: [], pastTasks: [] }) },
  });
  const c = await getClaimedCount(page, 'p');
  assert.equal(c.activeCount, 0);
  assert.deepEqual(c.activeIds, []);
});

test('getClaimedCount: fails CLOSED (activeCount null) on a tRPC error envelope', async () => {
  const page = pageWithRoutes({
    'task.listClaimedTasksForFellow': { status: 200, body: trpcErr('boom', 500) },
  });
  const c = await getClaimedCount(page, 'p');
  assert.equal(c.activeCount, null);
});

test('getClaimedCount: fails CLOSED on a non-JSON body (Cloudflare / re-auth page)', async () => {
  const page = pageWithRoutes({
    'task.listClaimedTasksForFellow': { status: 200, body: '<html>Just a moment…</html>' },
  });
  const c = await getClaimedCount(page, 'p');
  assert.equal(c.activeCount, null);
});

test('getClaimedCount: id/count mismatch (an entry with no extractable id) fails CLOSED', async () => {
  const page = pageWithRoutes({
    'task.listClaimedTasksForFellow': {
      body: trpcOk({ activeTasks: [REAL_ACTIVE_TASK, { weird: 'no id here' }], pastTasks: [] }),
    },
  });
  const c = await getClaimedCount(page, 'p');
  assert.equal(c.activeCount, null, 'a shape we cannot fully parse must not report a partial id set');
});

test('claimNextTask: parses the real re-affirmation envelope {status:"claimed",task:{...}}', async () => {
  const page = pageWithRoutes({
    'task.claimNextTask': {
      body: trpcOk({
        status: 'claimed',
        task: { id: '6548fb00-4a72-4695-aaea-0243cb8335c5', status: 'task_fix_in_progress' },
      }),
    },
  });
  const r = await claimNextTask(page, 'p');
  assert.equal(r.ok, true);
  assert.equal(r.serverConfirmed, true);
  assert.equal(r.claimedId, '6548fb00-4a72-4695-aaea-0243cb8335c5');
  assert.equal(r.claimedTaskStatus, 'task_fix_in_progress');
});

test('claimNextTask: a tRPC error becomes ok:false with the message', async () => {
  const page = pageWithRoutes({
    'task.claimNextTask': { status: 200, body: trpcErr('no task available') },
  });
  const r = await claimNextTask(page, 'p');
  assert.equal(r.ok, false);
  assert.equal(r.serverConfirmed, false);
  assert.match(String(r.error), /no task available/);
});

test('getClaimableTasks: uses the list-call status and derives hasClaimable when the boolean call fails', async () => {
  const page = pageWithRoutes({
    'task.hasClaimableTaskForFellow': { status: 503, body: 'gateway timeout' },
    'task.getAllClaimableTasksForFellow': { status: 200, body: trpcOk({ tasks: [{ id: 'x' }] }) },
  });
  const r = await getClaimableTasks(page, 'p');
  assert.equal(r.status, 200, 'status comes from the list call, not the boolean call');
  assert.equal(r.hasClaimable, true, 'derived from the non-empty list');
  assert.equal(r.tasks.length, 1);
});

test('getClaimableTasks: list-call failure propagates a non-200 status', async () => {
  const page = pageWithRoutes({
    'task.hasClaimableTaskForFellow': { status: 200, body: trpcOk(true) },
    'task.getAllClaimableTasksForFellow': { status: 502, body: 'bad gateway' },
  });
  const r = await getClaimableTasks(page, 'p');
  assert.equal(r.status, 502);
});

// --- checkAuth: the URL is a hint, the API is the verdict -------------------
// A reused page is regularly between navigations, and treating "not on the
// portal" as proof of expiry made the watch loop skip whole poll cycles and
// alert on a session that was in fact live (2026-09-15).

/** A fake page that is parked at `url` and would answer getSelf with `spec`. */
function pageAt(url, spec = { status: 200, body: trpcOk({ id: 'me' }) }) {
  const p = pageWithRoutes({ 'profile.getSelf': spec });
  return { ...p, url: () => url };
}

test('checkAuth: mid-navigation about:blank is inconclusive, not expired', async () => {
  assert.equal(await checkAuth(pageAt('about:blank')), 'unknown');
});

test('checkAuth: off-portal host mid-cycle is inconclusive, not expired', async () => {
  assert.equal(await checkAuth(pageAt('https://accounts.google.com/signin')), 'unknown');
});

test('checkAuth: the login gateway IS expired once we just navigated to a real page', async () => {
  const opts = { afterNavigation: true };
  assert.equal(await checkAuth(pageAt('https://app.joinhandshake.com/access'), opts), 'expired');
  assert.equal(await checkAuth(pageAt('https://ai.joinhandshake.com/auth/login'), opts), 'expired');
});

test('checkAuth: on the portal, a good getSelf is ok regardless of afterNavigation', async () => {
  const url = 'https://ai.joinhandshake.com/fellow/projects';
  assert.equal(await checkAuth(pageAt(url)), 'ok');
  assert.equal(await checkAuth(pageAt(url), { afterNavigation: true }), 'ok');
});

test('checkAuth: a 401 from getSelf is still expired without any navigation', async () => {
  const page = pageAt('https://ai.joinhandshake.com/fellow/projects', {
    status: 401,
    body: trpcErr('UNAUTHORIZED', 401),
  });
  assert.equal(await checkAuth(page), 'expired');
});

test('checkAuth: a 5xx from getSelf stays unknown so the session is not declared dead', async () => {
  const page = pageAt('https://ai.joinhandshake.com/fellow/projects', {
    status: 503,
    body: 'gateway timeout',
  });
  assert.equal(await checkAuth(page), 'unknown');
});
