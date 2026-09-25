// Actually RUN the dashboard's paint code against a realistic payload.
//
// Everything else that tests this page only asserts the HTML string contains
// certain element ids, and a parse check that it is syntactically valid. Both
// passed while the live dashboard was throwing a TypeError on every tick:
// `hrs` is the activeHours string ('always'), and a rename left one call site
// doing `hrs.map(...)`. tick() is driven by setInterval with no .catch(), so
// every tick died at the same line and every panel below the rhythm bars sat
// on its placeholder forever - the latency and throttle panels among them,
// which are the ones that speak to the actual claim-speed problem.
//
// A syntax check cannot catch that. Only execution can.
import test from 'node:test';
import assert from 'node:assert/strict';

const { renderPage } = await import('./dashboard-page.mjs');

/** The smallest DOM that lets the page's own code run. */
function harness() {
  const els = new Map();
  const make = (id) => ({
    id,
    innerHTML: '',
    textContent: '',
    value: '',
    checked: false,
    style: {},
    dataset: {},
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    setAttribute() {},
    getAttribute: () => null,
    addEventListener() {},
    appendChild() {},
    focus() {},
    querySelectorAll: () => [],
  });
  const doc = {
    getElementById(id) {
      if (!els.has(id)) els.set(id, make(id));
      return els.get(id);
    },
    querySelectorAll: () => [],
    addEventListener() {},
    createElement: () => make('x'),
    body: make('body'),
    hidden: false,
  };
  return { doc, els };
}

/** A payload with every field the page consumes, shaped like the real one. */
function payload(now) {
  const PID = 'a1d39753-ae51-41df-8c86-2b7e73c6bd6b';
  return {
    now,
    ok: true,
    alive: true,
    uptimeSec: 3600,
    startedAt: now - 3_600_000,
    lastPollAt: now - 1000,
    lastPollAgoSec: 1,
    lastHeartbeatAt: now - 7_200_000,
    logSizeBytes: 4_400_000,
    sessionExpiredAlert: false,
    stateLoadFailed: false,
    pause: { paused: false },
    lock: { pid: 1234, ageSec: 1 },
    events: [{ ts: new Date(now).toISOString(), kind: 'poll', text: 'poll {}' }],
    lastPollSummary: {},
    config: {
      pollIntervalSeconds: 2,
      taskDeadlineHours: 24,
      projects: [{ id: PID, name: 'Project Dynamo' }],
      // null is the real configured value, and it is what made `hrs` a string.
      autoClaim: {
        enabled: true, dryRun: false, volleySize: 6, maxClaimsPerDay: 0,
        maxConcurrentClaimed: 0, allowancePer24h: 10, minSecondsBetweenClaims: 1,
        activeHours: null, strikePolling: true,
      },
    },
    claims: {},
    claimWindow: {
      reworkHeld: 0, used: 5, cap: 10, believedCap: 10, observedMax24h: 17,
      capConfirmed: false, lastRefusedAt: null, atCap: false, held: 0,
      concurrentCap: null, atConcurrentCap: false,
      nextSlotAt: now + 3_600_000, nextSlotInSec: 3600,
      localDailyCap: null, localConcurrentCap: null,
    },
    schedule: {
      locked: true, summary: 'every 10m', periodMin: 10, phaseSec: 8,
      spreadSec: 3, samples: 60, inliers: 45,
      nextDropAt: now + 120_000, nextDropInSec: 120, observed: [],
    },
    health: {
      polls: 1400, errors: 8, rateLimited: 0, claims: 0, restarts: 0, notifies: 2,
      medianPollGapSec: 2, windowLabel: 'last hour',
      budget: { used: 30, limit: 52, pollLimit: 46 },
    },
    latency: { listP50: 520, listP95: 803, listMax: 993, claimP50: 461, claimMax: 700, samples: 10 },
    tuning: { cooldownUntil: 0, throttleBackoffMs: 0, volleyCapAdaptive: null, knownTakenIds: 3, cooldownSecLeft: 0 },
    race: { volleys: 9, posts: 28, won: 0, lost: 25, throttledVolleys: 2, winRate: 0, lastWinAt: null, since: now - 86_400_000 },
    census: { total: 12, recycled: 2, recycledPct: 16.7, since: now - 7_200_000, medianReturnMs: 600_000, top: [{ id: 'abc12345-0000-4000-8000-000000000000', visits: 3, title: 'a task', first: now - 7_200_000, last: now - 600_000, ageSec: 600 }] },
    rhythm: {
      total: 52, big: 6, bigPairs: 11, bigHits: 2, bigRatio: 8.4, since: now - 190_000_000,
      byHour: Array.from({ length: 24 }, (_, i) => ({ drops: i % 3, tasks: i * 2, big: i === 23 ? 1 : 0 })),
      slots: [{ at: now - 86_400_000, n: 40, hhmm: '23:40' }],
    },
    forecast: {
      expected: 64, lo: 41, hi: 88, hoursLeft: 4.6, daysObserved: 1,
      minSamplesPerHour: 2, confidence: 'guess', appearedToday: 178, dropsToday: 32,
      bigToday: 3, claimedToday: 4, capturePct: 2.2, lastDropAt: now - 7_800_000, sinceLastDropSec: 7800,
    },
    runtime: {
      at: now, tier: 'strike', gapMs: 400, msToDrop: -1200,
      alert: { gapMs: 1500, why: 'nightly big release', centre: 1095, delta: 3 },
      hot: false,
      strikes: { spent: 1, max: 2, off: false },
      hotStrikes: { spent: 0, max: 2, off: false },
      lastStrikeVerdict: 'rework-would-trap', lastStrikeAt: now - 5000,
      ageSec: 0, lastStrikeAgoSec: 5, blindCooldownSec: 0, blindOkAt: null,
    },
    ciKnown: {},
    ciTracked: [],
    projects: {
      'Project Dynamo': {
        id: PID, name: 'Project Dynamo', hasClaimable: false, tasksListed: 0,
        newTaskCount: 0, lastCheckedAt: now - 1000, lastCheckedAgoSec: 1,
        lastNotifyAt: null, lastHeldNagAt: null,
        lastClaimVerdict: { verdict: 'lost-race', at: now - 60_000 },
        availability: { lastAvailableAt: now - 7_800_000, lastAvailableAgoSec: 7800, open: null, windows24h: 35, uptimePct24h: 0.1, windows: [{ start: now - 7_800_000, end: now - 7_797_000, peak: 3, durationMs: 3000, claims: 0 }] },
        held: { count: 0, at: now, ageSec: 1, tasks: [], reworkCount: 0, freeSlots: null },
      },
    },
  };
}

