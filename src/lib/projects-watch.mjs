// Watch the portal for projects this fellow is actually on.
//
// Every claim endpoint takes an annotationProjectId, so the bot can only ever
// see projects named in config.json. On 2026-09-25 Dynamo was paused and the
// portal's own projects page read "No current projects" - and the bot had no
// way to know whether work had appeared somewhere else, because nothing in it
// ever asks "what am I on?".
//
// Two things make that awkward:
//
//   1. The endpoint is unknown. The projects page may fetch its list over tRPC
//      or render it server-side; a capture of that page showed only
//      fellow.listProfilePayments. So this does not guess an endpoint name. It
//      opens the page, records every tRPC response it makes, and looks for a
//      project-shaped payload in any of them - and falls back to reading the
//      rendered DOM when none is found. Whatever works, works, and the endpoint
//      it finds is logged so it can be called directly later.
//
//   2. The poll loop owns the page. page.evaluate is how every API call is
//      made, so navigating that page out from under a poll would break it.
//      This uses its own page in the same context, on its own timer.
import { readFile, writeFile, rename } from 'node:fs/promises';
import { join } from 'node:path';
import { DATA_DIR } from './paths.mjs';
import { log } from './log.mjs';

const PROJECTS_URL = 'https://ai.joinhandshake.com/fellow/projects';

// Its OWN file, deliberately not state.json.
//
// The first version folded this into state and lost every write. The poll loop
// holds state in memory for the whole cycle and saves its own copy; the sweep
// runs on a separate timer, so load-modify-save from the sweep is clobbered by
// the next poll save moments later. knownProjects simply never persisted,
// which would have re-alerted for the same six projects every 15 minutes -
// muted inside a day, and the real alert lost with it.
const PROJECTS_PATH = join(DATA_DIR, 'projects.json');

// Cheap enough to leave running forever: four page loads an hour, on a page
// nothing else is using. An invite is not a race - noticing inside a quarter of
// an hour is entirely soon enough.
export const WATCH_EVERY_MS = 15 * 60 * 1000;
const NAV_TIMEOUT_MS = 45_000;
const SETTLE_MS = 6_000;
// The project list can land after networkidle; a short extra wait costs
// nothing on a timer that runs four times an hour.
const AFTER_IDLE_MS = 2_500;

/** A uuid, the shape every project id in this portal has. */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Walk an arbitrary JSON value and pull out anything that looks like a project:
 * a uuid id next to a human name. Deliberately shape-based rather than
 * key-path based, because the response shape is not known and a guessed path
 * would silently return nothing the day it changed.
 */
export function harvestProjects(value, out = new Map(), depth = 0) {
  if (!value || typeof value !== 'object' || depth > 8) return out;
  if (Array.isArray(value)) {
    for (const v of value) harvestProjects(v, out, depth + 1);
    return out;
  }
  const id = value.id ?? value.annotationProjectId ?? value.projectId;
  const name = value.name ?? value.title ?? value.displayName;
  if (typeof id === 'string' && UUID_RE.test(id) && typeof name === 'string' && name.trim()) {
    // Tasks also carry a uuid and sometimes a title. A project name is short
    // and a task title is a sentence; this is a heuristic and it is allowed to
    // over-collect, because the caller only alerts on ids it has never seen.
    if (name.length <= 60) out.set(id, name.trim());
  }
  for (const v of Object.values(value)) harvestProjects(v, out, depth + 1);
  return out;
}

/**
 * Load the projects page and report what the fellow is on.
 *
 * Never throws: this runs on a timer beside a live claim loop and a failure
 * here must be a logged non-event, not something that takes the bot down.
 *
 * @returns {Promise<{ok:boolean, projects:Array<{id:string,name:string}>, via:string, endpoints:string[], error?:string}>}
 */
