// Noticing that you have been put on a project.
//
// Every claim endpoint is scoped to an annotationProjectId that comes from
// config.json, so the bot can only ever see projects it was told about. On
// 2026-09-25 Dynamo was paused and the portal's own page read "No current
// projects", and nothing in the bot could tell the difference between "no
// tasks today" and "you are not on anything any more".
import test from 'node:test';
import assert from 'node:assert/strict';

import os from 'node:os';
import path from 'node:path';
import { mkdtemp, readFile } from 'node:fs/promises';
const dir = await mkdtemp(path.join(os.tmpdir(), 'projwatch-'));
process.env.HAI_BOT_DATA_DIR = dir;

const { harvestProjects, noteProjects, projectsSnapshot, loadProjects, saveProjects, WATCH_EVERY_MS } =
  await import('./projects-watch.mjs');

const DYNAMO = 'a1d39753-ae51-41df-8c86-2b7e73c6bd6b';
const OTHER = 'b2e4a871-1c3d-4f2a-9b8e-7d6c5a4b3e21';
const NOW = 1_700_000_000_000;

test('it finds a project in an arbitrarily shaped tRPC response', () => {
  // The endpoint is unknown, so the search is shape-based: a uuid id next to a
  // short human name, at any depth. A guessed key path would return nothing
  // the day the response changed.
  const body = [
    { result: { data: { json: { projects: [{ id: DYNAMO, name: 'Project Dynamo', extra: 1 }] } } } },
  ];
  const got = harvestProjects(body);
  assert.equal(got.get(DYNAMO), 'Project Dynamo');
});

test('it survives payloads with no projects in them at all', () => {
  // The one call actually captured from that page was listProfilePayments.
  const body = [{ result: { data: { json: { payments: [{ amount: 300, currency: 'USD' }] } } } }];
  assert.equal(harvestProjects(body).size, 0);
});

test('a task is not mistaken for a project', () => {
  // Tasks carry uuids too. A project name is short; a task title is a sentence.
  const body = {
    tasks: [{ id: OTHER, title: 'Fix the flaky concurrency test in the storage layer and add coverage for it' }],
  };
  assert.equal(harvestProjects(body).size, 0, 'a sentence-length title is not a project name');
});

test('junk does not throw, and depth is bounded', () => {
  assert.doesNotThrow(() => harvestProjects(null));
  assert.doesNotThrow(() => harvestProjects('nope'));
  assert.doesNotThrow(() => harvestProjects({ a: { b: { c: { d: { e: { f: {} } } } } } }));
  let deep = { id: DYNAMO, name: 'Deep' };
  for (let i = 0; i < 40; i++) deep = { nest: deep };
  assert.doesNotThrow(() => harvestProjects(deep));
});

test('THE case: a project appearing is reported as new', () => {
  const st = {};
  const fresh = noteProjects(st, { projects: [{ id: DYNAMO, name: 'Project Dynamo' }] }, NOW);
  assert.equal(fresh.length, 1);
  assert.equal(fresh[0].id, DYNAMO);
});

test('but only once — a steady project must not re-alert every sweep', () => {
  // Sweeping every 15 minutes forever, an alert per sweep would be muted
  // within a day and the real one missed with it.
  const st = {};
  noteProjects(st, { projects: [{ id: DYNAMO, name: 'Project Dynamo' }] }, NOW);
  const second = noteProjects(st, { projects: [{ id: DYNAMO, name: 'Project Dynamo' }] }, NOW + WATCH_EVERY_MS);
  assert.deepEqual(second, [], 'already-known projects are not new');
});

test('a second project alongside the first IS new', () => {
  const st = {};
  noteProjects(st, { projects: [{ id: DYNAMO, name: 'Project Dynamo' }] }, NOW);
  const fresh = noteProjects(
    st,
    { projects: [{ id: DYNAMO, name: 'Project Dynamo' }, { id: OTHER, name: 'Project Atlas' }] },
    NOW + 60_000,
  );
  assert.equal(fresh.length, 1);
  assert.equal(fresh[0].name, 'Project Atlas');
});

test('a project vanishing does not re-alert when it comes back', () => {
  // Dynamo paused and disappeared from the page. When it returns that is not a
  // NEW project, and treating it as one would fire a false alarm.
  const st = {};
  noteProjects(st, { projects: [{ id: DYNAMO, name: 'Project Dynamo' }] }, NOW);
  noteProjects(st, { projects: [] }, NOW + 60_000);
  const back = noteProjects(st, { projects: [{ id: DYNAMO, name: 'Project Dynamo' }] }, NOW + 120_000);
  assert.deepEqual(back, [], 'a returning project is not a new one');
});