/** Run the page's inline script in the harness and return its scope. */
/**
 * @param {(p:object)=>object} [xform] reshape the status payload for a case
 * @param {(url:string, dflt:Function)=>any} [net] intercept fetch entirely
 */
function runPage(mode, xform, net) {
  const page = renderPage({ mode });
  const js = page.slice(page.lastIndexOf('<script>') + 8, page.lastIndexOf('</script>'));
  const { doc, els } = harness();

  const calls = [];
  const respond = async (url) => {
    const now = Date.UTC(2026, 8, 21, 14, 0);
    const status = xform ? xform(payload(now)) : payload(now);
    // The static page resolves its API base from endpoint.json before it can
    // fetch anything else. Returning the status payload here (the old
    // behaviour) left API empty.
    const body = String(url).includes('endpoint.json')
      ? { url: 'https://tunnel.example' }
      : String(url).includes('/api/logs')
        ? { lines: [] }
        : status;
    return { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) };
  };
  const fakeFetch = async (url) => {
    calls.push(String(url));
    return net ? net(String(url), respond) : respond(url);
  };

  const scope = {
    document: doc,
    // The page reads `const STATIC = !!window.HAI_STATIC`. Without this the
    // static mode was never actually exercised - the ['served','static'] loop
    // ran the served path twice, and the whole endpoint-resolution path (the
    // one that breaks on a tunnel rotation) had no coverage at all.
    window: {
      addEventListener() {},
      location: { hash: '', pathname: '/', search: '' },
      HAI_STATIC: mode === 'static',
    },
    location: { hash: '', pathname: '/', search: '' },
    history: { replaceState() {} },
    localStorage: { getItem: () => 'tok', setItem() {}, removeItem() {} },
    fetch: fakeFetch,
    setInterval: () => 0,
    clearInterval() {},
    setTimeout: (fn) => { /* do not defer in tests */ return 0; },
    clearTimeout() {},
    navigator: { clipboard: { writeText: async () => {} } },
    console,
    Date,
    Math,
    JSON,
    Number,
    String,
    Object,
    Array,
    isNaN,
    parseInt,
    parseFloat,
    encodeURIComponent,
    decodeURIComponent,
    Response,
  };

  const names = Object.keys(scope);
  // Expose tick() so the test can drive a render directly.
  const fn = new Function(...names, js + '\n;return { tick: typeof tick === "function" ? tick : null };');
  const out = fn(...names.map((n) => scope[n]));
  return { ...out, els, calls };
}

