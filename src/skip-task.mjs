// Release ONE task back to the pool via task.skipTask({taskId}).
//
// This is the portal's own "Skip task" action (it appears in every held task's
// additionalActions). There is no separate "unclaim" procedure: skipTask is it.
//
// Deliberately a manual, one-task-at-a-time tool, never wired into the poll
// loop: it is irreversible, the task goes straight back to a pool where tasks
// are taken within seconds, and it may count against fellow metrics in ways the
// API does not expose.
//
//   node src/skip-task.mjs <taskId>
//
// Reads the held list before and after so the effect is verified, not assumed.
import { chromium } from 'playwright';
import { pathToFileURL } from 'node:url';

const ROOT = 'C:\\Users\\resod\\hai-task-bot';
const TRPC = 'https://ai.joinhandshake.com/api/trpc';
const PROJECT = 'a1d39753-ae51-41df-8c86-2b7e73c6bd6b';

const TASK_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const run = async () => {
  // Validated inside run(), not at module scope: a top-level exit fires on mere
  // import, which took the test runner down with it.
  const taskId = process.argv[2];
  if (!TASK_ID_RE.test(String(taskId))) {
    console.error('usage: node src/skip-task.mjs <task-uuid>');
    process.exit(1);
  }
  const ctx = await chromium.launchPersistentContext(`${ROOT}\\data\\user-data-dir`, { headless: true });
  const page = ctx.pages()[0] || (await ctx.newPage());
  await page.goto(`https://ai.joinhandshake.com/fellow/${PROJECT}/tasks`, {
    waitUntil: 'domcontentloaded',
    timeout: 45000,
  });
  await page.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {});

  const out = await page.evaluate(
    async ({ base, project, taskId }) => {
      const q = (o) => encodeURIComponent(JSON.stringify({ 0: { json: o } }));
      const held = async () => {
        const r = await fetch(`${base}/task.listClaimedTasksForFellow?batch=1&input=${q({ annotationProjectId: project })}`, {
          credentials: 'include',
        });
        const d = JSON.parse(await r.text())[0]?.result?.data?.json;
        return (d?.activeTasks || []).map((t) => ({
          id: t.id,
          status: t.status,
          build: t.buildStatus,
          canSkip: Boolean(t.additionalActions?.skip),
        }));
      };

      const before = await held();
      const target = before.find((t) => t.id === taskId);
      if (!target) {
        // Say WHERE it went, not just that it is absent: a task that already
        // left the active list has been submitted or reassigned, and skipping
        // is neither possible nor wanted.
        const r = await fetch(`${base}/task.listClaimedTasksForFellow?batch=1&input=${q({ annotationProjectId: project })}`, {
          credentials: 'include',
        });
        const d = JSON.parse(await r.text())[0]?.result?.data?.json;
        const past = (d?.pastTasks || []).find((t) => t.id === taskId);
        return {
          before,
          aborted: 'that task is not in your active list — nothing to skip',
          past: past ? { id: past.id, status: past.status, build: past.buildStatus, updatedAt: past.updatedAt, action: past.action?.type } : null,
        };
      }

      const r = await fetch(`${base}/task.skipTask?batch=1`, {
        method: 'POST',
        credentials: 'include',
        headers: { 'content-type': 'application/json', 'x-trpc-source': 'hai-task-bot' },
        body: JSON.stringify({ 0: { json: { taskId } } }),
      });
      const text = await r.text();
      await new Promise((s) => setTimeout(s, 1200)); // let the write settle
      const after = await held();

      return { before, target, status: r.status, body: text.slice(0, 600), after };
    },
    { base: TRPC, project: PROJECT, taskId },
  );

  if (out.aborted) {
    console.log('ABORTED:', out.aborted);
    console.log('currently held:', out.before.map((t) => `${t.id.slice(0, 8)} ${t.status}`).join(', ') || '(none)');
    if (out.past) {
      console.log('found in PAST tasks:', out.past.id.slice(0, 8), '| status', out.past.status,
        '| build', out.past.build, '| updated', out.past.updatedAt, '| offered action:', out.past.action);
    } else {
      console.log('not in past tasks either — it is no longer associated with your account at all');
    }
  } else {
    console.log('target      :', out.target.id.slice(0, 8), out.target.status, '| build', out.target.build, '| skippable', out.target.canSkip);
    console.log('HTTP        :', out.status);
    console.log('response    :', out.body);
    console.log('held before :', out.before.length, '->', out.before.map((t) => t.id.slice(0, 8)).join(' '));
    console.log('held after  :', out.after.length, '->', out.after.map((t) => t.id.slice(0, 8)).join(' '));
    const gone = !out.after.some((t) => t.id === out.target.id);
    console.log(gone ? 'RESULT      : released — the task left your active list' : 'RESULT      : STILL HELD — the skip did not take');
  }

  await ctx.close();
};

// Only run when invoked as a script. Importing this module must not start the
// process's real work: importing watch.mjs once launched a second bot, and
// importing skip-task.mjs killed the test runner via its usage/exit path.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  run().catch((e) => {
    console.error('skip failed', e);
    process.exit(1);
  });
}
