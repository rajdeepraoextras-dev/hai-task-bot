// The dashboard's single HTML page. Kept apart from dashboard.mjs so the data
// layer stays readable. Served as-is; all data arrives via /api/status and
// /api/logs. Mobile-first: this is meant to be checked from a phone.

export const PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="theme-color" content="#0d1117">
<title>HAI Task Bot</title>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Poppins:wght@400;500;600;700&family=JetBrains+Mono:wght@400;500&display=swap" rel="stylesheet">
<style>
:root{
  color-scheme:dark;
  --bg:#0d1117; --panel:#161b22; --panel2:#1c2129; --line:#2d333b;
  --fg:#e6edf3; --dim:#8b949e; --faint:#6e7681;
  --green:#3fb950; --amber:#d29922; --red:#f85149; --blue:#58a6ff;
  --violet:#bc8cff; --cyan:#39c5cf;
  --mono:"JetBrains Mono",ui-monospace,SFMono-Regular,Menlo,monospace;
  --r:14px;
}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--fg);
  font:15px/1.55 Poppins,system-ui,-apple-system,"Segoe UI",sans-serif;
  padding:16px;padding-bottom:48px;-webkit-font-smoothing:antialiased}
.wrap{max-width:1180px;margin:0 auto}
h1{font-size:19px;font-weight:600;margin:0;letter-spacing:-.01em}
h2{font-size:13px;font-weight:600;margin:0 0 12px;color:var(--dim);
  text-transform:uppercase;letter-spacing:.07em}
a{color:var(--blue);text-decoration:none}
a:hover{text-decoration:underline}

/* header */
header{display:flex;align-items:center;gap:12px;flex-wrap:wrap;margin-bottom:18px}
.pill{display:inline-flex;align-items:center;gap:7px;padding:5px 12px;border-radius:999px;
  font-size:12px;font-weight:600;background:var(--panel);border:1px solid var(--line)}
.dot{width:8px;height:8px;border-radius:50%;background:var(--faint);flex:none}
.pill.live .dot{background:var(--green);box-shadow:0 0 0 3px rgba(63,185,80,.18);
  animation:pulse 2s ease-in-out infinite}
.pill.warn .dot{background:var(--amber)} .pill.dead .dot{background:var(--red)}
.pill.live{color:var(--green)} .pill.warn{color:var(--amber)} .pill.dead{color:var(--red)}
@keyframes pulse{50%{box-shadow:0 0 0 7px rgba(63,185,80,0)}}
.spacer{flex:1}
button.power{cursor:pointer;font-family:Poppins;font-weight:600;letter-spacing:.02em;
  transition:background .15s,border-color .15s,color .15s}
button.power[data-state="on"]{color:var(--green);border-color:rgba(63,185,80,.45)}
button.power[data-state="off"]{color:var(--amber);border-color:rgba(210,153,34,.5);
  background:rgba(210,153,34,.12)}
button.power:disabled{opacity:.5;cursor:wait}
button.power:hover:not(:disabled){background:rgba(255,255,255,.07)}
.meta{font-size:12px;color:var(--faint);font-family:var(--mono)}

/* banners */
.banner{padding:12px 15px;border-radius:var(--r);margin-bottom:14px;font-size:13.5px;
  border:1px solid;display:flex;gap:10px;align-items:flex-start}