export async function discoverProjects(context) {
  let page;
  const endpoints = [];
  const found = new Map();
  try {
    page = await context.newPage();

    // Body reads are collected as promises rather than awaited inside the
    // handler. Playwright fires 'response' as soon as the headers arrive, so an
    // `async` handler is still reading the body when the page closes - and a
    // closed page aborts the read. The first sweep found six projects and the
    // second found none, purely because of that race.
    const pending = [];
    page.on('response', (res) => {
      const url = res.url();
      if (!/\/api\/trpc\//.test(url)) return;
      // Remember the procedure names so the endpoint can be called directly
      // once we know which one carries the list.
      const proc = decodeURIComponent(url.split('/api/trpc/')[1] || '').split('?')[0];
      if (proc && !endpoints.includes(proc)) endpoints.push(proc);
      pending.push(
        res
          .json()
          .then((body) => harvestProjects(body, found))
          .catch(() => {}),
      );
    });

    await page.goto(PROJECTS_URL, { waitUntil: 'domcontentloaded', timeout: NAV_TIMEOUT_MS });
    await page.waitForLoadState('networkidle', { timeout: SETTLE_MS }).catch(() => {});
    // The list may arrive after networkidle settles, and on a warm load the SPA
    // may not refetch at all - so give it a moment either way.
    await page.waitForTimeout(AFTER_IDLE_MS).catch(() => {});
    // Every body read must finish BEFORE the page closes.
    await Promise.allSettled(pending);

    if (found.size) {
      return { ok: true, projects: [...found].map(([id, name]) => ({ id, name })), via: 'trpc', endpoints };
    }

    // Nothing project-shaped came over the wire, so the list is server-rendered
    // (or there genuinely is none). Read the links the page drew instead: a
    // project tile links to /fellow/<uuid>/tasks.
    const fromDom = await page
      .evaluate(() => {
        const seen = {};
        for (const a of document.querySelectorAll('a[href]')) {
          const m = /\/fellow\/([0-9a-f-]{36})(?:\/|$)/i.exec(a.getAttribute('href') || '');
          if (m) seen[m[1]] = (a.textContent || '').trim().slice(0, 60) || m[1].slice(0, 8);
        }
        return seen;
      })
      .catch(() => ({}));

    const projects = Object.entries(fromDom).map(([id, name]) => ({ id, name }));
    return { ok: true, projects, via: projects.length ? 'dom' : 'none', endpoints };
  } catch (e) {
    return { ok: false, projects: [], via: 'error', endpoints, error: String(e?.message || e).slice(0, 200) };
  } finally {
    await page?.close().catch(() => {});
  }
}

/**
 * Fold a discovery result into state and report what is NEW.
 *
 * "New" means an id never seen before, not merely one missing from config -
 * otherwise every sweep would re-alert for the same project forever.
 */
export function noteProjects(store, result, nowMs = Date.now()) {
  store.known = store.known || {};
  const fresh = [];
  for (const p of result.projects || []) {
    if (!store.known[p.id]) {
      store.known[p.id] = { name: p.name, firstSeen: nowMs };
      fresh.push(p);
    } else if (p.name && store.known[p.id].name !== p.name) {
      store.known[p.id].name = p.name;
    }
  }
  store.sweptAt = nowMs;
  store.count = (result.projects || []).length;
  return fresh;
}

/** Never throws: a missing or corrupt file is simply "nothing known yet". */
export async function loadProjects() {
  try {
    const o = JSON.parse(await readFile(PROJECTS_PATH, 'utf8'));
    return o && typeof o === 'object' ? { known: o.known || {}, sweptAt: o.sweptAt || 0, count: o.count ?? null } : { known: {} };
  } catch {
    return { known: {} };
  }
}

/** Temp file then rename, so a reader never sees a half-written list. */
export async function saveProjects(store) {
  try {
    const tmp = PROJECTS_PATH + '.tmp';
    await writeFile(tmp, JSON.stringify(store, null, 2) + '\n');
    await rename(tmp, PROJECTS_PATH);
  } catch (e) {
    log(`projects: could not persist the project list (${String(e?.message || e).slice(0, 120)})`);
  }
}

/** What the dashboard shows. */
export function projectsSnapshot(store, configuredIds = [], nowMs = Date.now()) {
  const known = store?.known || {};
  const cfg = new Set(configuredIds);
  return {
    sweptAt: store?.sweptAt || null,
    sweptAgoSec: store?.sweptAt ? Math.round((nowMs - store.sweptAt) / 1000) : null,
    count: store?.count ?? null,
    projects: Object.entries(known).map(([id, v]) => ({
      id,
      name: v.name,
      firstSeen: v.firstSeen,
      configured: cfg.has(id),
    })),
  };
}