for (const mode of ['served', 'static']) {
  test(`the ${mode} page paints a full status without throwing`, async () => {
    const { tick, els } = runPage(mode);
    assert.ok(tick, 'tick() must exist; the page is driven by it');

    // This is the whole point: a TypeError here is what shipped.
    await tick();

    // Panels below the rhythm bars are the ones a mid-render throw kills.
    for (const id of ['latency', 'tuning', 'race', 'fc', 'pool', 'rhythm', 'health', 'cfg', 'sched', 'allow']) {
      const el = els.get(id);
      assert.ok(el, `#${id} was never touched — the render stopped before reaching it`);
      assert.ok(
        String(el.innerHTML).length > 0,
        `#${id} rendered empty — the paint threw before filling it`,
      );
    }
  });
}

test('a second tick is also clean, so nothing depends on first-run state', async () => {
  const { tick } = runPage('served');
  await tick();
  await tick();
});

test('a rotated tunnel is recovered without a hard refresh', async () => {
  // The real failure, seen on 2026-09-21: the tunnel URL changes on every
  // restart, and GitHub's CDN served the previous endpoint.json for about a
  // minute afterwards. The page resolved that stale URL successfully - which
  // set apiReady - then every status fetch hit a dead tunnel. Nothing ever
  // re-resolved, so the dashboard sat on "connecting" with every panel empty
  // until the user hard-refreshed.
  const DEAD = 'https://old-tunnel.example';
  const LIVE = 'https://new-tunnel.example';
  let served = DEAD; // what endpoint.json currently advertises

  const net = (url, respond) => {
    if (url.includes('endpoint.json')) {
      return { ok: true, status: 200, json: async () => ({ url: served }), text: async () => '' };
    }
    // No published snapshot in this case, so the rotation path is tested on its
    // own rather than being masked by the status.json fallback.
    if (url.includes('status.json')) return { ok: false, status: 404, json: async () => ({}), text: async () => '' };
    if (url.startsWith(DEAD)) throw new TypeError('Failed to fetch'); // 530, tunnel gone
    return respond(url);
  };

  const { tick, els, calls } = runPage('static', undefined, net);
  await tick(); // resolves DEAD, status throws
  assert.equal(String(els.get('pilltxt').textContent), 'unreachable', 'first tick correctly reports it');

  // The CDN catches up; the page must notice on its own.
  served = LIVE;
  await tick();

  assert.equal(
    String(els.get('pilltxt').textContent),
    'running',
    'the page must re-read endpoint.json after a transport failure and recover on its own',
  );
  assert.ok(
    calls.some((u) => u.startsWith(LIVE + '/api/status')),
    'it must actually call the new tunnel',
  );
  assert.ok(
    calls.filter((u) => u.includes('endpoint.json')).length >= 2,
    'endpoint.json must be re-read, not resolved once and trusted forever',
  );
});

test('a dead tunnel falls back to the published snapshot instead of going blank', async () => {
  // The tunnel is the least reliable part of the system: over one run it
  // flapped 22 times that self-rescued before the recycle threshold and 11
  // that recycled, and while flapping roughly one request in five hangs
  // outright. The user saw a completely blank dashboard while the bot was
  // polling normally at 28/min. Stale data beats no data.
  const DEAD = 'https://dead-tunnel.example';
  let snapshotAsked = 0;
  const net = (url, respond) => {
    if (url.includes('endpoint.json')) {
      return { ok: true, status: 200, json: async () => ({ url: DEAD }), text: async () => '' };
    }
    if (url.includes('status.json')) {
      snapshotAsked += 1;
      const now = Date.UTC(2026, 8, 21, 14, 0);
      return {
        ok: true,
        status: 200,
        json: async () => ({ ...payload(now), publishedAt: new Date(now - 45_000).toISOString() }),
        text: async () => '',
      };
    }
    throw new TypeError('Failed to fetch'); // the tunnel answers nothing at all
  };

  const { tick, els } = runPage('static', undefined, net);
  await tick();

  assert.ok(snapshotAsked > 0, 'it must actually ask for the published snapshot');
  assert.ok(String(els.get('race').innerHTML).length > 0, 'panels must render from the snapshot');
  // And it must NOT claim to be live.
  const txt = String(els.get('pilltxt').textContent);
  assert.match(txt, /snapshot/i, `expected the header to say snapshot, got "${txt}"`);
  assert.doesNotMatch(txt, /^running$/, 'a snapshot must never read as a live connection');
});