.banner.err{background:rgba(248,81,73,.09);border-color:rgba(248,81,73,.35);color:#ffa198}
.banner.warn{background:rgba(210,153,34,.09);border-color:rgba(210,153,34,.35);color:#e3b341}
.banner b{font-weight:600}

/* stat grid */
.stats{display:grid;gap:12px;grid-template-columns:repeat(auto-fit,minmax(158px,1fr));margin-bottom:20px}
.stat{background:var(--panel);border:1px solid var(--line);border-radius:var(--r);
  padding:14px 15px;position:relative;overflow:hidden}
.stat::before{content:"";position:absolute;left:0;top:0;bottom:0;width:3px;background:var(--faint)}
.stat.green::before{background:var(--green)} .stat.amber::before{background:var(--amber)}
.stat.red::before{background:var(--red)} .stat.blue::before{background:var(--blue)}
.stat.violet::before{background:var(--violet)} .stat.cyan::before{background:var(--cyan)}
.stat .k{font-size:11px;color:var(--dim);text-transform:uppercase;letter-spacing:.06em;font-weight:500}
.stat .v{font-size:23px;font-weight:600;margin-top:5px;letter-spacing:-.02em;line-height:1.2}
.stat .sub{font-size:11.5px;color:var(--faint);margin-top:3px}

/* layout */
.grid{display:grid;gap:14px;grid-template-columns:1fr}
@media(min-width:900px){.grid.two{grid-template-columns:1fr 1fr}}
.card{background:var(--panel);border:1px solid var(--line);border-radius:var(--r);padding:16px;margin-bottom:14px}

/* definition list */
dl{display:grid;grid-template-columns:auto 1fr;gap:8px 16px;margin:0;font-size:13.5px}
dt{color:var(--dim)} dd{margin:0;text-align:right;font-family:var(--mono);font-size:12.5px}
.tag{padding:2px 8px;border-radius:6px;font-size:11px;font-weight:600;font-family:Poppins}
.tag.on{background:rgba(63,185,80,.16);color:var(--green)}
.tag.off{background:rgba(139,148,158,.16);color:var(--dim)}
.tag.dry{background:rgba(210,153,34,.16);color:var(--amber)}
.tag.fix{background:rgba(210,153,34,.16);color:var(--amber)}

/* tables */
table{width:100%;border-collapse:collapse;font-size:12.5px;font-family:var(--mono)}
th{text-align:left;color:var(--dim);font-weight:500;font-size:11px;text-transform:uppercase;
  letter-spacing:.05em;padding:0 8px 8px 0;font-family:Poppins}
td{padding:7px 8px 7px 0;border-top:1px solid var(--line);vertical-align:top}
th:last-child,td:last-child{text-align:right;padding-right:0}
.scroll{overflow-x:auto;-webkit-overflow-scrolling:touch}

/* bars */
.bars{display:flex;flex-direction:column;gap:7px}
.bar{display:grid;grid-template-columns:76px 1fr 30px;align-items:center;gap:10px;font-size:12px}
.bar .d{color:var(--dim);font-family:var(--mono);font-size:11px}
.bar .t{height:7px;background:var(--panel2);border-radius:4px;overflow:hidden}
.bar .t i{display:block;height:100%;background:linear-gradient(90deg,var(--blue),var(--cyan));border-radius:4px}
.bar .n{text-align:right;font-family:var(--mono);color:var(--dim)}

/* held task chips */
.chips{display:flex;flex-wrap:wrap;gap:7px}
.chip{display:inline-flex;align-items:center;gap:6px;padding:5px 10px;border-radius:8px;
  background:var(--panel2);border:1px solid var(--line);font-family:var(--mono);font-size:12px}
.chip.fix{border-color:rgba(210,153,34,.4);background:rgba(210,153,34,.08)}
.chip .s{width:6px;height:6px;border-radius:50%;background:var(--green)}
.chip.fix .s{background:var(--amber)}

/* log */
.logbar{display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-bottom:12px}
.logbar input{flex:1;min-width:130px;padding:7px 11px;border-radius:8px;border:1px solid var(--line);
  background:var(--bg);color:var(--fg);font-size:13px;font-family:Poppins}
.logbar label{display:inline-flex;align-items:center;gap:6px;font-size:12.5px;color:var(--dim);cursor:pointer}
.log{max-height:440px;overflow:auto;border-radius:10px;background:#0a0d12;border:1px solid var(--line);
  padding:10px;font-family:var(--mono);font-size:11.5px;line-height:1.65;-webkit-overflow-scrolling:touch}
.line{display:flex;gap:10px;padding:2px 4px;border-radius:4px;white-space:pre-wrap;word-break:break-word}
.line:hover{background:rgba(255,255,255,.035)}
.line time{color:var(--faint);flex:none;font-size:11px}
.line .m{flex:1;min-width:0}
.k-claim .m{color:var(--green)} .k-error .m{color:var(--red)}
.k-ratelimit .m{color:var(--amber)} .k-held .m{color:var(--amber)}
.k-blocked .m{color:var(--violet)} .k-lifecycle .m{color:var(--blue)}
.k-notify .m{color:var(--cyan)} .k-poll .m{color:var(--faint)}

.empty{color:var(--faint);font-size:13px;padding:14px 0;text-align:center}
footer{margin-top:20px;font-size:11.5px;color:var(--faint);font-family:var(--mono);text-align:center}
.err{color:var(--red)}
</style>
</head>
<body>
<div class="wrap">
  <header>
    <h1>HAI Task Bot</h1>
    <span id="pill" class="pill"><span class="dot"></span><span id="pilltxt">connecting</span></span>
    <button id="powerBtn" class="pill power" type="button">&#9211; <span id="powerTxt">&hellip;</span></button>
    <a href="/prs" class="pill" style="color:var(--blue);text-decoration:none">PR pipelines &rarr;</a>
    <span class="spacer"></span>
    <span class="meta" id="clock"></span>
  </header>

  <div id="banners"></div>
  <div id="stats" class="stats"></div>

  <div class="card">
    <h2>Task availability</h2>
    <div id="avail"></div>
  </div>

  <div class="card">
    <h2>Tasks you hold <span id="heldcount" style="float:right;font-weight:600;color:var(--cyan)"></span></h2>
    <div id="held"></div>
  </div>

  <div class="grid two">
    <div class="card">
      <h2>Claims by day</h2>
      <div id="days"></div>
    </div>
    <div class="card">
      <h2>Configuration</h2>
      <dl id="cfg"></dl>
    </div>
  </div>

  <div class="card">
    <h2>Claim allowance</h2>
    <dl id="allow" class="kv"></dl>
  </section>

  <section class="card">
    <h2>Drop schedule</h2>
    <dl id="sched" class="kv"></dl>
  </section>

  <section class="card">
    <h2>Health &middot; last hour</h2>
    <dl id="health"></dl>
  </div>

  <div class="card">
    <h2>Live log</h2>
    <div class="logbar">
      <input id="q" placeholder="Filter log…" autocomplete="off">
      <label><input type="checkbox" id="polls"> show polls</label>
      <label><input type="checkbox" id="pause"> pause</label>
    </div>
    <div class="log" id="log"></div>
  </div>

  <footer id="foot"></footer>
</div>

<script>
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));

