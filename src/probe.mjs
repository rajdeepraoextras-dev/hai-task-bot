// READ-ONLY diagnostic probe. Makes no mutations: every request is a GET.
// tRPC answers a GET on a mutation path with 405 "Unsupported GET-request to
// mutation procedure", and a GET on a path that does not exist with 404
// "No procedure found" — so GETs alone map the whole surface safely.
import { chromium } from 'playwright';
import fs from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

const ROOT = 'C:\\Users\\resod\\hai-task-bot';
const TRPC = 'https://ai.joinhandshake.com/api/trpc';
const PROJECT = 'a1d39753-ae51-41df-8c86-2b7e73c6bd6b';

const CANDIDATES = [
  // known-good baselines
  'task.getAllClaimableTasksForFellow',
  'task.listClaimedTasksForFellow',
  'task.hasClaimableTaskForFellow',
  'task.claimNextTask',
  'profile.getSelf',
  // does a targeted claim exist?
  'task.claimTask',
  'task.claimTaskById',
  'task.claimSpecificTask',
  'task.claimTaskForFellow',
  'task.assignTask',
  'task.assignTaskToFellow',
  'task.acceptTask',
  'task.reserveTask',
  'task.startTask',
  'task.claim',
  'task.take',
  'task.pickTask',
  'task.selectTask',
  // task lifecycle — what gets us out of the rework queue?
  'task.getTask',
  'task.getTaskById',
  'task.getTaskForFellow',
  'task.submitTask',
  'task.submitTaskForReview',
  'task.completeTask',
  'task.abandonTask',
  'task.releaseTask',
  'task.unclaimTask',
  'task.dropTask',
  'task.skipTask',
  // capacity / eligibility
  'task.getClaimLimitForFellow',
  'task.getFellowCapacity',
  'fellow.getSelf',
  'fellow.getCapacity',
  'annotationProject.getForFellow',
];

const q = (obj) => encodeURIComponent(JSON.stringify({ 0: { json: obj } }));

const run = async () => {
  const ctx = await chromium.launchPersistentContext(`${ROOT}\\data\\user-data-dir`, {
    headless: true,
  });
  const page = ctx.pages()[0] || (await ctx.newPage());
  await page.goto('https://ai.joinhandshake.com/fellow/projects', {
    waitUntil: 'domcontentloaded',
    timeout: 45000,
  });
  await page.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {});
  console.log('URL after load:', page.url());

  const out = {};

  // 1. FULL dump of what the fellow currently holds — the ground truth.
  out.claimed = await page.evaluate(
    async ({ base, input }) => {
      const r = await fetch(`${base}/task.listClaimedTasksForFellow?batch=1&input=${input}`, {
        credentials: 'include',
      });
      return { status: r.status, body: (await r.text()).slice(0, 60000) };
    },
    { base: TRPC, input: q({ annotationProjectId: PROJECT }) },
  );

  // 2. Current claimable list (shape matters even when empty).
  out.claimable = await page.evaluate(
    async ({ base, input }) => {
      const r = await fetch(`${base}/task.getAllClaimableTasksForFellow?batch=1&input=${input}`, {
        credentials: 'include',
      });
      return { status: r.status, body: (await r.text()).slice(0, 40000) };
    },
    { base: TRPC, input: q({ annotationProjectId: PROJECT }) },
  );

  // 3. Map the procedure surface with GETs only.
  out.surface = await page.evaluate(
    async ({ base, names, input }) => {
      const res = [];
      for (const n of names) {
        try {
          const r = await fetch(`${base}/${n}?batch=1&input=${input}`, { credentials: 'include' });
          const t = await r.text();
          let msg = '';
          try {
            const j = JSON.parse(t);
            msg = j?.[0]?.error?.json?.message ?? j?.[0]?.error?.message ?? '';
            if (!msg && j?.[0]?.result) msg = '<<OK query>>';
          } catch {
            msg = t.slice(0, 120);
          }
          res.push({ name: n, status: r.status, msg: String(msg).slice(0, 220) });
        } catch (e) {
          res.push({ name: n, status: 0, msg: String(e).slice(0, 120) });
        }
        await new Promise((s) => setTimeout(s, 1100)); // stay far under 60/min
      }
      return res;
    },
    { base: TRPC, names: CANDIDATES, input: q({ annotationProjectId: PROJECT }) },
  );

  await fs.writeFile(process.argv[2], JSON.stringify(out, null, 2));
  console.log('wrote', process.argv[2]);
  await ctx.close();
};

// Only run when invoked as a script. Importing this module must not start the
// process's real work: importing watch.mjs once launched a second bot, and
// importing skip-task.mjs killed the test runner via its usage/exit path.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  run().catch((e) => {
    console.error('PROBE FAILED', e);
    process.exit(1);
  });
}