test('the projects card lists every project, not just the configured one', async () => {
  // The sweep found six projects on this account; four had never been
  // configured. A card driven off config.projects showed one paused project
  // and gave no hint the others existed.
  const projects = [
    { id: 'a1d39753-ae51-41df-8c86-2b7e73c6bd6b', name: 'Project Dynamo', configured: true, known: true, paused: true, pausedForSec: 900, refusals: 3, nextProbeInSec: 120 },
    { id: 'f310edf7-0000-4000-8000-000000000001', name: 'Project Parchment - India', configured: false, known: false, paused: false },
    { id: 'dba7161d-0000-4000-8000-000000000002', name: 'Rainier', configured: false, known: false, paused: false },
    { id: '482fd3ae-0000-4000-8000-000000000003', name: 'Kyoto', configured: false, known: false, paused: false },
  ];
  const r = runPage('served', (p) => ({ ...p, projectStatus: projects, projectSweep: { sweptAgoSec: 42, count: 4 } }));
  await r.tick();

  const card = r.els.get('projCard');
  assert.ok(card, '#projCard was never touched');
  assert.notEqual(card.style.display, 'none', 'the card must be visible when projects are known');

  const html = String(r.els.get('projMetrics').innerHTML);
  for (const name of ['Rainier', 'Kyoto', 'Project Parchment - India', 'Project Dynamo']) {
    assert.ok(html.includes(name), `${name} must appear on the card`);
  }
  assert.ok(html.includes('paused'), 'the paused one is labelled paused');
  assert.ok(html.includes('not monitored'), 'and the unconfigured ones are labelled honestly');

  const notes = String(r.els.get('projNotes').innerHTML);
  assert.match(notes, /not in config\.projects/, 'it must say why the others are idle');
});

test('the projects card hides itself when nothing is known yet', async () => {
  const r = runPage('served', (p) => ({ ...p, projectStatus: [] }));
  await r.tick();
  assert.equal(r.els.get('projCard').style.display, 'none');
});

test('the network card grades the link, and never shows green without data', async () => {
  // The populated branch is one the default payload never reaches, and a throw
  // in it would kill every panel below - which is how the rhythm-bars
  // TypeError shipped.
  const net = (o) => ({ enabled: true, samples: 40, windowSec: 600, ageSec: 3, ...o });

  let r = runPage('served', (p) => ({ ...p, net: net({ grade: 'good', p50: 150, p95: 210, jitter: 60, lossPct: 0, stallPct: 0, stallMs: 1000 }) }));
  await r.tick();
  assert.ok(r.els.get('netCard'), '#netCard was never touched');
  assert.match(String(r.els.get('netCard').className), /v-good/);
  assert.match(String(r.els.get('netBadge').textContent), /good/);
  assert.ok(String(r.els.get('netMetrics').innerHTML).includes('150 ms'), 'typical latency renders');

  // The case that actually cost tasks: healthy median, frequent stalls.
  r = runPage('served', (p) => ({ ...p, net: net({ grade: 'poor', p50: 140, p95: 2200, jitter: 2060, lossPct: 0, stallPct: 25, stallMs: 1000 }) }));
  await r.tick();
  assert.match(String(r.els.get('netCard').className), /v-poor/);
  assert.match(
    String(r.els.get('netNotes').innerHTML),
    /25% of requests took over/i,
    'the number that drove the grade must be stated, not hidden behind a healthy-looking median',
  );

  // No grade yet must never paint green.
  r = runPage('served', (p) => ({ ...p, net: { enabled: true, grade: null, samples: 2, warmingUp: true } }));
  await r.tick();
  const cls = String(r.els.get('netCard').className);
  assert.match(cls, /v-unknown/);
  assert.doesNotMatch(cls, /v-good/, 'two samples is not evidence of a good link');
});

test('the rhythm bars are built from the hourly array, not the active-hours string', async () => {
  // The exact bug: `const hrs` is activeHours ('always' when unset) and a
  // rename left one call site doing hrs.map(...). Assert the rendered bars
  // actually contain 24 hourly rows.
  const { tick, els } = runPage('served');
  await tick();
  const html = String(els.get('rhythm').innerHTML);
  const rows = (html.match(/class="bar"/g) || []).length;
  assert.equal(rows, 24, `expected 24 hourly bars, got ${rows}`);
  assert.ok(!html.includes('always'), 'the active-hours string must never reach the rhythm panel');
});