function agoStr(sec){
  if (sec == null) return 'never';
  if (sec < 0) sec = 0;
  if (sec < 60) return sec + 's ago';
  if (sec < 3600) return Math.floor(sec/60) + 'm ago';
  if (sec < 86400) return Math.floor(sec/3600) + 'h ' + Math.floor(sec%3600/60) + 'm ago';
  return Math.floor(sec/86400) + 'd ago';
}
function durStr(ms){
  const s = Math.round(ms/1000);
  if (s < 60) return s + 's';
  if (s < 3600) return Math.floor(s/60) + 'm ' + (s%60) + 's';
  return Math.floor(s/3600) + 'h ' + Math.floor(s%3600/60) + 'm';
}
function upStr(sec){
  if (sec == null) return '—';
  if (sec < 3600) return Math.floor(sec/60) + 'm';
  if (sec < 86400) return Math.floor(sec/3600) + 'h ' + Math.floor(sec%3600/60) + 'm';
  return Math.floor(sec/86400) + 'd ' + Math.floor(sec%86400/3600) + 'h';
}
// Every timestamp on this page is IST, pinned explicitly rather than left to
// the viewer's locale: the bot, the portal's drop grid and the fellow all work
// in IST, so a phone in another timezone would otherwise show times that do not
// line up with anything the user can act on.
const IST = 'Asia/Kolkata';
const fmtTime = (v) => { const d = new Date(v); return isNaN(d) ? String(v) : d.toLocaleString('en-GB',
  {timeZone:IST,month:'short',day:'numeric',hour:'2-digit',minute:'2-digit',second:'2-digit',hour12:false}); };
const fmtShort = (v) => { const d = new Date(v); return isNaN(d) ? '' : d.toLocaleTimeString('en-GB',
  {timeZone:IST,hour:'2-digit',minute:'2-digit',second:'2-digit',hour12:false}); };