test('an empty sweep is recorded, so "swept and found nothing" is distinguishable', () => {
  // "No current projects" is a real answer and must be visible as one, not
  // look like the sweep never ran.
  const st = {};
  noteProjects(st, { projects: [] }, NOW);
  const snap = projectsSnapshot(st, [DYNAMO], NOW);
  assert.equal(snap.count, 0);
  assert.equal(snap.sweptAgoSec, 0);
});

test('the snapshot marks which projects are actually configured', () => {
  const st = {};
  noteProjects(st, { projects: [{ id: DYNAMO, name: 'Project Dynamo' }, { id: OTHER, name: 'Atlas' }] }, NOW);
  const snap = projectsSnapshot(st, [DYNAMO], NOW);
  const byId = Object.fromEntries(snap.projects.map((p) => [p.id, p]));
  assert.equal(byId[DYNAMO].configured, true);
  assert.equal(byId[OTHER].configured, false, 'a project the bot is NOT claiming on must be visible as such');
});

test('state survives a restart, so a known project stays known', () => {
  const st = {};
  noteProjects(st, { projects: [{ id: DYNAMO, name: 'Project Dynamo' }] }, NOW);
  const roundTripped = JSON.parse(JSON.stringify(st));
  assert.deepEqual(
    noteProjects(roundTripped, { projects: [{ id: DYNAMO, name: 'Project Dynamo' }] }, NOW + 1000),
    [],
    'a restart must not re-alert for every project already on the account',
  );
});

test('THE bug: the list persists in its own file, not state.json', async () => {
  // The first version folded this into state.json and lost every write. The
  // poll loop holds state in memory for a whole cycle and saves its own copy,
  // so a load-modify-save from the sweep timer is clobbered moments later.
  // knownProjects never persisted, and the same six projects would have
  // re-alerted every 15 minutes until the alert was muted.
  const store = await loadProjects();
  assert.deepEqual(store.known, {}, 'a fresh install knows nothing');

  noteProjects(store, { projects: [{ id: DYNAMO, name: 'Project Dynamo' }] }, NOW);
  await saveProjects(store);

  const reloaded = await loadProjects();
  assert.equal(reloaded.known[DYNAMO]?.name, 'Project Dynamo', 'it must survive a reload');
  assert.deepEqual(
    noteProjects(reloaded, { projects: [{ id: DYNAMO, name: 'Project Dynamo' }] }, NOW + WATCH_EVERY_MS),
    [],
    'and therefore must NOT re-alert on the next sweep',
  );
});

test('the sweep never writes to state.json', async () => {
  // Wiring: the whole point of the dedicated file is that this timer and the
  // poll loop never write the same file.
  const { readFile: rf } = await import('node:fs/promises');
  const src = await rf(new URL('../watch.mjs', import.meta.url), 'utf8');
  const sweep = src.slice(src.indexOf('const sweepProjects'), src.indexOf('sweepProjects().catch'));
  assert.match(sweep, /await loadProjects\(\)/, 'it loads its own store');
  assert.match(sweep, /await saveProjects\(store\)/, 'and saves its own store');
  assert.doesNotMatch(sweep, /saveState\(/, 'it must never write state.json');
});

test('response bodies are read BEFORE the page closes', async () => {
  // The bug: page.on('response', async ...) fires when headers arrive, so the
  // handler was still reading the body when the finally-block closed the page,
  // and a closed page aborts the read. The first sweep found six projects and
  // the very next one found none, purely from that race.
  const { readFile: rf } = await import('node:fs/promises');
  const src = await rf(new URL('./projects-watch.mjs', import.meta.url), 'utf8');

  assert.doesNotMatch(
    src,
    /page\.on\('response', async /,
    'the handler must NOT be async — its body read would outlive the page',
  );
  assert.match(src, /pending\.push\(/, 'body reads are collected');
  assert.match(src, /await Promise\.allSettled\(pending\)/, 'and awaited before the page closes');

  // And the await must come before the close, not after.
  assert.ok(
    src.indexOf('Promise.allSettled(pending)') < src.indexOf('page?.close()'),
    'the awaited reads must precede the close',
  );
});

test('the sweep is wired in, on its own page and timer', async () => {
  // It must not borrow the poll loop's page: page.evaluate is how every API
  // call is made, and navigating that page out from under a poll breaks it.
  const { readFile } = await import('node:fs/promises');
  const src = await readFile(new URL('../watch.mjs', import.meta.url), 'utf8');
  assert.match(src, /^\s*const res = await discoverProjects\(context\);$/m, 'it takes the CONTEXT, not the page');
  assert.match(src, /setInterval\(\(\) => \{ sweepProjects\(\)/, 'and runs on its own timer');
  assert.match(src, /loudClaimAlert\(/, 'a new project raises the loud alert');

  const mod = await readFile(new URL('./projects-watch.mjs', import.meta.url), 'utf8');
  assert.match(mod, /context\.newPage\(\)/, 'discovery opens its own page');
  assert.match(mod, /page\?\.close\(\)/, 'and always closes it, or pages leak every 15 min');
});
