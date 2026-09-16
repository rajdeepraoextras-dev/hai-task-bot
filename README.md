# HAI Task Bot

Watches the Handshake AI fellow portal (`ai.joinhandshake.com`), auto-claims
tasks the moment they appear, sends Telegram alerts, and serves a live status
dashboard you can open from any device.

Currently watching **Project Dynamo**.

The bot only ever *claims*. It never starts, submits, or completes work.

---

## Contents

- [Architecture](#architecture)
- [The Handshake API](#the-handshake-api)
- [Auto-claim and its guardrails](#auto-claim-and-its-guardrails)
- [Dashboard](#dashboard)
- [Remote access (Cloudflare tunnel)](#remote-access-cloudflare-tunnel)
- [Setup](#setup)
- [Configuration reference](#configuration-reference)
- [Operations](#operations)
- [Troubleshooting](#troubleshooting)
- [Incident history](#incident-history)

---

## Architecture

```
Task Scheduler "HAI Task Bot" (at logon) ─ run-watch.vbs ─ tools/run-bot.ps1
  (the supervisor: restarts node on exit, single-instance mutex, logs to data/supervisor.log)
  └─ node src/watch.mjs
       ├─ Playwright Chromium, persistent profile at data/user-data-dir/
       │    └─ one page, kept open, reused for every poll
       ├─ poll loop  ── src/lib/check.mjs ── src/lib/claim.mjs
       ├─ dashboard  ── src/lib/dashboard.mjs  (http://127.0.0.1:7878)
       └─ tunnel     ── src/lib/tunnel.mjs     (cloudflared, optional)
```

**Why a persistent browser rather than raw HTTP:** the portal is behind Google
SSO and Cloudflare. Driving a signed-in page and calling the site's own tRPC
endpoints from inside it via `page.evaluate` means every request carries the real
session cookies and looks exactly like the app, with no token juggling.

**Why one long-lived page:** a full page load costs 15s or more. The watcher
navigates once, then every subsequent poll is one or two small same-origin
`fetch()` calls inside that page. That is what makes a 10 second poll interval
practical. It only re-navigates when the auth check actually fails.

### Files

| Path | Role |
| --- | --- |
| `src/watch.mjs` | the long-running loop; owns the browser, lock, backoff |
| `src/lib/check.mjs` | one poll pass: fetch, diff, decide notifications, record history |
| `src/lib/claim.mjs` | every auto-claim guardrail, the claim call, the reconcile |
| `src/lib/hai.mjs` | the entire Handshake API surface, all via `page.evaluate` |
| `src/lib/state.mjs` | atomic JSON ledger with `.bak` recovery and a `loadFailed` sentinel |
| `src/lib/lock.mjs` | single-claimer lock with a PID + heartbeat |
| `src/lib/dashboard.mjs` | status assembly, token auth, HTTP server |
| `src/lib/dashboard-page.mjs` | the dashboard HTML/CSS/JS, rendered in two modes (served / static) |
| `src/lib/github.mjs` | task -> GitHub repo -> PR -> check runs, cached |
| `src/lib/prs.mjs` | backend for the PR Pipeline Monitor: /api/prs and /api/labels |
| `src/web/pr-monitor.html` | the PR Pipeline Monitor page (vendored from pr-pipeline-monitor) |
| `src/lib/pause.mjs` | the dashboard's on/off switch for claiming |
| `src/lib/tunnel.mjs` | Cloudflare quick tunnel supervisor |
| `src/lib/strike.mjs` | poll cadence: 0.4s around each predicted drop, budgeted run-up |
| `src/lib/schedule.mjs` | infers the drop grid (period + phase) from observed batches |
| `src/lib/pages.mjs` | keeps `endpoint.json` in the GitHub Pages repo pointed at the live tunnel |
| `src/build-pages.mjs` | writes the static GitHub Pages build of the dashboard |
| `tools/run-bot.ps1` | the supervisor Task Scheduler launches at logon |
| `src/probe.mjs` | read-only mapper of the tRPC procedure surface |
| `src/recover-state.mjs` | rebuild the claim ledger from the logs after corruption |
| `data/` | state, logs, browser profile, lock. Gitignored, never committed. |

---

## The Handshake API

All endpoints are tRPC under `https://ai.joinhandshake.com/api/trpc`.
Batch format: `?batch=1&input={"0":{"json":{...}}}`, responses come back as
`[{"result":{"data":{"json": ... }}}]`.

Rate limit is roughly **60 requests/minute**; a 429 carries
`error.json.data.retryAfterSeconds`.

### Queries

| Procedure | Input | Returns |
| --- | --- | --- |
| `task.getAllClaimableTasksForFellow` | `{annotationProjectId}` | `{tasks[], availableCategoryValues}` |
| `task.listClaimedTasksForFellow` | `{annotationProjectId}` | `{activeTasks[], pastTasks[], availableCategoryValues}` |
| `task.hasClaimableTaskForFellow` | `{annotationProjectId}` | boolean |
| `profile.getSelf` | `{}` | `{profile:{id, name, ...}}` |

`activeTasks[]` elements carry a top-level `id` (the task uuid), a `status`, and
usefully an `action` (`{type:'continue', link}`) plus `additionalActions`
(`{skip:{actionType,taskId}, restart:{...}}`) — the API telling the UI which
mutations are legal for that task. Check there first when hunting for an endpoint.

Task statuses seen in the wild: `task_in_progress`, `task_needs_fixing`,
`task_fix_in_progress`, `task_upgraded_needs_fixing`. A task in `activeTasks[]`
is by definition **not** submitted by you; submitting moves it out of that list.

`buildStatus` (`passing` / `failing`) is the actionable field: a failing build
cannot be submitted. `history[0].pipelineStage` carries the stage `name` and its
`timeLimit` (currently `"10 hours"` on Attempt), which is a real deadline.

**The API never tells you when *you* claimed a task.** `$related.taskAssignments`
lists *previous* attempters, not the current holder, so the bot records the first
poll at which it saw a task held and times from there. Anything already held when
tracking started is estimated from `updatedAt` and shown with a `~` prefix.

### Mutations

| Procedure | Input | Notes |
| --- | --- | --- |
| `task.claimTask` | `{taskId, claimerId}` | **Use this one.** Claims one specific task. |
| `task.claimNextTask` | `{annotationProjectId}` | Fallback only. See the warning below. |
| `task.skipTask` | `{taskId}` | Exists; not currently used by the bot. |

`claimerId` is your own profile id, from `profile.getSelf` → `.profile.id`.

> ### ⚠️ `task.claimNextTask` is a trap
>
> It means *"give me my next task"*, not *"give me a new task"*. While **any** of
> your tasks is flagged `task_needs_fixing` or `task_fix_in_progress`, the server
> answers every single call with that rework task and never reaches the open
> queue. It returns HTTP 200 `{status:"claimed", task:{...}}` each time, so it
> looks like success.
>
> On 2026-09-10 this cost 50 available tasks: 311 attempts over 56 minutes
> produced 1 claim. Always claim by id with `task.claimTask`.

### Mapping the surface

`npm run probe` GET-probes a list of candidate procedure names and writes
`data/api-surface.json`. tRPC answers a GET on a mutation with **405**
(`Unsupported GET-request to mutation procedure`) and on a nonexistent path with
**404** (`No procedure found`), so a read-only sweep reveals what exists.

To learn a mutation's input schema without triggering it, POST
`{"0":{"json":{}}}` to it. The validator rejects the empty object before the
procedure body runs and the error lists every required field.

### GitHub pipeline checks

Each task's `data.pr_task_link` is its **repo** URL, despite the name:

```
https://github.com/handshake-project-dynamo/dynamo-<hash>-<slug>
```

`src/lib/github.mjs` turns that into `owner/repo`, picks the newest open PR
(falling back to the newest PR of any state), and reads the check runs on that
PR's head commit — `validation`, `pass2`, `deep_review`, `ava_review`, `tier1`,
`qc_exec`, `qc_eval`, `qc_gate`, `gate`, and so on.

Results are cached for 3 minutes (10 after an error) and refreshed in the
background, so a dashboard load never waits on GitHub and the poll loop is not
touched. Auth comes from `githubToken` in config, or the `gh` CLI's own token via
`gh auth token`. Read-only: the bot never writes to GitHub.

Note that the Handshake `buildStatus` field and the GitHub checks disagree
often — `buildStatus` lags, so trust the checks.

---

## Auto-claim and its guardrails

`maybeAutoClaim()` in `src/lib/claim.mjs` runs only when a poll saw availability.
The dashboard's **Claiming ON / OFF** switch (`data/pause.json`) is read first, on
every cycle. Both local ceilings below are **optional and off by default (0)**: the
portal enforces its own limits and answers a claim it will not allow, so the bot
reports what the server said rather than second-guessing it (see "Throttle,
refusals and the 24h allowance"). Checks run **in this order**, and every limit
is global, not per project:

1. `enabled`, and the project is in `autoClaim.projects`
2. state ledger is readable (a corrupt ledger pauses claiming rather than risking a double claim)
3. this process holds the claim lock
4. inside `activeHours`
5. spacing since the last attempt (`minSecondsBetweenClaims`)
6. optional local daily cap (`maxClaimsPerDay`, counted from the persisted claim log; 0 = off)
7. optional local concurrent cap (`maxConcurrentClaimed`; 0 = off) against the **server-authoritative** held count, summed across all configured projects
8. pre-check: if every claimable id is one you already hold, return without calling any mutation

Then, and only then:

9. **write-ahead**: persist `lastClaimAttemptAt` *before* the mutation, so a crash over-counts spacing (safe) rather than under-counting (double claim)
10. pick claimable ids that are real uuids and not already held, **shuffle** them, and fire `task.claimTask` at up to `volleySize` of them **in parallel**, one round trip. Every answer is classified: won, lost (409: another fellow), throttled (429 on the claim endpoint), refused (the portal's own rules) or error, and the distinct server messages are logged verbatim
11. **reconcile** against a fresh server-side held count (skipped, to save a request, when nothing came back as ours)

### Throttle, refusals and the 24h allowance

The claim endpoint has **its own rate limit**, tighter than the read endpoints:
volleys of five and six regularly came back with most posts `USER_THROTTLED`
while two got through. A throttled post is a wasted post, so the volley adapts.

| The portal answers | The bot does |
| --- | --- |
| part of a volley throttled | narrows every later volley **in that window** to the number that got through |
| the whole volley throttled | stands off 2s, then 4s, then 8s — the board is not going anywhere |
| a refusal (a 4xx about limits or eligibility) | stands off 20s: that is a verdict on your account, not on one task, so retrying other ids is pointless |
| a 409 | another fellow won that id; normal contention, not a fault |

None of it alarms on Telegram — the availability ping already told you tasks are
up. It is all in the log, including the server's own words.

**There is no local claim ceiling by default.** `maxClaimsPerDay` and
`maxConcurrentClaimed` both default to `0`, meaning off. The bot counted claims
per *calendar day* while the portal's allowance runs per *rolling 24 hours*, and
the mismatch cost a full day of drops on 2026-09-15 (see Incident history).
Rather than re-implement a guess at the portal's rule, the portal decides.
`allowancePer24h` (default 10) is **informational**: when a volley wins nothing
and the trailing-24h tally has reached it, the log says so once —

```
autoclaim: note — 10 claims in the trailing 24h, and the portal is believed to
allow 10/24h. If claims keep failing, that is probably why; the oldest ages out
at 16:15 IST. Nothing is blocked locally.
```

Set either ceiling to a non-zero number to re-arm the old local gate.

### Speed: where the milliseconds go

Batches land on a grid (currently every 10 minutes, ~6s past the boundary) and
are gone within single-digit seconds, so detection latency decides races.

- **`schedule.mjs`** infers the period and phase from observed arrivals. Each
  batch is timed at the **midpoint of the two polls that bracket it**, which is
  unbiased where the detection instant is late by up to a full poll gap.
- **`strike.mjs`** turns that into a cadence: **400ms from 5s before to 7s after**
  each predicted drop, a slowed run-up so the trailing minute still has room for
  a full volley, and the configured interval everywhere else (about a third of
  arrivals are off-grid, and those win tasks too).
- The held snapshot is **refreshed just before** a predicted drop, so no blocking
  read sits between seeing the tasks and firing at them.
- The profile id is learned at startup, not on the first claim.
- The write-ahead `fsync` runs **alongside** the volley rather than in front of it.

A claim is only counted when `countRose || responseSaysNew`, where
`responseSaysNew` requires the server-confirmed id to be one you did **not**
already hold and not in a rework state. This two-source rule exists because the
API returns `status:"claimed"` for re-affirmations too.

If the held count cannot be read, the bot **fails closed** and does not claim.

---

## Dashboard

Served by the bot itself at `http://localhost:7878`.

Poppins throughout, numbers included: large figures use proportional digits,
while columns and timestamps use tabular ones so they line up. No state is
carried by colour alone — every status also carries a word or a mark, so it
survives a colourblind reader, a screenshot and a phone in sunlight.

- **Status header** — running / stale / down, uptime, last poll
- **Hero** — a live countdown to the next predicted drop, which becomes the
  number of tasks on the board the moment a batch lands
- **Banners** — session expired, rate limiting, rework backlog, paused, and a
  note when the trailing-24h tally has reached the believed allowance
- **Stat cards** — available now, claimed in the last 24h, held, auto-claim
  mode, claims all-time, real measured poll cadence against the request budget
- **Task availability** — when tasks were last available, current open window, and a history table of past windows with duration, peak task count, and **how many you actually claimed** in each
- **Tasks you hold** — a table of every held task: id (linked), status, build passing/failing, its **GitHub PR**, that PR's **pipeline check results** with the failing check names linked, how long you have held it, and time left against the stage deadline
- **Claims by day** — 30 day bar chart
- **Claim allowance** — the rolling 24h tally against the believed allowance,
  which local gates (if any) are on, and when the next slot frees
- **Drop schedule** — the inferred period and phase, and the next predicted drop
- **Config and health** — effective settings; polls, errors, rate limits, restarts in the last hour
- **Live log** — full tail with text filter, poll-line toggle, pause, severity colouring

Endpoints: `/` (page), `/api/status`, `/api/logs?limit=&polls=&q=`, `/api/pause`, `/healthz`,
plus the PR Pipeline Monitor below at `/prs`, `/api/prs` and `/api/labels`.

### PR Pipeline Monitor (`/prs`)

A red/green board across **every PR you author**, not just the tasks you
currently hold: open, recently merged and recently closed, each with its GitHub
Actions check runs, filters, labels, ETA estimates and flip alerts.

The page is **fetched live from `pr-pipeline-monitor@main`** (10 minute cache,
stale-while-revalidate), so edits you push to that repo appear here without
touching this one. `src/web/pr-monitor.html` is the fallback used when GitHub is
unreachable, the token is missing, or the response does not look like the page.
It was written to run either on Vercel with a PAT in an env var, or locally off a
`data.json` snapshot rebuilt by a python loop every 60 seconds. Neither is needed:
this bot is already running, already authenticated through the `gh` CLI, and
already reachable over the tunnel, so it serves `/api/prs` and `/api/labels` in
exactly the shapes the page expects. No second server, no python loop, no PAT in
the browser.

A cold collect is ~25 seconds (three searches plus two calls per PR), so the
cache is warmed at startup and served **stale-while-revalidate**: a stale payload
returns immediately while a refresh runs behind it. Only the very first caller
ever waits. Warmed responses come back in about 1.5 seconds over the tunnel.

Labels ("Fresh task" / "Stale Task") live in `labels.json` on main in the
`pr-pipeline-monitor` repo, so they follow you across devices. `GET /api/labels`
reads it; `POST` commits it, and that is the one and only write this bot ever
makes to GitHub — it fires solely when you click save in the UI.

### On/off switch

The header carries a **Claiming ON / Claiming OFF** button, so you can stop the
bot claiming from your phone.

It pauses **claiming only**. Polling, Telegram alerts, the dashboard and the
tunnel all keep running, which is exactly what makes it possible to switch back
on remotely: killing the process would take the dashboard down with it.

State lives in `data/pause.json`, written only by the dashboard and read by the
claim path each cycle. That keeps it out of `config.json` (read once at startup,
so it would need a restart) and out of `state.json` (rewritten by the poll loop
every cycle, so the dashboard writing it would race the bot). It survives
restarts, and a corrupt or unreadable file **fails open** — an unreadable toggle
must never silently wedge the bot off.

`GET /api/pause` reads it, `POST /api/pause {"paused":true|false}` sets it.

### The stable link (GitHub Pages)

A quick tunnel's hostname changes on every restart, so there is nothing stable
to bookmark. The fix is a static copy of this dashboard on GitHub Pages:

```bash
npm run build-pages          # writes dist/pages/{index.html,endpoint.json,.nojekyll}
```

Commit that to the repo named in `pages.repo` and turn Pages on for its `main`
branch. From then on the bot **commits the live tunnel URL to `endpoint.json`**
in that repo every time the tunnel comes up, and the page reads it to find the
bot. One URL, bookmarkable, always current.

The access token never reaches GitHub: the announced link carries it in the URL
**fragment** (`#k=…`), which browsers do not send to any server, and the page
keeps it in `localStorage` from then on and presents it as an `x-dash-token`
header. Cross-origin calls are refused unless the origin is listed in
`dashboardAllowOrigins`, and the token is still checked on every request.

### Access token

`dashboardToken` in `config.json` gates every request. Present it as `?k=TOKEN`
(which sets a cookie so later loads work), an `x-dash-token` header, or the
cookie. Without it every request gets a 401 and a token prompt.

The server **refuses to bind to a non-loopback address unless a token is set**,
so the page cannot be accidentally exposed unauthenticated.

---

## Remote access (Cloudflare tunnel)

`tunnel.enabled: true` spawns `cloudflared tunnel --url http://127.0.0.1:7878`
alongside the bot. No account, no domain, no port forwarding, no firewall rules.

A quick tunnel's hostname is **randomly reassigned every restart**, so there is
nothing stable to bookmark. Instead the bot Telegrams you the new URL with the
token already in the query string the moment the tunnel comes up, and caches it
in `data/tunnel.json`. Tap the newest link.

`tunnel.mjs` refuses to start if `dashboardToken` is empty.

Install cloudflared:

```bash
winget install --id Cloudflare.cloudflared
```

---

## Setup

### 1. Install

```bash
npm install
npx playwright install chromium
npm test
```

### 2. Configure

Copy `config.example.json` to `config.json` and fill in:

- `telegramBotToken` / `telegramChatId` from BotFather
- `dashboardToken` — generate a long random string

`config.json` and `data/` are gitignored. **Never commit either.**

### 3. Sign in (once)

```bash
npm run login
```

Opens a real Chromium window; sign in with Google. The session persists in
`data/user-data-dir/`.

### 4. Install the scheduled task

```powershell
powershell -ExecutionPolicy Bypass -File install-task.ps1
```

Registers **HAI Task Bot**, which runs `run-watch.vbs` hidden at logon and
restarts on failure.

`run-watch.vbs` does **not** start node directly. It launches
`tools/run-bot.ps1`, the supervisor, and waits on it — so Task Scheduler sees the
task as Running and its restart-on-failure setting engages if the supervisor
itself ever dies. The supervisor restarts node whenever it exits and holds a
single-instance mutex, so a second copy started by any route exits immediately
instead of fighting over the Chromium profile and the claim lock.

> Before 2026-09-16 the task started node directly while the supervisor was
> started by hand, so at logon on 2026-09-15 **both** launched a bot: one won the
> lock and the dashboard port, the other ran notify-only until it was killed.
> One launcher, one supervisor, one bot.

---

## Configuration reference

| Key | Default | Meaning |
| --- | --- | --- |
| `telegramBotToken` | — | from BotFather |
| `telegramChatId` | — | your chat id |
| `pollIntervalSeconds` | 90 | clamped to 3–3600; the loop also floors the real gap at ~5s |
| `headless` | true | set false to watch the browser |
| `notifyOnStart` | true | Telegram ping when the watcher starts |
| `heartbeatHours` | 12 | periodic "still alive" message; 0 disables |
| `dashboardPort` | 7878 | 0 disables the dashboard |
| `dashboardHost` | `127.0.0.1` | non-loopback requires a token |
| `dashboardToken` | `""` | shared secret for dashboard access |
| `githubToken` | `""` | optional; falls back to `gh auth token` |
| `tunnel.enabled` | false | run a Cloudflare quick tunnel |
| `tunnel.cloudflaredPath` | `""` | override if not on `PATH` |
| `projects[]` | — | `{id, name}` to watch |
| `autoClaim.enabled` | false | master switch |
| `autoClaim.dryRun` | true | simulate without claiming |
| `autoClaim.projects[]` | — | must be a subset of `projects` |
| `autoClaim.maxClaimsPerDay` | 0 | optional local per-day gate; **0 = off**, clamped 0–50 |
| `autoClaim.maxConcurrentClaimed` | 10 | optional local held-count gate; **0 = off**, clamped 0–10 |
| `autoClaim.allowancePer24h` | 10 | what the portal is believed to allow per rolling 24h. **Informational only** — drives a log note and the dashboard, never a block |
| `autoClaim.volleySize` | 6 | parallel `task.claimTask` posts per cycle, clamped 1–10. Narrows itself when the portal throttles |
| `autoClaim.strikePolling` | true | poll every 400ms around each predicted drop once the grid is locked |
| `autoClaim.minSecondsBetweenClaims` | — | clamped 1–86400 |
| `autoClaim.activeHours` | null | `{start:"HH:MM", end:"HH:MM"}`, null = always |
| `dashboardAllowOrigin(s)` | — | origin(s) allowed to call the API cross-site (the GitHub Pages copy). The token is still required |
| `pages.repo` / `.branch` / `.url` | — | the GitHub Pages repo the bot keeps `endpoint.json` current in, and the stable URL it announces |

---

## Operations

```bash
npm run watch        # run the loop in the foreground
npm run dashboard    # dashboard only, against existing state
npm run login        # interactive sign-in
npm run probe        # map the tRPC surface (read-only)
npm run build-pages  # write the static GitHub Pages build to dist/pages
npm test             # 187 tests, no browser, no network
```

**Restart after a config change** — `watch.mjs` reads config once at startup:

```powershell
Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -match 'watch\.mjs|run-bot\.ps1|run-watch\.vbs' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
schtasks /Run /TN "HAI Task Bot"
```

That kills the supervisor and its node, then lets the scheduled task start a
fresh pair. Killing node alone is not enough — the supervisor would simply
restart the old code.

> **Never** run `npm run poll` or `npm run login` while the watcher is live. They
> share the Chromium profile directory, and the lock collision shows up as a
> spurious `authenticated: "expired"`.

---

## Troubleshooting

| Symptom | Cause and fix |
| --- | --- |
| `authenticated: "expired"` | Either a genuinely expired session (`npm run login`) or a second process using the profile. Check for a stray `node` first. |
| Dashboard 401 | Wrong or missing token. Open `/?k=YOUR_TOKEN`. |
| `EADDRINUSE` | A leftover `npm run dashboard` holds the port. Kill stray node processes. |
| Repeated 429s | Portal rate limit. The bot backs off automatically; raise `pollIntervalSeconds` if persistent. |
| Claims stop while tasks are listed | Almost certainly the rework gate. Check the dashboard's held-tasks panel; tasks in `task_fix_in_progress` occupy slots until you submit them. |
| `saveState failed EPERM` | Transient file lock, usually antivirus. Harmless once; investigate if repeated. |
| Tunnel URL not arriving | Confirm `cloudflared` is on `PATH` and `dashboardToken` is non-empty. |
| Pages copy says "no endpoint yet" | The bot has not published since its last tunnel start. Check `data/bot.log` for a `pages:` line, and that the `gh` CLI can write to `pages.repo`. |
| Pages copy says "token rejected" | Open the newest Telegram link (it carries `#k=…`), or paste the token into the prompt. |
| Claims all fail while tasks are listed | Read the log: `lost … race(s)` is normal contention, `throttled` is the claim endpoint's own rate limit, and `REFUSED` is the portal declining on its rules — usually the 24h allowance, which the note above it names outright. |

---

## Incident history

**2026-09-16 — a whole day of drops fired into a full allowance.** The claim
path counted claims per **calendar day**; the portal's allowance runs per
**rolling 24 hours**. Commit `a02b6ba` had fixed exactly this, and the revert of
2026-09-15 (`6dfa7e3`) brought it back. From the tenth claim at 17:30 UTC on the
15th the local tally read 0/10 at IST midnight while the server's window was
still full: 17 availability windows, two of them 32 and 43 tasks, ~130 claim
attempts, nothing won.

Fixed by removing the local ceiling as a gate entirely — see "Throttle, refusals
and the 24h allowance". Two more regressions from the same revert went with it:
the dashboard's **pause switch was not read by the claim path** (a task was
claimed 14 minutes after the bot was paused on the 15th), and `recordDrop` was
no longer called, so the drop grid had been frozen since 2026-09-14 while the
dashboard still counted down from it.

**2026-09-13 — the ledger became a run of zeros, and claiming stopped.**
`state.json` and `state.json.bak` were both found to be 8865 bytes of NUL, and
`bot.log` carried 407 NULs from the same moment: the signature of an unclean
shutdown committing a rename while the data was still in cache. `loadState`
refused to read that as "zero claims so far" and stood the claim path down,
which was the right call, but there was no way back, so the bot quietly claimed
nothing for about nine hours.

Three fixes. `saveState` now **fsyncs the temp file before renaming**, which is
what makes the rename genuinely atomic against power loss. `loadState`
distinguishes *blank* corruption (all NUL or empty — no ledger in there to
protect, so reset and say so) from *partial* corruption (truncated JSON that
might hold real history, so still fail closed). And `npm run recover-state`
rebuilds the ledger by replaying the claim lines out of `bot.log`.



**2026-09-10 — 50 tasks available, 1 claimed.** Two independent bugs.

1. The bot claimed via `task.claimNextTask`, which cannot be steered. With 6 held
   tasks in `task_fix_in_progress`, all 310 of 311 attempts got a rework task
   back. Fixed by claiming specific ids via `task.claimTask`.
2. `check.mjs` treated an `already-held` / `needs-fix` claim verdict as "the user
   has been informed", suppressing the availability alert. 311 of 311 polls
   logged `"tasks":50,"notified":false`. Those verdicts describe what the claim
   attempt hit, not whether other tasks are queued; the held-id filter decides
   that. Fixed, with regression tests replaying the incident.

**2026-09-07 — rate limiting.** A task surge at a 5s poll interval exceeded 60
req/min and drew 46 429s. `getClaimableTasks` was cut to a single call, the held
count is now reused within a cycle, 429s honour Retry-After, and the loop backs
off to 45s at the concurrent cap.

**2026-09-05/06 — false claim reports.** Trusting the API's `status:"claimed"`
alone produced 7 phantom claims, because re-affirmations look identical to
claims. The decision rule became `countRose || responseSaysNew` with a
server-authoritative held count as the tiebreak.