// Clock time only, for "happens at" values like the next drop or the next slot.
const fmtClock = (v) => { const d = new Date(v); return isNaN(d) ? '—' : d.toLocaleTimeString('en-GB',
  {timeZone:IST,hour:'2-digit',minute:'2-digit',hour12:false}) + ' IST'; };
const fmtClockSec = (v) => { const d = new Date(v); return isNaN(d) ? '—' : d.toLocaleTimeString('en-GB',
  {timeZone:IST,hour:'2-digit',minute:'2-digit',second:'2-digit',hour12:false}) + ' IST'; };
const dayLabel = (s) => { const d = new Date(s + 'T12:00:00Z'); return isNaN(d) ? s :
  d.toLocaleDateString('en-GB',{timeZone:IST,weekday:'short',month:'short',day:'numeric'}); };
const nowIst = () => new Date().toLocaleTimeString('en-GB',{timeZone:IST,hour:'2-digit',minute:'2-digit',second:'2-digit',hour12:false});

// CI cell helpers -------------------------------------------------------
function prCell(t){
  if (!t.repoUrl) return '<span style="color:var(--faint)">—</span>';
  const c = t.ci;
  if (!c || !c.pr) {
    const name = t.repoUrl.split('/').pop().slice(0, 20);
    return '<a href="' + t.repoUrl + '" target="_blank" rel="noopener" style="color:var(--faint)">' + esc(name) + '</a>';
  }
  return '<a href="' + c.pr.url + '" target="_blank" rel="noopener">#' + c.pr.number + '</a>' +
    (c.openPrCount > 1 ? ' <span style="color:var(--faint)">+' + (c.openPrCount-1) + '</span>' : '');
}
function ciCell(t){
  const c = t.ci;
  if (!t.repoUrl) return '<span style="color:var(--faint)">—</span>';
  if (!c) return '<span style="color:var(--faint)">loading…</span>';
  if (c.error || c.state === 'error') return '<span class="err">error</span>';
  if (c.state === 'no-token') return '<span style="color:var(--faint)">no gh token</span>';
  if (c.state === 'no-pr') return '<span style="color:var(--faint)">no PR</span>';
  if (c.state === 'no-checks') return '<span style="color:var(--faint)">no checks</span>';
  const k = c.checks || {};
  const bits = [];
  if (k.success) bits.push('<span style="color:var(--green)">' + k.success + ' ok</span>');
  if (k.failure) bits.push('<span style="color:var(--red)">' + k.failure + ' fail</span>');
  if (k.running) bits.push('<span style="color:var(--amber)">' + k.running + ' running</span>');
  if (k.skipped) bits.push('<span style="color:var(--faint)">' + k.skipped + ' skip</span>');
  let out = bits.join(' <span style="color:var(--faint)">·</span> ');
  if (k.failing && k.failing.length) {
    out += '<div style="margin-top:3px">' + k.failing.map(f =>
      '<a href="' + f.url + '" target="_blank" rel="noopener" class="err" style="font-size:10.5px">' +
      esc(f.name) + '</a>').join('<span style="color:var(--faint)">, </span>') + '</div>';
  }
  return out;
}

// ---------------------------------------------------------------- status
async function tick(){
  let d;
  try { d = await (await fetch('/api/status')).json(); }
  catch { $('pill').className = 'pill dead'; $('pilltxt').textContent = 'unreachable'; return; }

  const ac = d.config?.autoClaim || {};
  const claims = d.claims || {};
  const proj = (d.projects || [])[0] || {};
  const av = proj.availability || {};
  const held = proj.held;

  // header
  const stale = d.lastPollAgoSec != null && d.lastPollAgoSec > Math.max(30, (d.config.pollIntervalSeconds||90)*4);
  $('pill').className = 'pill ' + (d.alive ? 'live' : stale ? 'warn' : 'dead');
  $('pilltxt').textContent = d.alive ? 'running' : stale ? 'stale' : 'down';
  $('clock').textContent = nowIst() + ' IST · up ' + upStr(d.uptimeSec) + ' · polled ' + agoStr(d.lastPollAgoSec);

  // on/off switch
  const paused = !!(d.pause && d.pause.paused);
  const pb = $('powerBtn');
  pb.dataset.state = paused ? 'off' : 'on';
  $('powerTxt').textContent = paused ? 'Claiming OFF' : 'Claiming ON';
  pb.title = paused
    ? 'Auto-claim is paused. Monitoring and alerts still run. Click to resume.'
    : 'Auto-claim is live. Click to pause claiming (monitoring keeps running).';

  // banners
  const b = [];
  if (paused) {
    b.push([
      'warn',
      'Auto-claim is switched OFF.',
      'The bot is still polling and will still alert you, but it will not claim anything.' +
        (d.pause.since ? ' Paused ' + agoStr(Math.round((d.now - d.pause.since) / 1000)) + '.' : ''),
    ]);
  }
  if (!d.alive) b.push(['err','Bot is not polling.','Last poll ' + agoStr(d.lastPollAgoSec) + '. Check that the scheduled task is running on the PC.']);
  if (d.sessionExpiredAlert) b.push(['err','Portal session expired.','Run <code>npm run login</code> on the PC to sign back in.']);
  if (d.stateLoadFailed) b.push(['err','State file unreadable.','Auto-claim is paused until it recovers.']);
  if (d.health?.rateLimited > 0) b.push(['warn','Rate limited by the portal ' + d.health.rateLimited + '&times; in the last hour.','The bot backs off automatically, but claims may be delayed.']);
  if (held && held.reworkCount > 0) b.push(['warn', held.reworkCount + ' of your ' + held.count + ' tasks need a fix.','They occupy claim slots until you submit them. The bot cannot clear these for you.']);
  if (held && held.freeSlots === 0) b.push(['warn','All claim slots are full (' + held.count + '/' + ac.maxConcurrentClaimed + ').','The bot will not claim again until a slot frees up.']);
  $('banners').innerHTML = b.map(([k,t,s]) => '<div class="banner ' + k + '"><div><b>' + t + '</b> ' + s + '</div></div>').join('');

  // stats
  const availNow = proj.tasksListed || 0;
  const stats = [
    ['Auto-claim', ac.enabled ? (ac.dryRun ? 'Dry-run' : 'Live') : 'Off',
      ac.enabled ? (ac.dryRun ? 'not actually claiming' : 'claiming for real') : 'notify only',
      ac.enabled ? (ac.dryRun ? 'amber' : 'green') : ''],
    ['Available now', availNow || (proj.hasClaimable ? 'yes' : 'None'),
      availNow ? 'claimable on ' + esc(proj.name||'') : 'last ' + agoStr(av.lastAvailableAgoSec),
      availNow ? 'green' : ''],
    ['Holding', held ? held.count + ' / ' + (ac.maxConcurrentClaimed ?? '—') : '—',
      held ? (held.freeSlots + ' slot' + (held.freeSlots===1?'':'s') + ' free' + (held.reworkCount ? ' · ' + held.reworkCount + ' need fixing' : '')) : 'unknown',
      held && held.freeSlots === 0 ? 'red' : held && held.reworkCount ? 'amber' : 'cyan'],
    ['Claims today', (claims.today ?? '—') + (ac.maxClaimsPerDay ? ' / ' + ac.maxClaimsPerDay : ''),
      claims.remainingToday != null ? claims.remainingToday + ' left today' : '', 'green'],
    ['Claims all-time', claims.total ?? '—', claims.last ? 'last ' + agoStr(Math.round((d.now - Date.parse(claims.last))/1000)) : 'none yet', 'blue'],
    ['Poll cadence', (d.health?.medianPollGapSec ?? d.config.pollIntervalSeconds ?? '—') + 's',
      'configured ' + (d.config.pollIntervalSeconds ?? '—') + 's', 'violet'],
  ];
  $('stats').innerHTML = stats.map(([k,v,sub,cls]) =>
    '<div class="stat ' + (cls||'') + '"><div class="k">' + k + '</div><div class="v">' + esc(v) +
    '</div><div class="sub">' + (sub||'') + '</div></div>').join('');

  // availability
  let a = '';
  if (av.open) {
    a += '<div class="banner warn" style="margin-bottom:14px"><div><b>Tasks are available right now.</b> ' +
      'Open for ' + durStr(av.open.openMs) + ', peak ' + av.open.peak + ' task' + (av.open.peak===1?'':'s') + '.</div></div>';
  }
  a += '<dl style="margin-bottom:14px">' + [
    ['Last time tasks were available', av.lastAvailableAt ? fmtTime(av.lastAvailableAt) + ' &middot; ' + agoStr(av.lastAvailableAgoSec) : 'never recorded'],
    ['Availability windows (24h)', av.windows24h ?? 0],
    ['Portal had work (24h)', (av.uptimePct24h ?? 0) + '%'],
    ['Last check', agoStr(proj.lastCheckedAgoSec)],
    ['Last claim verdict', proj.lastClaimVerdict
      ? esc(proj.lastClaimVerdict.verdict) + ' &middot; ' + fmtClockSec(proj.lastClaimVerdict.at) +
        ' <span class="meta">(' + agoStr(Math.round((d.now-proj.lastClaimVerdict.at)/1000)) + ')</span>'
      : '—'],
  ].map(([k,v]) => '<dt>' + k + '</dt><dd>' + v + '</dd>').join('') + '</dl>';

  const w = av.windows || [];
  a += w.length
    ? '<div class="scroll"><table><thead><tr><th>Window opened</th><th>Lasted</th><th>Peak</th><th>Claimed</th></tr></thead><tbody>' +
      w.slice(0,14).map(x =>
        '<tr><td>' + fmtTime(x.start) + '</td><td>' + durStr(x.durationMs) + '</td><td>' + x.peak +
        '</td><td' + (x.claims ? '' : ' class="err"') + '>' + x.claims + '</td></tr>').join('') +
      '</tbody></table></div>'
    : '<div class="empty">No completed availability windows recorded yet</div>';
  $('avail').innerHTML = a;

  // held tasks
  const STATUS_LABEL = {
    task_in_progress: 'In progress',
    task_fix_in_progress: 'Fixing',
    task_needs_fixing: 'Needs fix',
    task_upgraded_needs_fixing: 'Needs fix',
  };
  $('heldcount').textContent = held ? held.count + (ac.maxConcurrentClaimed ? ' / ' + ac.maxConcurrentClaimed : '') : '';
  $('held').innerHTML = held && held.tasks.length
    ? '<div class="scroll"><table><thead><tr><th>Task</th><th>Status</th><th>Build</th>' +
      '<th>GitHub PR</th><th>Pipeline checks</th><th>Held for</th><th>Deadline</th></tr></thead><tbody>' +
      held.tasks.map(t => {
        const over = t.remainingMs != null && t.remainingMs <= 0;
        const soon = t.remainingMs != null && t.remainingMs > 0 && t.remainingMs < 2*3600*1000;
        return '<tr>' +
          '<td><a href="' + t.url + '" target="_blank" rel="noopener">' + esc(t.short) + '</a></td>' +
          '<td><span class="tag ' + (t.rework ? 'fix' : 'on') + '">' +
            esc(STATUS_LABEL[t.status] || t.status || '?') + '</span></td>' +
          '<td>' + (t.build === 'passing'
              ? '<span style="color:var(--green)">passing</span>'
              : t.build === 'failing' ? '<span style="color:var(--red)">failing</span>'
              : '<span style="color:var(--faint)">—</span>') + '</td>' +
          '<td>' + prCell(t) + '</td>' +
          '<td>' + ciCell(t) + '</td>' +
          '<td>' + (t.heldMs != null ? (t.heldExact ? '' : '~') + durStr(t.heldMs) : '—') + '</td>' +
          '<td class="' + (over ? 'err' : '') + '"' + (soon ? ' style="color:var(--amber)"' : '') + '>' +
            (t.remainingMs == null ? '—' : over ? 'overdue ' + durStr(-t.remainingMs) : durStr(t.remainingMs) + ' left') +
          '</td></tr>';
      }).join('') +
      '</tbody></table></div>' +
      '<div style="margin-top:11px;font-size:11.5px;color:var(--faint)">' +
      held.count + ' held &middot; ' + held.reworkCount + ' flagged for rework &middot; ' +
      (held.freeSlots != null ? held.freeSlots + ' slot' + (held.freeSlots===1?'':'s') + ' free &middot; ' : '') +
      'none submitted (submitting removes a task from this list) &middot; read ' + agoStr(held.ageSec) +
      '<br>“~” means the bot inferred the start time because the task was already held when it started watching.' +
      '</div>'
    : '<div class="empty">' + (held ? 'Holding nothing right now' : 'Held-task list not read yet') + '</div>';

  // claims by day
  const days = claims.byDay || [];
  const max = Math.max(1, ...days.map(x => x.count));
  $('days').innerHTML = days.length
    ? '<div class="bars">' + days.slice(0,10).map(x =>
        '<div class="bar"><span class="d">' + dayLabel(x.day) + '</span>' +
        '<span class="t"><i style="width:' + Math.round(x.count/max*100) + '%"></i></span>' +
        '<span class="n">' + x.count + '</span></div>').join('') + '</div>'
    : '<div class="empty">No claims recorded yet</div>';

  // config
  const hrs = ac.activeHours ? (ac.activeHours.start + '–' + ac.activeHours.end) : 'always';
  $('cfg').innerHTML = [
    ['Status', ac.enabled ? (ac.dryRun ? '<span class="tag dry">dry-run</span>' : '<span class="tag on">live</span>') : '<span class="tag off">off</span>'],
    ['Max / day', ac.maxClaimsPerDay ?? '—'],
    ['Max held at once', ac.maxConcurrentClaimed ?? '—'],
    ['Min gap between claims', (ac.minSecondsBetweenClaims ?? '—') + 's'],
    ['Active hours', hrs],
    ['Watching', (d.config.projects||[]).map(p=>esc(p.name)).join(', ') || '—'],
    ['Claimer lock', d.lock ? ('pid ' + d.lock.pid + ' &middot; ' + agoStr(d.lock.ageSec)) : 'none'],
  ].map(([k,v]) => '<dt>' + k + '</dt><dd>' + v + '</dd>').join('');

  // claim allowance — the rolling 24h window that decides if a claim can win
  const cw = d.claimWindow || {};
  const capHrs = (s) => (s == null ? '&mdash;' : (s / 3600).toFixed(1) + 'h');
  const blocked = cw.atCap || cw.atConcurrentCap;
  $('allow').innerHTML = [
    ['Claimed in 24h', (cw.used ?? '—') + ' / ' + (cw.cap ?? '—') +
      (cw.atCap ? ' <span class="err">full</span>' : '')],
    ['Held right now', (cw.held ?? '—') + ' / ' + (cw.concurrentCap ?? '—') +
      (cw.atConcurrentCap ? ' <span class="err">full</span>' : '')],
    ['Blind claim', !d.config?.autoClaim?.blindClaim
      ? '<span class="warn">off</span> <span class="meta">(targeted claims only)</span>'
      : cw.blindBlocked
        ? '<span class="err">blocked</span> <span class="meta">&mdash; submit your ' +
          cw.reworkHeld + ' rework task' + (cw.reworkHeld === 1 ? '' : 's') + ' to re-enable</span>'
        : '<span class="ok">on</span> <span class="meta">(claims past the stale listing)</span>'],
    ['Status', blocked
      ? '<span class="err">cannot claim &mdash; ' +
        (cw.atCap ? '24h allowance used' : 'holding the maximum') + '</span>'
      : '<span class="ok">can claim</span>'],
    ['Next 24h slot', cw.atCap
      ? fmtClockSec(cw.nextSlotAt) + ' <span class="meta">(in ' + capHrs(cw.nextSlotInSec) + ')</span>'
      : 'available now'],
  ].map(([k,v]) => '<dt>' + k + '</dt><dd>' + v + '</dd>').join('');

  // drop schedule — the grid the bot aims its request budget at
  const sc = d.schedule || {};
  $('sched').innerHTML = [
    ['Status', sc.locked
      ? '<span class="ok">locked</span>'
      : '<span class="warn">learning</span> (uniform polling)'],
    ['Period', sc.periodMin != null ? 'every ' + sc.periodMin + ' min' : '&mdash;'],
    ['Drop at', sc.phaseSec != null ? '+' + sc.phaseSec + 's past the boundary' : '&mdash;'],
    ['Jitter', sc.spreadSec != null ? '&plusmn;' + sc.spreadSec + 's' : '&mdash;'],
    ['Next drop', sc.nextDropAt != null
      ? fmtClockSec(sc.nextDropAt) + ' <span class="meta">(in ' + sc.nextDropInSec + 's)</span>'
      : '&mdash;'],
    ['Drops at', sc.periodMin != null ? 'every ' + sc.periodMin + ' min, +' + sc.phaseSec + 's past the mark' : '&mdash;'],
    ['Arrivals seen', (sc.samples ?? 0) + (sc.inliers != null ? ' (' + sc.inliers + ' on-grid)' : '')],
  ].map(([k,v]) => '<dt>' + k + '</dt><dd>' + v + '</dd>').join('');

  // health
  const h = d.health || {};
  $('health').innerHTML = [
    ['Polls', h.polls ?? '—'],
    ['Median gap', (h.medianPollGapSec ?? '—') + 's'],
    ['Claims', h.claims ?? 0],
    ['Notifications sent', h.notifies ?? 0],
    ['Rate limited', (h.rateLimited ?? 0) > 0 ? '<span class="err">' + h.rateLimited + '</span>' : '0'],
    ['Errors', (h.errors ?? 0) > 0 ? '<span class="err">' + h.errors + '</span>' : '0'],
    ['Restarts', h.restarts ?? 0],
    ['API budget', h.budget ? (h.budget.used + ' / ' + h.budget.limit + ' per min') : '—'],
    ['Uptime', upStr(d.uptimeSec)],
  ].map(([k,v]) => '<dt>' + k + '</dt><dd>' + v + '</dd>').join('');

  $('foot').textContent =
    'log ' + (d.logSizeBytes != null ? (d.logSizeBytes/1048576).toFixed(1) + ' MB' : '?') +
    '  ·  started ' + (d.startedAt ? fmtTime(d.startedAt) : '?') + ' IST' +
    '  ·  heartbeat ' + agoStr(d.lastHeartbeatAt ? Math.round((d.now - d.lastHeartbeatAt)/1000) : null) +
    '  ·  refreshes every 4s';
}

// ---------------------------------------------------------------- log
async function tickLog(){
  if ($('pause').checked) return;
  const q = $('q').value.trim();
  const polls = $('polls').checked ? '1' : '0';
  let r;
  try { r = await (await fetch('/api/logs?limit=400&polls=' + polls + '&q=' + encodeURIComponent(q))).json(); }
  catch { return; }
  const el = $('log');
  const atTop = el.scrollTop < 24;
  el.innerHTML = (r.lines || []).map(e =>
    '<div class="line k-' + e.kind + '"><time>' + fmtShort(e.ts) + '</time><span class="m">' + esc(e.text) + '</span></div>'
  ).join('') || '<div class="empty">Nothing matches</div>';
  if (atTop) el.scrollTop = 0;
}

let t1, t2;
function start(){
  tick(); tickLog();
  clearInterval(t1); clearInterval(t2);
  t1 = setInterval(tick, 4000);
  t2 = setInterval(tickLog, 4000);
}
$('powerBtn').addEventListener('click', async () => {
  const btn = $('powerBtn');
  const turningOff = btn.dataset.state === 'on';
  // Single line on purpose: this whole page is a JS template literal, so a \\n
  // here would be unescaped into a real newline and break the string.
  if (turningOff && !confirm('Pause auto-claiming? The bot keeps monitoring and alerting, it just stops claiming.')) return;
  btn.disabled = true;
  $('powerTxt').textContent = turningOff ? 'Pausing…' : 'Resuming…';
  try {
    await fetch('/api/pause', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ paused: turningOff }),
    });
  } catch (e) {
    alert('Could not reach the bot: ' + e);
  }
  btn.disabled = false;
  tick();
});

$('q').addEventListener('input', () => { clearTimeout(window._d); window._d = setTimeout(tickLog, 250); });
$('polls').addEventListener('change', tickLog);
// Stop hammering the server while the tab is in the background on a phone.
document.addEventListener('visibilitychange', () => {
  if (document.hidden) { clearInterval(t1); clearInterval(t2); } else start();
});
start();
</script>
</body>
</html>`;
