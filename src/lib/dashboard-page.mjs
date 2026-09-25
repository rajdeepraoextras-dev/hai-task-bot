// The dashboard's single HTML page. Kept apart from dashboard.mjs so the data
// layer stays readable. All data arrives via /api/status and /api/logs.
// Mobile-first: this is meant to be checked from a phone.
//
// Two modes share one page:
//   served  - the bot serves it at /; API calls are same-origin.
//   static  - the copy on GitHub Pages. It learns the bot's current origin from
//             endpoint.json next to it, keeps the access token (from the URL
//             fragment, then localStorage) and sends it as a header.
//
// Everything is Poppins, numbers included. Large standalone figures use the
// font's proportional digits; columns of numbers use tabular digits so they
// align. Status is never colour alone: every state carries a word or an icon.

const HEAD = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="theme-color" content="#0c1017">
<title>HAI Task Bot</title>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Poppins:wght@400;500;600;700&display=swap" rel="stylesheet">
<style>
:root{
  color-scheme:dark;
  --bg:#06080c; --bg2:#0b0f16; --panel:#0f141d; --panel2:#151c28; --line:#1e2735; --line2:#2b3749;
  --fg:#eef2f8; --fg2:#aeb8c8; --dim:#818c9e; --faint:#5a6474;
  --blue:#3d8bf2; --blue-soft:#69a6f7; --violet:#8f83ea; --aqua:#22b892;
  --good:#22c55e; --warn:#f0a92a; --crit:#e5484d;
  --r:14px; --r2:10px;
  --font:Poppins,system-ui,-apple-system,"Segoe UI",sans-serif;
}
*{box-sizing:border-box}
html{background:var(--bg)}
body{margin:0;color:var(--fg);font:14px/1.55 var(--font);font-weight:400;padding:20px 16px 60px;
  -webkit-font-smoothing:antialiased;font-variant-numeric:tabular-nums;
  background:
    radial-gradient(900px 420px at 8% -8%,rgba(61,139,242,.13),transparent 62%),
    radial-gradient(700px 360px at 102% -2%,rgba(143,131,234,.10),transparent 58%),
    radial-gradient(circle at 1px 1px,rgba(255,255,255,.028) 1px,transparent 0) 0 0/22px 22px,
    var(--bg)}
.wrap{max-width:1240px;margin:0 auto}
h1{font-size:18px;font-weight:600;margin:0;letter-spacing:-.015em;line-height:1.2}
h2{font-size:11px;font-weight:600;margin:0 0 14px;color:var(--dim);text-transform:uppercase;letter-spacing:.11em;
  display:flex;align-items:center;gap:9px}
h2 .hint{margin-left:auto;text-transform:none;letter-spacing:0;font-weight:400;color:var(--faint);font-size:11px}
a{color:var(--blue-soft);text-decoration:none}
a:hover{text-decoration:underline}
.num{font-variant-numeric:tabular-nums}

/* header */
header{display:flex;align-items:center;gap:9px;flex-wrap:wrap;margin-bottom:16px}
.brand{display:flex;align-items:center;gap:11px;margin-right:4px}
.mark{width:32px;height:32px;border-radius:9px;background:linear-gradient(140deg,var(--blue),var(--violet));
  box-shadow:0 5px 16px rgba(61,139,242,.32);position:relative;flex:none}
.mark::after{content:"";position:absolute;inset:8px;border-radius:4px;border:2px solid rgba(255,255,255,.9);
  border-right-color:transparent;transform:rotate(-45deg)}
.brand .tag{font-size:11px;color:var(--dim);margin-top:1px}
.pill{display:inline-flex;align-items:center;gap:7px;padding:6px 12px;border-radius:999px;font-size:12px;font-weight:500;
  background:var(--panel);border:1px solid var(--line);color:var(--fg2);line-height:1.2}
.dot{width:7px;height:7px;border-radius:50%;background:var(--faint);flex:none}
.pill.live .dot{background:var(--good);box-shadow:0 0 0 3px rgba(34,197,94,.18);animation:pulse 2.4s ease-in-out infinite}
.pill.warn .dot{background:var(--warn)} .pill.dead .dot{background:var(--crit)}
.pill.live{color:#6ee7a0} .pill.warn{color:var(--warn)} .pill.dead{color:#f4868a}
@keyframes pulse{50%{box-shadow:0 0 0 7px rgba(34,197,94,0)}}
.spacer{flex:1}
button.power{cursor:pointer;font-family:var(--font);font-weight:500;transition:all .15s}
button.power[data-state="on"]{color:#6ee7a0;border-color:rgba(34,197,94,.4)}
button.power[data-state="off"]{color:var(--warn);border-color:rgba(240,169,42,.5);background:rgba(240,169,42,.1)}
button.power:disabled{opacity:.5;cursor:wait}
button.power:hover:not(:disabled){background:rgba(255,255,255,.06)}
.pill.link{color:var(--blue-soft)} .pill.link .arr{transition:transform .15s} .pill.link:hover .arr{transform:translateX(2px)}
.meta{font-size:12px;color:var(--faint)}

/* banners */
.banner{padding:12px 15px;border-radius:var(--r2);margin-bottom:11px;font-size:13px;border:1px solid;display:flex;gap:10px;align-items:flex-start}
.banner .ico{flex:none;font-size:15px;line-height:1.4}
.banner.err{background:rgba(229,72,77,.1);border-color:rgba(229,72,77,.42);color:#ffb0b3}
.banner.warn{background:rgba(240,169,42,.09);border-color:rgba(240,169,42,.4);color:#ffd591}
.banner.info{background:rgba(61,139,242,.1);border-color:rgba(61,139,242,.36);color:#bdd8fb}
.banner b{font-weight:600;color:var(--fg)}

/* hero: the one question the page exists to answer */
.hero{display:grid;gap:12px;grid-template-columns:1fr;margin-bottom:13px}
@media(min-width:900px){.hero{grid-template-columns:minmax(300px,1.05fr) 2fr}}
.hero-main{background:linear-gradient(155deg,rgba(61,139,242,.16),rgba(143,131,234,.06) 55%,transparent),var(--panel);
  border:1px solid var(--line2);border-radius:var(--r);padding:20px 22px;position:relative;overflow:hidden;
  display:flex;align-items:center;gap:20px;min-height:158px}
.hero-main::before{content:"";position:absolute;left:0;right:0;top:0;height:1px;
  background:linear-gradient(90deg,transparent,rgba(61,139,242,.7),rgba(143,131,234,.5),transparent)}
.hero-txt{min-width:0;flex:1}
.hero-main .k{font-size:11px;color:var(--dim);text-transform:uppercase;letter-spacing:.1em;font-weight:500}
.hero-v{font-size:52px;font-weight:600;letter-spacing:-.035em;line-height:1.02;margin:7px 0 5px;color:var(--fg);
  white-space:nowrap;
  font-variant-numeric:proportional-nums}
.hero-v.small{font-size:30px;letter-spacing:-.02em}
/* "6h 37m" carries more glyphs than an mm:ss clock and must still fit one line. */
.hero-v.med{font-size:36px;letter-spacing:-.02em}
.hero-main .sub{font-size:12.5px;color:var(--fg2);line-height:1.5}
.hero-main .sub b{color:var(--fg);font-weight:600}
.hero-main.waiting{background:linear-gradient(155deg,rgba(240,169,42,.15),rgba(240,169,42,.04) 55%,transparent),var(--panel);
  border-color:rgba(240,169,42,.35)}
.hero-main.waiting::before{background:linear-gradient(90deg,transparent,rgba(240,169,42,.75),transparent)}
.hero-main.waiting .hero-v{color:#ffce7a}
/* countdown ring */
.ring{flex:none;width:86px;height:86px;position:relative;display:grid;place-items:center}
.ring svg{position:absolute;inset:0;transform:rotate(-90deg)}
.ring circle{fill:none;stroke-width:6;stroke-linecap:round}
.ring .bgc{stroke:rgba(255,255,255,.07)}
.ring .fgc{stroke:var(--blue);transition:stroke-dashoffset .5s linear,stroke .3s}
.hero-main.waiting .ring .fgc{stroke:var(--warn)}
.ring .lbl{font-size:10.5px;color:var(--dim);font-weight:500;text-align:center;line-height:1.25;z-index:1}
@media(max-width:420px){.ring{display:none}}

/* kpi tiles */
.stats{display:grid;gap:11px;grid-template-columns:repeat(auto-fit,minmax(148px,1fr))}
.stat{background:var(--panel);border:1px solid var(--line);border-radius:var(--r);padding:14px 15px;min-height:98px;
  position:relative;transition:border-color .15s}
.stat:hover{border-color:var(--line2)}
.stat .k{font-size:10.5px;color:var(--dim);text-transform:uppercase;letter-spacing:.08em;font-weight:500;
  display:flex;align-items:center;gap:6px}
.stat .k::before{content:"";width:6px;height:6px;border-radius:2px;background:var(--faint);flex:none}
.stat.good .k::before{background:var(--good)} .stat.warn .k::before{background:var(--warn)}
.stat.crit .k::before{background:var(--crit)} .stat.blue .k::before{background:var(--blue)}
.stat.violet .k::before{background:var(--violet)} .stat.aqua .k::before{background:var(--aqua)}
.stat .v{font-size:27px;font-weight:600;margin-top:7px;letter-spacing:-.025em;line-height:1.12;color:var(--fg)}
.stat .v small{font-size:13px;font-weight:400;color:var(--dim);letter-spacing:0;margin-left:3px}
.stat .sub{font-size:11px;color:var(--dim);margin-top:4px;line-height:1.4}

/* layout */
.grid{display:grid;gap:12px;grid-template-columns:1fr}
@media(min-width:900px){.grid.two{grid-template-columns:1fr 1fr}.grid.three{grid-template-columns:repeat(3,1fr)}}
.card{background:var(--panel);border:1px solid var(--line);border-radius:var(--r);padding:17px 18px;margin-bottom:12px;
  position:relative;overflow:hidden}
.card::before{content:"";position:absolute;left:0;right:0;top:0;height:1px;
  background:linear-gradient(90deg,transparent,rgba(255,255,255,.07),transparent)}
.card.accent::before{background:linear-gradient(90deg,transparent,rgba(61,139,242,.5),transparent)}
.card.alert{border-color:rgba(240,169,42,.4)}
.card.alert::before{background:linear-gradient(90deg,transparent,rgba(240,169,42,.6),transparent)}

/* Network - link health right now, sized to be read at a glance */
.netcard{padding:20px 22px}
.cc-head{display:flex;align-items:center;gap:15px;margin-bottom:13px}
.cc-badge{flex:none;min-width:74px;padding:9px 14px;border-radius:12px;text-align:center;
  font-size:14px;font-weight:700;letter-spacing:.06em;text-transform:uppercase;
  background:rgba(120,130,150,.14);color:var(--dim);border:1px solid var(--line)}
.cc-title h2{margin:0;font-size:17px;font-weight:600}
.cc-when{font-size:12px;color:var(--faint);margin-top:2px}
.cc-headline{font-size:20px;font-weight:600;line-height:1.38;color:var(--fg);letter-spacing:-.015em}
.cc-metrics{display:flex;flex-wrap:wrap;gap:9px;margin-top:15px}
.cc-metric{background:rgba(255,255,255,.04);border:1px solid var(--line);border-radius:10px;
  padding:8px 13px;min-width:78px}
.cc-metric .mk{font-size:10.5px;color:var(--faint);text-transform:uppercase;letter-spacing:.055em}
.cc-metric .mv{font-size:19px;font-weight:600;font-variant-numeric:tabular-nums;line-height:1.28}
.cc-notes{margin:15px 0 0;padding:0;list-style:none;display:grid;gap:8px}
.cc-notes li{font-size:13px;color:var(--fg2);line-height:1.5;padding-left:16px;position:relative}
.cc-notes li::before{content:"";position:absolute;left:3px;top:8px;width:5px;height:5px;
  border-radius:50%;background:var(--dim)}
/* grades */
.netcard.v-good{border-color:rgba(34,197,94,.32)}
.netcard.v-good::before{background:linear-gradient(90deg,transparent,rgba(34,197,94,.6),transparent)}
.netcard.v-good .cc-badge{background:rgba(34,197,94,.16);color:#6ee7a0;border-color:rgba(34,197,94,.34)}
.netcard.v-fair{border-color:rgba(240,169,42,.4)}
.netcard.v-fair::before{background:linear-gradient(90deg,transparent,rgba(240,169,42,.6),transparent)}
.netcard.v-fair .cc-badge{background:rgba(240,169,42,.16);color:var(--warn);border-color:rgba(240,169,42,.38)}
.netcard.v-poor{border-color:rgba(229,72,77,.45)}
.netcard.v-poor::before{background:linear-gradient(90deg,transparent,rgba(229,72,77,.7),transparent)}
.netcard.v-poor .cc-badge{background:rgba(229,72,77,.18);color:#f4868a;border-color:rgba(229,72,77,.42)}
/* Not enough samples yet, or the probe stopped: never show a green grade. */
.netcard.v-unknown{border-color:rgba(120,130,150,.3)}
.netcard.v-unknown::before{background:linear-gradient(90deg,transparent,rgba(255,255,255,.07),transparent)}
.netcard.v-unknown .cc-badge{background:rgba(120,130,150,.14);color:var(--dim);border-color:var(--line)}
.netcard.v-unknown .cc-headline{color:var(--dim)}
.netcard.v-unknown .cc-metric .mv{color:var(--dim)}
@media(max-width:560px){
  .cc-headline{font-size:17px}
  .cc-head{gap:11px}
  .cc-badge{min-width:62px;padding:7px 10px;font-size:12.5px}
}

/* definition list */
dl{display:grid;grid-template-columns:auto 1fr;gap:9px 16px;margin:0;font-size:13px}
dt{color:var(--dim)} dd{margin:0;text-align:right;color:var(--fg2)}
dd b{color:var(--fg);font-weight:600}
.tag{display:inline-flex;align-items:center;gap:5px;padding:2px 9px;border-radius:999px;font-size:11px;font-weight:500;line-height:1.6}
.tag.on{background:rgba(34,197,94,.15);color:#6ee7a0}
.tag.off{background:rgba(129,140,158,.16);color:var(--fg2)}
.tag.dry,.tag.fix{background:rgba(240,169,42,.16);color:var(--warn)}
.ok{color:#6ee7a0} .warn{color:var(--warn)} .err{color:#f4868a} .muted{color:var(--faint)}

/* meters */
.meter{margin-top:11px}
.meter .row{display:flex;justify-content:space-between;font-size:11.5px;color:var(--dim);margin-bottom:6px}
.meter .row b{color:var(--fg);font-weight:600}
.meter .track{height:7px;border-radius:4px;background:rgba(255,255,255,.06);overflow:hidden}
.meter .track i{display:block;height:100%;border-radius:4px;background:linear-gradient(90deg,var(--blue),var(--violet));transition:width .45s ease}
.meter.full .track i{background:linear-gradient(90deg,var(--warn),#f5c563)}
.meter.good .track i{background:linear-gradient(90deg,var(--good),#5ddd92)}

/* split figure row, for win-rate style panels */
.figs{display:grid;grid-template-columns:repeat(auto-fit,minmax(88px,1fr));gap:12px;margin-bottom:4px}
.fig{background:var(--bg2);border:1px solid var(--line);border-radius:var(--r2);padding:11px 12px}
.fig .n{font-size:21px;font-weight:600;letter-spacing:-.02em;color:var(--fg);line-height:1.15}
.fig .n.good{color:#6ee7a0} .fig .n.warn{color:var(--warn)} .fig .n.err{color:#f4868a}
.fig .l{font-size:10.5px;color:var(--dim);text-transform:uppercase;letter-spacing:.07em;margin-top:3px}

/* tables */
table{width:100%;border-collapse:collapse;font-size:12.5px}
th{text-align:left;color:var(--dim);font-weight:500;font-size:10.5px;text-transform:uppercase;letter-spacing:.07em;padding:0 10px 9px 0}
td{padding:9px 10px 9px 0;border-top:1px solid var(--line);vertical-align:top;color:var(--fg2)}
td a{color:var(--blue-soft)}
tr:hover td{background:rgba(255,255,255,.02)}
th:last-child,td:last-child{text-align:right;padding-right:0}
.scroll{overflow-x:auto;-webkit-overflow-scrolling:touch}
.idcell{display:flex;align-items:center;gap:6px}
.idcell a{word-break:break-all;line-height:1.35}
.copy{flex:none;cursor:pointer;border:1px solid var(--line);background:var(--panel2);color:var(--dim);
  border-radius:6px;padding:1px 6px;font-size:10.5px;font-family:var(--font);line-height:1.6;transition:all .12s}
.copy:hover{color:var(--fg);border-color:var(--line2);background:var(--bg2)}
.copy.done{color:#6ee7a0;border-color:rgba(34,197,94,.45)}
.sub-id{font-size:10.5px;color:var(--faint);margin-top:2px;word-break:break-all}

/* claims by day */
.bars{display:flex;flex-direction:column;gap:7px}
.bar{display:grid;grid-template-columns:92px 1fr 32px;align-items:center;gap:10px;font-size:12px;padding:2px 4px;border-radius:6px}
.bar:hover{background:rgba(255,255,255,.03)}
.bar .d{color:var(--dim)}
.bar .t{height:7px;background:rgba(255,255,255,.06);border-radius:4px;overflow:hidden}
.bar .t i{display:block;height:100%;background:linear-gradient(90deg,var(--blue),var(--violet));border-radius:0 4px 4px 0;min-width:2px}
.bar .n{text-align:right;color:var(--fg);font-weight:500}

/* log */
.logbar{display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-bottom:11px}
.logbar input{flex:1;min-width:130px;padding:8px 12px;border-radius:9px;border:1px solid var(--line);background:var(--bg2);color:var(--fg);font-size:13px;font-family:var(--font)}
.logbar input:focus{outline:none;border-color:var(--blue)}
.logbar label{display:inline-flex;align-items:center;gap:6px;font-size:12.5px;color:var(--dim);cursor:pointer}
.log{max-height:460px;overflow:auto;border-radius:var(--r2);background:var(--bg2);border:1px solid var(--line);padding:10px;font-size:12px;line-height:1.6;-webkit-overflow-scrolling:touch}
.line{display:flex;gap:10px;padding:2px 6px;border-radius:5px;white-space:pre-wrap;word-break:break-word}
.line:hover{background:rgba(255,255,255,.035)}
.line time{color:var(--faint);flex:none;font-size:11.5px}
.line .m{flex:1;min-width:0;color:var(--fg2)}
.k-claim .m{color:#6ee7a0} .k-error .m{color:#f4868a}
.k-ratelimit .m{color:var(--warn)} .k-held .m{color:var(--warn)}
.k-blocked .m{color:var(--violet)} .k-lifecycle .m{color:var(--blue-soft)}
.k-notify .m{color:#5fd3c6} .k-poll .m{color:var(--faint)}

.empty{color:var(--faint);font-size:13px;padding:14px 0;text-align:center}
footer{margin-top:20px;font-size:11px;color:var(--faint);text-align:center}

/* static-mode gate */
#gate{position:fixed;inset:0;display:none;place-items:center;background:rgba(6,8,12,.94);z-index:50;padding:16px}
#gate.show{display:grid}
#gate form{background:var(--panel);border:1px solid var(--line2);border-radius:var(--r);padding:26px;width:min(360px,94vw)}
#gate h1{margin-bottom:4px}
#gate p{margin:0 0 16px;color:var(--dim);font-size:13px}
#gate input{width:100%;padding:11px 13px;border-radius:10px;border:1px solid var(--line);background:var(--bg2);color:var(--fg);font-size:15px;font-family:var(--font)}
#gate button{margin-top:12px;width:100%;padding:11px;border:0;border-radius:10px;background:linear-gradient(135deg,var(--blue),var(--violet));color:#fff;font-size:15px;font-weight:600;cursor:pointer;font-family:var(--font)}
#gateMsg{margin-top:10px;font-size:12.5px;color:var(--warn);min-height:18px}
</style>
</head>
<body>
<div class="wrap">
  <header>
    <div class="brand"><span class="mark"></span><div><h1>HAI Task Bot</h1><div class="tag" id="brandTag">watching the portal</div></div></div>
    <span id="pill" class="pill"><span class="dot"></span><span id="pilltxt">connecting</span></span>
    <button id="powerBtn" class="pill power" type="button">&#9211; <span id="powerTxt">&hellip;</span></button>
    <a id="prsLink" href="https://rajdeepraoextras-dev.github.io/pr-check-monitor/" target="_blank" rel="noopener" class="pill link">PR pipelines <span class="arr">&rarr;</span></a>
    <span class="spacer"></span>
    <span class="meta" id="clock"></span>
  </header>

  <div id="banners"></div>

  <section class="hero">
    <div class="hero-main" id="heroCard">
      <div class="ring" id="ring">
        <svg viewBox="0 0 86 86" aria-hidden="true">
          <circle class="bgc" cx="43" cy="43" r="37"></circle>
          <circle class="fgc" id="ringArc" cx="43" cy="43" r="37"
                  stroke-dasharray="232.5" stroke-dashoffset="232.5"></circle>
        </svg>
        <div class="lbl" id="ringLbl">drop<br>grid</div>
      </div>
      <div class="hero-txt">
        <div class="k" id="heroK">Next predicted drop</div>
        <div class="hero-v" id="heroV">&mdash;</div>
        <div class="sub" id="heroSub">learning the drop grid&hellip;</div>
      </div>
    </div>
    <div id="stats" class="stats"></div>
  </section>

  <section class="card netcard" id="projCard" style="display:none">
    <div class="cc-head">
      <div class="cc-badge" id="projBadge">&mdash;</div>
      <div class="cc-title">
        <h2>Projects</h2>
        <div class="cc-when" id="projWhen"></div>
      </div>
    </div>
    <div class="cc-headline" id="projHeadline"></div>
    <div class="cc-metrics" id="projMetrics"></div>
    <ul class="cc-notes" id="projNotes"></ul>
  </section>

  <section class="card netcard" id="netCard">
    <div class="cc-head">
      <div class="cc-badge" id="netBadge">&mdash;</div>
      <div class="cc-title">
        <h2>Network</h2>
        <div class="cc-when" id="netWhen">waiting for the first probe&hellip;</div>
      </div>
    </div>
    <div class="cc-headline" id="netHeadline">Measuring the link&hellip;</div>
    <div class="cc-metrics" id="netMetrics"></div>
    <ul class="cc-notes" id="netNotes"></ul>
  </section>

  <div class="grid two">
    <div class="card accent">
      <h2>Race record <span class="hint" id="raceWin">&mdash;</span></h2>
      <div class="figs" id="raceFigs"></div>
      <dl id="race"></dl>
    </div>
    <div class="card" id="allowCard">
      <h2>Claim allowance</h2>
      <dl id="allow"></dl>
      <div id="allowMeter"></div>
    </div>
  </div>

  <div class="card accent">
    <h2>Today &amp; outlook <span class="hint" id="fcHint">&mdash;</span></h2>
    <div class="figs" id="fcFigs"></div>
    <dl id="fc"></dl>
  </div>

  <div class="card accent">
    <h2>Daily rhythm <span class="hint" id="rhythmHint">&mdash;</span></h2>
    <div id="rhythm"></div>
    <dl id="rhythmDl"></dl>
  </div>

  <div class="card accent">
    <h2>Task pool <span class="hint" id="poolHint">recording&hellip;</span></h2>
    <div class="figs" id="poolFigs"></div>
    <dl id="pool"></dl>
    <div id="poolTop"></div>
  </div>

  <div class="card">
    <h2>Task availability</h2>
    <div id="avail"></div>
  </div>

  <div class="card">
    <h2>Tasks you hold <span class="hint" id="heldcount"></span></h2>
    <div id="held"></div>
  </div>

  <div class="grid two">
    <div class="card">
      <h2>Round-trip latency <span class="hint">the listing is the bottleneck</span></h2>
      <dl id="latency"></dl>
    </div>
    <div class="card" id="tuningCard">
      <h2>Throttle &amp; cooldown</h2>
      <dl id="tuning"></dl>
    </div>
  </div>

  <div class="grid two">
    <div class="card">
      <h2>Drop schedule</h2>
      <dl id="sched"></dl>
    </div>
    <div class="card">
      <h2>Claims by day</h2>
      <div id="days"></div>
    </div>
  </div>

  <div class="grid two">
    <div class="card">
      <h2>Health <span class="hint">last hour</span></h2>
      <dl id="health"></dl>
    </div>
    <div class="card">
      <h2>Configuration</h2>
      <dl id="cfg"></dl>
    </div>
  </div>

  <div class="card">
    <h2>Live log</h2>
    <div class="logbar">
      <input id="q" placeholder="Filter log&hellip;" autocomplete="off">
      <label><input type="checkbox" id="polls"> show polls</label>
      <label><input type="checkbox" id="pause"> pause</label>
    </div>
    <div class="log" id="log"></div>
  </div>

  <footer id="foot"></footer>
</div>

<div id="gate">
  <form id="gateForm">
    <h1>HAI Task Bot</h1>
    <p id="gateHint">Enter the dashboard access token from your Telegram link.</p>
    <input id="gateTok" type="password" placeholder="Access token" autocomplete="current-password" autofocus>
    <button type="submit">Open dashboard</button>
    <div id="gateMsg"></div>
  </form>
</div>
`;

const SCRIPT = `<script>
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));

// ---------------------------------------------------------------- transport
// Served by the bot: same-origin, cookie auth. Static (GitHub Pages): the bot
// origin comes from endpoint.json next to this page, the token travels as a
// header, and both are remembered in this browser only.
const STATIC = !!window.HAI_STATIC;
const LS_TOKEN = 'hai_dash_token';
let API = '';
let TOKEN = '';
let apiReady = !STATIC;

function loadToken(){
  try {
    const m = /[#&]k=([^&]+)/.exec(location.hash || '');
    if (m) {
      TOKEN = decodeURIComponent(m[1]);
      localStorage.setItem(LS_TOKEN, TOKEN);
      history.replaceState(null, '', location.pathname + location.search);
    } else {
      TOKEN = localStorage.getItem(LS_TOKEN) || '';
    }
  } catch (e) { /* storage unavailable: token lives for this page load only */ }
}
async function resolveApi(){
  if (!STATIC) return true;
  try {
    const r = await fetch('./endpoint.json?t=' + Date.now(), { cache: 'no-store' });
    const j = await r.json();
    API = String(j.url || '').replace(/\\/+$/, '');
    apiReady = !!API;
  } catch (e) { apiReady = false; }
  return apiReady;
}
function api(path, opts){
  opts = opts || {};
  const h = Object.assign({}, opts.headers || {});
  if (STATIC && TOKEN) h['x-dash-token'] = TOKEN;
  return fetch(API + path, Object.assign({}, opts, { headers: h, credentials: STATIC ? 'omit' : 'same-origin' }));
}
function showGate(msg){
  $('gate').classList.add('show');
  $('gateMsg').textContent = msg || '';
  setTimeout(() => $('gateTok').focus(), 50);
}
function hideGate(){ $('gate').classList.remove('show'); }
$('gateForm').addEventListener('submit', (e) => {
  e.preventDefault();
  const v = $('gateTok').value.trim();
  if (!v) return;
  TOKEN = v;
  try { localStorage.setItem(LS_TOKEN, v); } catch (err) { /* ignore */ }
  hideGate();
  tick(); tickLog();
});

// ---------------------------------------------------------------- formatting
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
  if (sec == null) return '\\u2014';
  if (sec < 3600) return Math.floor(sec/60) + 'm';
  if (sec < 86400) return Math.floor(sec/3600) + 'h ' + Math.floor(sec%3600/60) + 'm';
  return Math.floor(sec/86400) + 'd ' + Math.floor(sec%86400/3600) + 'h';
}
function mmss(ms){
  const s = Math.max(0, Math.round(ms/1000));
  const m = Math.floor(s/60), r = s % 60;
  return (m < 10 ? '0' : '') + m + ':' + (r < 10 ? '0' : '') + r;
}
// Every timestamp on this page is IST, pinned explicitly rather than left to
// the viewer locale: the bot, the drop grid and the fellow all work in IST, so
// a phone in another timezone would otherwise show times that line up with
// nothing the user can act on.
const IST = 'Asia/Kolkata';
const fmtTime = (v) => { const d = new Date(v); return isNaN(d) ? String(v) : d.toLocaleString('en-GB',
  {timeZone:IST,month:'short',day:'numeric',hour:'2-digit',minute:'2-digit',second:'2-digit',hour12:false}); };
const fmtShort = (v) => { const d = new Date(v); return isNaN(d) ? '' : d.toLocaleTimeString('en-GB',
  {timeZone:IST,hour:'2-digit',minute:'2-digit',second:'2-digit',hour12:false}); };
const fmtClock = (v) => { const d = new Date(v); return isNaN(d) ? '\\u2014' : d.toLocaleTimeString('en-GB',
  {timeZone:IST,hour:'2-digit',minute:'2-digit',hour12:false}) + ' IST'; };
const fmtClockSec = (v) => { const d = new Date(v); return isNaN(d) ? '\\u2014' : d.toLocaleTimeString('en-GB',
  {timeZone:IST,hour:'2-digit',minute:'2-digit',second:'2-digit',hour12:false}) + ' IST'; };
const dayLabel = (s) => { const d = new Date(s + 'T12:00:00Z'); return isNaN(d) ? s :
  d.toLocaleDateString('en-GB',{timeZone:IST,weekday:'short',month:'short',day:'numeric'}); };
const nowIst = () => new Date().toLocaleTimeString('en-GB',{timeZone:IST,hour:'2-digit',minute:'2-digit',second:'2-digit',hour12:false});

// A long value you will paste somewhere else: shown in full, linked, and
// copyable in one click. Truncating these was the whole complaint.
function copyCell(text, href, sub, copyVal){
  const link = href
    ? '<a href="' + href + '" target="_blank" rel="noopener">' + esc(text) + '</a>'
    : '<span>' + esc(text) + '</span>';
  return '<div class="idcell">' + link +
    '<button class="copy" type="button" data-copy="' + esc(copyVal != null ? copyVal : (href || text)) + '" title="Copy">copy</button></div>' +
    (sub ? '<div class="sub-id">' + esc(sub) + '</div>' : '');
}

// ---------------------------------------------------------------- cells
function prCell(t){
  if (!t.repoUrl) return '<span class="muted">\\u2014</span>';
  const c = t.ci;
  if (!c || !c.pr) {
    const name = t.repoUrl.split('/').pop().slice(0, 20);
    return '<a href="' + t.repoUrl + '" target="_blank" rel="noopener" class="muted">' + esc(name) + '</a>';
  }
  return '<a href="' + c.pr.url + '" target="_blank" rel="noopener">#' + c.pr.number + '</a>' +
    (c.openPrCount > 1 ? ' <span class="muted">+' + (c.openPrCount-1) + '</span>' : '');
}
function ciCell(t){
  const c = t.ci;
  if (!t.repoUrl) return '<span class="muted">\\u2014</span>';
  if (!c) return '<span class="muted">loading\\u2026</span>';
  if (c.error || c.state === 'error') return '<span class="err">\\u26A0 error</span>';
  if (c.state === 'no-token') return '<span class="muted">no gh token</span>';
  if (c.state === 'no-pr') return '<span class="muted">no PR</span>';
  if (c.state === 'no-checks') return '<span class="muted">no checks</span>';
  const k = c.checks || {};
  const bits = [];
  if (k.success) bits.push('<span class="ok">\\u2713 ' + k.success + ' ok</span>');
  if (k.failure) bits.push('<span class="err">\\u2717 ' + k.failure + ' fail</span>');
  if (k.running) bits.push('<span class="warn">\\u25CF ' + k.running + ' running</span>');
  if (k.skipped) bits.push('<span class="muted">' + k.skipped + ' skip</span>');
  let out = bits.join(' <span class="muted">\\u00B7</span> ');
  if (k.failing && k.failing.length) {
    out += '<div style="margin-top:3px">' + k.failing.map(f =>
      '<a href="' + f.url + '" target="_blank" rel="noopener" class="err" style="font-size:10.5px">' +
      esc(f.name) + '</a>').join('<span class="muted">, </span>') + '</div>';
  }
  return out;
}

// ---------------------------------------------------------------- hero
let heroNext = null;   // epoch ms of the next predicted drop
let heroPeriod = 0;    // ms between drops
let heroOpen = null;   // an availability window that is open right now
// Arc length of the ring, r=37: 2*pi*37. Kept as a constant so the CSS and
// the JS cannot drift apart.
const RING_LEN = 232.5;
function setRing(frac, label){
  const arc = $('ringArc'); if (!arc) return;
  const f = Math.max(0, Math.min(1, frac));
  arc.setAttribute('stroke-dashoffset', String(RING_LEN * (1 - f)));
  if (label) $('ringLbl').innerHTML = label;
}

let heroCap = null;
function paintHero(){
  const now = Date.now();
  if (heroOpen) {
    $('heroK').textContent = 'Tasks on the board right now';
    $('heroV').className = 'hero-v';
    $('heroV').textContent = String(heroOpen.peak || heroOpen.count || 0);
    $('heroSub').innerHTML = 'claimable for <b>' + durStr(now - heroOpen.start) + '</b> \\u00B7 the bot is firing';
    $('heroCard').classList.remove('waiting');
    setRing(1, 'board<br>open');
    return;
  }
  if (!heroNext) {
    $('heroK').textContent = 'Next predicted drop';
    $('heroV').className = 'hero-v small';
    $('heroV').textContent = 'learning';
    $('heroSub').textContent = 'the grid locks after a few observed batches';
    $('heroCard').classList.remove('waiting');
    setRing(0, 'drop<br>grid');
    return;
  }
  let next = heroNext;
  while (heroPeriod > 0 && next < now - 8000) next += heroPeriod;
  const left = next - now;
  $('heroK').textContent = 'Next predicted drop';
  $('heroV').className = 'hero-v';
  $('heroV').textContent = left <= 0 ? 'now' : mmss(left);
  $('heroSub').innerHTML = 'at <b>' + fmtClockSec(next) + '</b>' +
    (heroPeriod ? ' \\u00B7 every ' + Math.round(heroPeriod/60000) + ' min' : '') +
    (left > 0 && left < 6000 ? ' \\u00B7 <b>striking</b>' : '');
  setRing(heroPeriod ? 1 - (left / heroPeriod) : 0, 'until<br>drop');

  // Only a REFUSAL outranks the drop clock. This used to fire on
  // used >= believedCap, which is a number we chose - so it announced a
  // spent allowance while the portal was happily still handing out tasks.
  const cap = heroCap;
  $('heroCard').classList.toggle('waiting', !!(cap && cap.atCap));
  if (cap && cap.atCap && cap.nextSlotInSec != null) {
    $('heroK').textContent = 'portal refused a claim';
    $('heroV').className = 'hero-v med';
    $('heroV').textContent = hmsShort(cap.nextSlotInSec);
    $('heroSub').innerHTML = '<b>' + (cap.used ?? 0) + '</b> claimed in 24h \\u00B7 ' +
      'the portal refused a claim on its own limits \\u00B7 oldest ages out at <b>' +
      fmtClockSec(cap.nextSlotAt) + '</b> \\u00B7 next drop in ' + (left <= 0 ? 'moments' : mmss(left));
    setRing(1 - Math.min(1, cap.nextSlotInSec / 86400), 'until<br>a slot');
  }
}

/** 6h 43m / 43m / 43s - a countdown that stays short at any scale. */
function hmsShort(sec){
  if (sec == null) return '\\u2014';
  const h = Math.floor(sec/3600), m = Math.floor((sec%3600)/60);
  if (h) return h + 'h ' + String(m).padStart(2,'0') + 'm';
  if (m) return m + 'm ' + String(Math.floor(sec%60)).padStart(2,'0') + 's';
  return Math.max(0, Math.floor(sec)) + 's';
}

// ---------------------------------------------------------------- status
async function tick(){
  if (STATIC && !apiReady) { await resolveApi(); }
  if (STATIC && !apiReady) {
    $('pill').className = 'pill warn'; $('pilltxt').textContent = 'no endpoint yet';
    $('heroK').textContent = 'Waiting for the bot';
    $('heroV').className = 'hero-v small'; $('heroV').textContent = 'offline';
    $('heroSub').textContent = 'the bot publishes its address here when its tunnel comes up';
    return;
  }
  if (STATIC && !TOKEN) { showGate(''); $('pill').className = 'pill warn'; $('pilltxt').textContent = 'token needed'; return; }
  let d, r;
  let fromSnapshot = false;
  try { r = await api('/api/status'); }
  catch (e) {
    // The tunnel URL rotates on every restart, and the GitHub CDN can serve a
    // stale endpoint.json for a minute or two afterwards. Resolving that old
    // URL still sets apiReady, so without this the page latches onto a dead
    // tunnel and shows "connecting" forever - only a hard refresh recovers it.
    // A transport failure is the signal that our address is out of date, so
    // re-read endpoint.json and try once more before giving up on this tick.
    if (STATIC) {
      const was = API;
      await resolveApi();
      if (apiReady && API !== was) {
        try { r = await api('/api/status'); }
        catch (e2) { r = null; }
      } else {
        r = null;
      }
      // Last resort: the snapshot the bot publishes next to this page.
      //
      // The tunnel is the least reliable part of this system - over one run it
      // flapped 22 times that self-rescued before the recycle threshold and 11
      // that recycled, and while flapping roughly one request in five hangs
      // outright. That showed up as a completely blank dashboard even though
      // the bot was polling normally. Stale data beats no data.
      if (!r) {
        try {
          const sr = await fetch('./status.json?t=' + Date.now(), { cache: 'no-store' });
          if (sr.ok) { d = await sr.json(); fromSnapshot = true; }
        } catch (e3) { /* nothing left to try */ }
        if (!d) { $('pill').className = 'pill dead'; $('pilltxt').textContent = 'unreachable'; return; }
      }
    } else {
      $('pill').className = 'pill dead'; $('pilltxt').textContent = 'unreachable'; return;
    }
  }
  if (r && r.status === 401) {
    TOKEN = '';
    try { localStorage.removeItem(LS_TOKEN); } catch (e) { /* ignore */ }
    $('pill').className = 'pill warn'; $('pilltxt').textContent = 'token rejected';
    showGate('That token was not accepted. Use the latest Telegram link, or paste the token again.');
    return;
  }
  if (!fromSnapshot) {
    try { d = await r.json(); } catch (e) { $('pill').className = 'pill dead'; $('pilltxt').textContent = 'bad response'; return; }
  }
  hideGate();

  const ac = d.config?.autoClaim || {};
  const claims = d.claims || {};
  const proj = (d.projects || [])[0] || {};
  const av = proj.availability || {};
  const held = proj.held;
  const cw = d.claimWindow || {};
  const sc = d.schedule || {};

  // header
  const stale = d.lastPollAgoSec != null && d.lastPollAgoSec > Math.max(30, (d.config.pollIntervalSeconds||90)*4);
  if (fromSnapshot) {
    // Be explicit. A snapshot that silently reads as live is how someone
    // concludes the bot is fine when it stopped twenty minutes ago.
    const ageSec = d.publishedAt ? Math.round((Date.now() - Date.parse(d.publishedAt)) / 1000) : null;
    $('pill').className = 'pill warn';
    $('pilltxt').textContent = 'snapshot' + (ageSec != null ? ' ' + agoStr(ageSec) : '');
  } else {
    $('pill').className = 'pill ' + (d.alive ? 'live' : stale ? 'warn' : 'dead');
    $('pilltxt').textContent = d.alive ? 'running' : stale ? 'stale' : 'down';
  }
  $('clock').textContent = nowIst() + ' IST \\u00B7 up ' + upStr(d.uptimeSec) + ' \\u00B7 polled ' + agoStr(d.lastPollAgoSec);
  $('brandTag').textContent = 'watching ' + ((d.config.projects||[]).map(p=>p.name).join(', ') || 'the portal');
  // prsLink is a fixed external address now, not the /prs page this bot serves,
  // so it is NOT rewritten here. It used to be pointed at the tunnel with the
  // dashboard token in the query string, which both put that token in a URL and
  // broke on every tunnel rotation.

  // on/off switch
  const paused = !!(d.pause && d.pause.paused);
  const pb = $('powerBtn');
  pb.dataset.state = paused ? 'off' : 'on';
  $('powerTxt').textContent = paused ? 'Claiming OFF' : 'Claiming ON';
  pb.title = paused
    ? 'Auto-claim is paused. Monitoring and alerts still run. Click to resume.'
    : 'Auto-claim is live. Click to pause claiming (monitoring keeps running).';

  // hero
  heroNext = sc.nextDropAt || null;
  heroPeriod = sc.periodMin ? sc.periodMin * 60000 : 0;
  heroOpen = av.open ? { start: av.open.start, peak: av.open.peak, count: proj.tasksListed } : null;
  heroCap = d.claimWindow || null;
  paintHero();

  // banners
  const b = [];
  if (paused) b.push(['warn','\\u23F8','Auto-claim is switched OFF.','The bot is still polling and will still alert you, but it will not claim anything.' +
    (d.pause.since ? ' Paused ' + agoStr(Math.round((d.now - d.pause.since) / 1000)) + '.' : '')]);
  if (!d.alive) b.push(['err','\\u26A0','Bot is not polling.','Last poll ' + agoStr(d.lastPollAgoSec) + '. Check that the HAI Task Bot scheduled task is running on the PC.']);
  if (d.sessionExpiredAlert) b.push(['err','\\u26A0','Portal session expired.','Run <code>npm run login</code> on the PC to sign back in.']);
  if (d.stateLoadFailed) b.push(['err','\\u26A0','State file unreadable.','Auto-claim is paused until it recovers.']);
  if (d.health?.rateLimited > 0) b.push(['warn','\\u26A0','Rate limited by the portal ' + d.health.rateLimited + '\\u00D7 in the last hour.','The bot backs off automatically; claims may be delayed.']);
  if (held && held.reworkCount > 0) b.push(['warn','\\u2699',held.reworkCount + ' of your ' + held.count + ' tasks need a fix.','They stay on your list until you submit them. The bot cannot clear these for you.']);
  if (cw.atCap) b.push(['warn','\\u26A0','The portal refused a claim on its own limits.','That is the only real evidence of a ceiling. Claimed ' + cw.used + ' in the last 24h; the oldest ages out at ' + fmtClock(cw.nextSlotAt) + '. Nothing is blocked locally \\u2014 the bot keeps trying and logs what the portal says.']);
  $('banners').innerHTML = b.map(([k,i,t,s]) => '<div class="banner ' + k + '"><span class="ico">' + i + '</span><div><b>' + t + '</b> ' + s + '</div></div>').join('');

  // KPI tiles
  const availNow = proj.tasksListed || 0;
  const stats = [
    ['Available now', availNow ? String(availNow) : 'None',
      availNow ? 'claimable on ' + esc(proj.name||'') : 'last seen ' + agoStr(av.lastAvailableAgoSec), availNow ? 'good' : ''],
    ['Claimed \\u00B7 24h', (cw.used ?? '\\u2014') + (cw.cap ? '<small>of ' + cw.cap + '</small>' : ''),
      cw.atCap ? 'the portal refused a claim' : (cw.observedMax24h ? 'most ever in 24h: ' + cw.observedMax24h : 'no ceiling observed'),
      cw.atCap ? 'warn' : 'blue'],
    ['Holding', held ? String(held.count) + (cw.localConcurrentCap ? '<small>/ ' + cw.localConcurrentCap + '</small>' : '') : '\\u2014',
      held ? (held.reworkCount ? held.reworkCount + ' need fixing' : 'all in progress') : 'unknown',
      held && held.reworkCount ? 'warn' : 'aqua'],
    ['Auto-claim', ac.enabled ? (ac.dryRun ? 'Dry-run' : paused ? 'Paused' : 'Live') : 'Off',
      ac.enabled ? (ac.dryRun ? 'not actually claiming' : paused ? 'notify only' : 'volleys of ' + (ac.volleySize ?? 6)) : 'notify only',
      ac.enabled && !ac.dryRun && !paused ? 'good' : 'warn'],
    ['Claims all-time', String(claims.total ?? '\\u2014'),
      claims.last ? 'last ' + agoStr(Math.round((d.now - Date.parse(claims.last))/1000)) : 'none yet', 'violet'],
    ['Poll cadence', (d.health?.medianPollGapSec ?? d.config.pollIntervalSeconds ?? '\\u2014') + '<small>s</small>',
      (ac.strikePolling !== false ? '0.4s around drops \\u00B7 ' : '') + 'budget ' + (d.health?.budget ? d.health.budget.used + '/' + d.health.budget.limit : '\\u2014') + ' per min', 'blue'],
  ];
  $('stats').innerHTML = stats.map(([k,v,sub,cls]) =>
    '<div class="stat ' + (cls||'') + '"><div class="k">' + k + '</div><div class="v">' + v +
    '</div><div class="sub">' + (sub||'') + '</div></div>').join('');

  // availability
  let a = '';
  if (av.open) {
    a += '<div class="banner warn" style="margin-bottom:14px"><span class="ico">\\u26A1</span><div><b>Tasks are available right now.</b> ' +
      'Open for ' + durStr(av.open.openMs) + ', peak ' + av.open.peak + ' task' + (av.open.peak===1?'':'s') + '.</div></div>';
  }
  a += '<dl style="margin-bottom:14px">' + [
    ['Last time tasks were available', av.lastAvailableAt ? fmtTime(av.lastAvailableAt) + ' \\u00B7 ' + agoStr(av.lastAvailableAgoSec) : 'never recorded'],
    ['Availability windows (24h)', av.windows24h ?? 0],
    ['Portal had work (24h)', (av.uptimePct24h ?? 0) + '%'],
    ['Last check', agoStr(proj.lastCheckedAgoSec)],
    ['Last claim verdict', proj.lastClaimVerdict
      ? '<b>' + esc(proj.lastClaimVerdict.verdict) + '</b> \\u00B7 ' + fmtClockSec(proj.lastClaimVerdict.at) +
        ' <span class="muted">(' + agoStr(Math.round((d.now-proj.lastClaimVerdict.at)/1000)) + ')</span>'
      : '\\u2014'],
  ].map(([k,v]) => '<dt>' + k + '</dt><dd>' + v + '</dd>').join('') + '</dl>';
  const w = av.windows || [];
  a += w.length
    ? '<div class="scroll"><table><thead><tr><th>Window opened</th><th>Lasted</th><th>Peak</th><th>Claimed</th></tr></thead><tbody>' +
      w.slice(0,8).map(x =>
        '<tr><td>' + fmtTime(x.start) + '</td><td>' + durStr(x.durationMs) + '</td><td>' + x.peak +
        '</td><td class="' + (x.claims ? 'ok' : 'muted') + '">' + (x.claims ? '\\u2713 ' : '') + x.claims + '</td></tr>').join('') +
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
  $('heldcount').textContent = held ? held.count + (cw.localConcurrentCap ? ' / ' + cw.localConcurrentCap : '') : '';
  $('held').innerHTML = held && held.tasks.length
    ? '<div class="scroll"><table><thead><tr><th>Task ID</th><th>Repo</th><th>Status</th><th>Build</th>' +
      '<th>PR</th><th>Pipeline checks</th><th>Held for</th><th>Time left</th></tr></thead><tbody>' +
      held.tasks.map(t => {
        const over = t.remainingMs != null && t.remainingMs <= 0;
        const soon = t.remainingMs != null && t.remainingMs > 0 && t.remainingMs < 2*3600*1000;
        return '<tr>' +
          // The full id, as the HAI platform shows it, not an 8-char prefix.
          '<td>' + copyCell(t.id, t.url, t.category || '', t.id) + '</td>' +
          // The exact repo, linked and copyable, whether or not a PR was found.
          '<td>' + (t.repoUrl
              ? copyCell(t.repoUrl.replace('https://github.com/handshake-project-dynamo/', ''), t.repoUrl)
              : '<span class="muted">\u2014</span>') + '</td>' +
          '<td><span class="tag ' + (t.rework ? 'fix' : 'on') + '">' + (t.rework ? '\\u2699 ' : '\\u25B6 ') +
            esc(STATUS_LABEL[t.status] || t.status || '?') + '</span></td>' +
          '<td>' + (t.build === 'passing'
              ? '<span class="ok">\\u2713 passing</span>'
              : t.build === 'failing' ? '<span class="err">\\u2717 failing</span>'
              : '<span class="muted">\\u2014</span>') + '</td>' +
          '<td>' + prCell(t) + '</td>' +
          '<td>' + ciCell(t) + '</td>' +
          '<td>' + (t.heldMs != null ? (t.heldExact ? '' : '~') + durStr(t.heldMs) : '\\u2014') + '</td>' +
          '<td class="' + (over ? 'err' : soon ? 'warn' : '') + '">' +
            (t.remainingMs == null ? '\\u2014' : over ? 'overdue ' + durStr(-t.remainingMs) : durStr(t.remainingMs) + ' left') +
          '</td></tr>';
      }).join('') +
      '</tbody></table></div>' +
      '<div class="muted" style="margin-top:11px;font-size:11.5px">' +
      held.count + ' held \\u00B7 ' + held.reworkCount + ' flagged for rework \\u00B7 ' +
      (held.freeSlots != null ? held.freeSlots + ' slot' + (held.freeSlots===1?'':'s') + ' free \\u00B7 ' : '') +
      'submitting removes a task from this list \\u00B7 read ' + agoStr(held.ageSec) +
      '<br>\\u201C~\\u201D means the start time is inferred: the task was already held when the bot started watching.' +
      '</div>'
    : '<div class="empty">' + (held ? 'Holding nothing right now' : 'Held-task list not read yet') + '</div>';

  // claims by day: one series, so no legend; the count is the direct label
  const days = claims.byDay || [];
  const max = Math.max(1, ...days.map(x => x.count));
  $('days').innerHTML = days.length
    ? '<div class="bars">' + days.slice(0,10).map(x =>
        '<div class="bar" title="' + esc(dayLabel(x.day)) + ': ' + x.count + ' claim' + (x.count===1?'':'s') + '"><span class="d">' + dayLabel(x.day) + '</span>' +
        '<span class="t"><i style="width:' + Math.round(x.count/max*100) + '%"></i></span>' +
        '<span class="n">' + x.count + '</span></div>').join('') + '</div>'
    : '<div class="empty">No claims recorded yet</div>';

  // claim allowance: the rolling 24h window the portal is believed to enforce
  const capHrs = (s) => (s == null ? '\\u2014' : (s / 3600).toFixed(1) + 'h');
  $('allow').innerHTML = [
    ['Claimed in 24h', '<b>' + (cw.used ?? '\\u2014') + '</b>'],
    ['Most ever in a 24h window', cw.observedMax24h
      ? '<b>' + cw.observedMax24h + '</b>' + (cw.cap && cw.observedMax24h > cw.cap
        ? ' <span class="muted">(above the believed ' + cw.cap + ', so that figure is a guess)</span>' : '')
      : '\\u2014'],
    ['Held right now', '<b>' + (cw.held ?? '\\u2014') + '</b>' + (cw.localConcurrentCap ? ' / ' + cw.localConcurrentCap : '') +
      (cw.reworkHeld ? ' <span class="warn">(' + cw.reworkHeld + ' need fixing)</span>' : '')],
    ['Local gates', (cw.localDailyCap ? 'daily ' + cw.localDailyCap : '') + (cw.localDailyCap && cw.localConcurrentCap ? ' \\u00B7 ' : '') +
      (cw.localConcurrentCap ? 'held ' + cw.localConcurrentCap : '') || '<span class="ok">off \\u2014 the portal decides</span>'],
    ['Portal ever refused a claim?', cw.lastRefusedAt
      ? '<span class="warn">yes \\u2014 ' + fmtTime(cw.lastRefusedAt) + '</span>'
      : '<span class="ok">never observed</span> <span class="muted">(no ceiling has been demonstrated)</span>'],
    ['Oldest claim ages out', cw.nextSlotAt
      ? fmtClockSec(cw.nextSlotAt) + ' <span class="muted">(in ' + capHrs(cw.nextSlotInSec) + ')</span>'
      : '\\u2014'],
  ].map(([k,v]) => '<dt>' + k + '</dt><dd>' + v + '</dd>').join('');
  // Scaled against the measured peak, not the guess: a bar that reads 110%
  // of a ceiling nobody has ever hit is worse than no bar.
  const scale = Math.max(cw.observedMax24h || 0, cw.cap || 0, cw.used || 0, 1);
  $('allowMeter').innerHTML = scale > 1
    ? '<div class="meter' + (cw.atCap ? ' full' : '') + '"><div class="row"><span>claims in the last 24h</span>' +
      '<span><b>' + (cw.used||0) + '</b> \\u00B7 most ever ' + (cw.observedMax24h || '\\u2014') + '</span></div>' +
      '<div class="track"><i style="width:' + Math.min(100, Math.round(((cw.used||0)/scale)*100)) + '%"></i></div></div>'
    : '';

  // drop schedule
  $('sched').innerHTML = [
    ['Grid', sc.locked ? '<span class="ok">\\u2713 locked</span>' : '<span class="warn">learning</span> <span class="muted">(uniform polling meanwhile)</span>'],
    ['Period', sc.periodMin != null ? 'every <b>' + sc.periodMin + '</b> min' : '\\u2014'],
    ['Drop lands', sc.phaseSec != null ? '<b>+' + sc.phaseSec + 's</b> past the boundary' : '\\u2014'],
    ['Jitter', sc.spreadSec != null ? '\\u00B1' + sc.spreadSec + 's' : '\\u2014'],
    ['Next drop', sc.nextDropAt != null ? fmtClockSec(sc.nextDropAt) + ' <span class="muted">(in ' + sc.nextDropInSec + 's)</span>' : '\\u2014'],
    ['Strike polling', ac.strikePolling === false ? '<span class="muted">off</span>' : '0.4s from 5s before to 7s after each drop'],
    ['Batches seen', (sc.samples ?? 0) + (sc.inliers != null ? ' <span class="muted">(' + sc.inliers + ' on-grid)</span>' : '')],
  ].map(([k,v]) => '<dt>' + k + '</dt><dd>' + v + '</dd>').join('');

  // configuration
  const hrs = ac.activeHours ? (ac.activeHours.start + '\\u2013' + ac.activeHours.end) : 'always';
  $('cfg').innerHTML = [
    ['Status', ac.enabled ? (ac.dryRun ? '<span class="tag dry">dry-run</span>' : '<span class="tag on">live</span>') : '<span class="tag off">off</span>'],
    ['Volley size', (ac.volleySize ?? 6) + ' parallel claims'],
    ['Local daily cap', ac.maxClaimsPerDay ? ac.maxClaimsPerDay : '<span class="muted">off</span>'],
    ['Local held cap', ac.maxConcurrentClaimed ? ac.maxConcurrentClaimed : '<span class="muted">off</span>'],
    ['Believed allowance', (ac.allowancePer24h ?? 10) + ' per 24h <span class="muted">(a prior, never enforced \\u2014 the portal has allowed more)</span>'],
    ['Task deadline', (d.config.taskDeadlineHours ?? 24) + 'h from claiming'],
    ['Min gap between claims', (ac.minSecondsBetweenClaims ?? '\\u2014') + 's'],
    ['Active hours', hrs],
    ['Watching', (d.config.projects||[]).map(p=>esc(p.name)).join(', ') || '\\u2014'],
    ['Claimer lock', d.lock ? ('pid ' + d.lock.pid + ' \\u00B7 ' + agoStr(d.lock.ageSec)) : 'none'],
  ].map(([k,v]) => '<dt>' + k + '</dt><dd>' + v + '</dd>').join('');

  // health
  const h = d.health || {};
  $('health').innerHTML = [
    ['Polls', h.polls ?? '\\u2014'],
    ['Median gap', (h.medianPollGapSec ?? '\\u2014') + 's'],
    ['Claims', h.claims ?? 0],
    ['Notifications sent', h.notifies ?? 0],
    ['Rate limited', (h.rateLimited ?? 0) > 0 ? '<span class="err">\\u26A0 ' + h.rateLimited + '</span>' : '0'],
    ['Errors', (h.errors ?? 0) > 0 ? '<span class="err">\\u26A0 ' + h.errors + '</span>' : '0'],
    ['Restarts', h.restarts ?? 0],
    ['API budget', h.budget ? (h.budget.used + ' / ' + h.budget.limit + ' per min') : '\\u2014'],
    ['Uptime', upStr(d.uptimeSec)],
  ].map(([k,v]) => '<dt>' + k + '</dt><dd>' + v + '</dd>').join('');

  // --- Projects: everything on this account, and what it is doing ---
  // Driven off the SWEEP, not config. Four projects on this account had never
  // been configured, and a card built from config.projects showed one paused
  // project and gave no hint the others existed.
  const allProj = d.projectStatus || [];
  const pausedProj = allProj.filter((p) => p.paused);
  const projCard = $('projCard');
  if (!allProj.length) {
    projCard.style.display = 'none';
  } else {
    projCard.style.display = '';
    const claiming = allProj.filter((p) => p.configured && !p.paused).length;
    projCard.className = 'card netcard ' + (claiming ? 'v-good' : pausedProj.length ? 'v-poor' : 'v-fair');
    $('projBadge').textContent = claiming ? 'active' : pausedProj.length ? 'paused' : 'idle';
    const sw = d.projectSweep || {};
    $('projWhen').textContent =
      allProj.length + ' project' + (allProj.length === 1 ? '' : 's') + ' on this account'
      + (sw.sweptAgoSec != null ? ' · swept ' + agoStr(sw.sweptAgoSec) : '');
    $('projHeadline').textContent = claiming
      ? 'Claiming on ' + claiming + ' of ' + allProj.length + '.'
      : pausedProj.length
        ? 'Every configured project is paused. Nothing is being claimed.'
        : 'No project is configured for claiming.';

    // One row per project: what it is, whether the bot claims on it, status.
    $('projMetrics').innerHTML = allProj
      .map((p) => {
        const state = p.paused
          ? 'paused'
          : p.configured
            ? 'claiming'
            : 'not monitored';
        const cls = p.paused ? 'err' : p.configured ? 'ok' : 'muted';
        const extra = p.paused && p.pausedForSec
          ? ' ' + Math.round(p.pausedForSec / 60) + 'm'
          : '';
        return '<div class="cc-metric" style="min-width:150px">'
          + '<div class="mk">' + esc(p.name) + '</div>'
          + '<div class="mv" style="font-size:14px"><span class="' + cls + '">' + state + extra + '</span></div>'
          + '</div>';
      })
      .join('');

    const notes = [];
    if (pausedProj.length) {
      const p0 = pausedProj[0];
      notes.push('Claiming is stopped on ' + pausedProj.map((p) => p.name).join(', ')
        + ' and polling is slowed. A probe every 10 min resumes it automatically'
        + (p0.nextProbeInSec ? ' (next in ' + p0.nextProbeInSec + 's).' : '.'));
    }
    const unmonitored = allProj.filter((p) => !p.configured);
    if (unmonitored.length) {
      notes.push(unmonitored.length + ' project' + (unmonitored.length === 1 ? ' is' : 's are')
        + ' on this account but not in config.projects, so the bot does not claim on '
        + (unmonitored.length === 1 ? 'it' : 'them') + ': '
        + unmonitored.map((p) => p.name).join(', ') + '.');
    }
    $('projNotes').innerHTML = notes.map((n) => '<li>' + esc(n) + '</li>').join('');
  }

  // --- Network: is the link good enough to win a race right now? ---
  // Not bandwidth. The bot moves a few KB per poll; what loses tasks is the
  // TAIL of latency. On 2026-09-22 this link held 0% loss and a 30ms floor
  // while spiking to 291ms, and that jitter alone caused 81 poll timeouts in
  // 54 minutes. So the card leads on spread, not average.
  const nt = d.net || {};
  const netCard = $('netCard');
  const G = {
    good: ['good', 'Link is fast and steady — fine for winning races.'],
    fair: ['fair', 'Link is usable but uneven — some polls will time out.'],
    poor: ['poor', 'Link is unreliable — drops can be missed entirely.'],
  };
  if (!nt.enabled) {
    netCard.className = 'card netcard v-unknown';
    $('netBadge').textContent = 'off';
    $('netWhen').textContent = 'probe not running';
    $('netHeadline').textContent = 'Link is not being measured.';
    $('netMetrics').innerHTML = '';
    $('netNotes').innerHTML = '';
  } else if (!nt.grade) {
    netCard.className = 'card netcard v-unknown';
    $('netBadge').textContent = 'wait';
    $('netWhen').textContent = (nt.samples || 0) + ' of ' + (nt.need || 20) + ' samples';
    $('netHeadline').textContent = 'Measuring the link… a tail needs enough samples to mean anything.';
    $('netMetrics').innerHTML = '';
    $('netNotes').innerHTML = '';
  } else {
    const [tag, line] = G[nt.grade] || G.poor;
    netCard.className = 'card netcard v-' + nt.grade;
    $('netBadge').textContent = tag;
    $('netWhen').textContent = 'live · ' + (nt.samples || 0) + ' probes over '
      + Math.round((nt.windowSec || 600) / 60) + ' min'
      + (nt.ageSec != null ? ' · last ' + nt.ageSec + 's ago' : '');
    $('netHeadline').textContent = line;
    $('netMetrics').innerHTML = [
      ['typical', nt.p50 != null ? nt.p50 + ' ms' : '—'],
      ['stalls', (nt.stallPct || 0) + '%'],
      ['worst', nt.p95 != null ? nt.p95 + ' ms' : '—'],
      ['loss', (nt.lossPct || 0) + '%'],
    ].map(([k, v]) => '<div class="cc-metric"><div class="mk">' + k + '</div><div class="mv">'
      + esc(v) + '</div></div>').join('');
    // Say which number drove the grade, so the card cannot look arbitrary.
    const stallSec = Math.round((nt.stallMs || 1000) / 100) / 10;
    const notes = [];
    if ((nt.lossPct || 0) > 0) notes.push(nt.lossPct + '% of probes got no answer at all. Those are polls that would have seen nothing.');
    if ((nt.stallPct || 0) > 5) notes.push(nt.stallPct + '% of requests took over ' + stallSec + 's, against a typical ' + nt.p50 + 'ms. A board can clear inside one of those.');
    if (nt.grade === 'good') notes.push('Typical request is ' + nt.p50 + 'ms and ' + (100 - (nt.stallPct || 0)) + '% land under ' + stallSec + 's. Nothing here is costing you tasks.');
    $('netNotes').innerHTML = notes.map((n) => '<li>' + esc(n) + '</li>').join('');
  }

  // --- race record: are we actually competitive? ---
  const rc = d.race || {};
  const decided = (rc.won || 0) + (rc.lost || 0);
  $('raceWin').textContent = rc.winRate != null ? rc.winRate + '% of decided posts won' : 'no volleys yet';
  $('raceFigs').innerHTML = [
    ['Won', rc.won ?? 0, 'good'],
    ['Lost', rc.lost ?? 0, decided && (rc.lost||0) > (rc.won||0) ? 'warn' : ''],
    ['Posts', rc.posts ?? 0, ''],
    ['Volleys', rc.volleys ?? 0, ''],
  ].map(([l,n,c]) => '<div class="fig"><div class="n ' + c + '">' + n + '</div><div class="l">' + l + '</div></div>').join('');
  $('race').innerHTML = [
    ['Win rate', rc.winRate != null
      ? '<b>' + rc.winRate + '%</b> <span class="muted">(' + (rc.won||0) + ' of ' + decided + ' decided)</span>'
      : '\\u2014'],
    ['Last win', rc.lastWinAt ? fmtTime(rc.lastWinAt) + ' <span class="muted">(' + agoStr(Math.round((d.now - rc.lastWinAt)/1000)) + ')</span>' : '<span class="muted">none in the retained log</span>'],
    ['Throttled volleys', (rc.throttledVolleys ?? 0) > 0 ? '<span class="warn">' + rc.throttledVolleys + '</span>' : '0'],
    ['Measured over', rc.since ? 'log since ' + fmtTime(rc.since) : '\\u2014'],
  ].map(([k,v]) => '<dt>' + k + '</dt><dd>' + v + '</dd>').join('');

  // --- today, and what is left of it ---
  const fc = d.forecast || {};
  const conf = fc.confidence || 'none';
  const confWord = conf === 'fair' ? 'fair' : conf === 'weak' ? 'weak' : 'a guess';
  $('fcHint').textContent = fc.daysObserved != null
    ? 'forecast confidence: ' + confWord + ' \u00B7 ' + fc.daysObserved + ' full day(s) observed'
    : '\u2014';
  $('fcFigs').innerHTML = [
    ['Appeared', fc.appearedToday ?? 0, ''],
    ['Claimed', fc.claimedToday ?? 0, (fc.claimedToday ?? 0) > 0 ? 'good' : 'warn'],
    ['Capture', fc.capturePct != null ? fc.capturePct + '%' : '\u2014', (fc.capturePct ?? 0) < 10 ? 'warn' : ''],
    ['Still to come', fc.expected != null ? '~' + fc.expected : '\u2014', ''],
  ].map(([l,n,c]) => '<div class="fig"><div class="n ' + c + '">' + n + '</div><div class="l">' + l + '</div></div>').join('');
  $('fc').innerHTML = [
    ['Tasks appeared today', '<b>' + (fc.appearedToday ?? 0) + '</b> across ' + (fc.dropsToday ?? 0) + ' drop(s)' +
      ((fc.bigToday ?? 0) > 0 ? ' <span class="muted">(' + fc.bigToday + ' big)</span>' : '')],
    ['We claimed', '<b>' + (fc.claimedToday ?? 0) + '</b>' + (fc.capturePct != null
      ? ' <span class="' + ((fc.capturePct < 10) ? 'warn' : 'ok') + '">(' + fc.capturePct + '% of what appeared)</span>' : '')],
    ['Expected for the rest of today', fc.expected != null
      ? '<b>~' + fc.expected + '</b> <span class="muted">(seen ' + fc.lo + '\u2013' + fc.hi + ' on the days watched, ' + fc.hoursLeft + 'h left)</span>'
      : '\u2014'],
    ['How good is that number?', conf === 'guess'
      ? '<span class="warn">a guess</span> <span class="muted">\u2014 ' + (fc.daysObserved ?? 0) + ' full day(s) watched, ' + (fc.minSamplesPerHour ?? 0) + ' sample(s) on the thinnest hour. Not a model; an hour-of-day average. It sharpens with every day.</span>'
      : '<span class="' + (conf === 'fair' ? 'ok' : 'warn') + '">' + confWord + '</span> <span class="muted">(' + fc.daysObserved + ' days)</span>'],
    ['Since the last drop', fc.sinceLastDropSec != null ? agoStr(fc.sinceLastDropSec) : '\u2014'],
  ].map(([k,v]) => '<dt>' + k + '</dt><dd>' + v + '</dd>').join('');

  // --- daily rhythm: does a big release repeat at the same hour? ---
  const ry = d.rhythm || {};
  const ryHours = ry.byHour || [];
  const maxT = Math.max(1, ...ryHours.map(h => h.tasks || 0));
  $('rhythmHint').textContent = ry.total
    ? ry.total + ' drops recorded, ' + ry.big + ' of them big'
    : 'no drops recorded yet';
  $('rhythm').innerHTML = ryHours.length
    ? '<div class="bars">' + ryHours.map((h,i) => {
        const lbl = String(i).padStart(2,'0') + ':00';
        const w = Math.round((h.tasks/maxT)*100);
        return '<div class="bar"><span class="d">' + lbl + '</span>' +
          '<span class="t"><i style="width:' + w + '%"></i></span>' +
          '<span class="n">' + (h.big ? '<span class="warn">' + h.tasks + '</span>' : h.tasks) + '</span></div>';
      }).join('') + '</div>'
    : '<div class="empty">Nothing recorded yet.</div>';
  $('rhythmDl').innerHTML = [
    ['Big releases repeat at the same hour', ry.bigRatio != null
      ? (ry.bigRatio > 1.5
          ? '<span class="warn"><b>' + ry.bigRatio + 'x</b> more than chance</span>'
          : '<b>' + ry.bigRatio + 'x</b> chance') +
        ' <span class="muted">(' + ry.bigHits + ' of ' + ry.bigPairs + ' cross-day pairs)</span>'
      : '<span class="muted">not enough big drops yet</span>'],
    ['Confidence', (ry.bigHits ?? 0) >= 6
      ? '<span class="ok">worth acting on</span>'
      : '<span class="warn">a hint, not a finding \u2014 needs more days</span>'],
    ['Recent big releases', (ry.slots||[]).length
      ? ry.slots.slice(0,5).map(x => x.hhmm + ' <span class="muted">(' + x.n + ')</span>').join(' \u00B7 ')
      : '\u2014'],
    ['Recording since', ry.since ? fmtTime(ry.since) : '\u2014'],
  ].map(([k,v]) => '<dt>' + k + '</dt><dd>' + v + '</dd>').join('');

  // --- task pool: is a batch fresh work, or the same tasks returning? ---
  const cs = d.census || {};
  const seenFor = cs.since ? durStr(d.now - cs.since) : null;
  $('poolHint').textContent = cs.total
    ? 'watching ' + cs.total + ' distinct task(s)' + (seenFor ? ' over ' + seenFor : '')
    : 'nothing seen yet \u2014 the board is empty ~99.9% of the time';
  $('poolFigs').innerHTML = [
    ['Distinct', cs.total ?? 0, ''],
    ['Returned', cs.recycled ?? 0, (cs.recycled ?? 0) > 0 ? 'warn' : ''],
    ['Return rate', cs.recycledPct != null ? cs.recycledPct + '%' : '\u2014', ''],
  ].map(([l,n,c]) => '<div class="fig"><div class="n ' + c + '">' + n + '</div><div class="l">' + l + '</div></div>').join('');
  $('pool').innerHTML = [
    ['Tasks seen more than once', cs.recycled
      ? '<b>' + cs.recycled + '</b> of ' + cs.total + ' <span class="muted">(' + cs.recycledPct + '%)</span>'
      : '<span class="muted">none yet</span>'],
    ['Typical time before returning', cs.medianReturnMs ? durStr(cs.medianReturnMs) : '\u2014'],
    ['Recording since', cs.since ? fmtTime(cs.since) : '\u2014'],
  ].map(([k,v]) => '<dt>' + k + '</dt><dd>' + v + '</dd>').join('');
  $('poolTop').innerHTML = (cs.top && cs.top.length)
    ? '<div class="scroll" style="margin-top:12px"><table><thead><tr><th>Task that keeps returning</th><th>Times seen</th><th>Last seen</th></tr></thead><tbody>' +
      cs.top.map(t => '<tr><td>' + copyCell(String(t.id).slice(0,8), null, esc(t.title||''), t.id) +
        '</td><td>' + t.visits + '</td><td>' + agoStr(t.ageSec) + '</td></tr>').join('') + '</tbody></table></div>'
    : '<div class="empty">No task has been seen twice yet. A batch has to land, go unclaimed, and come back for this to fill.</div>';

  // --- latency: the listing read is what loses races, not the claim ---
  const lat = d.latency || {};
  const ms = (v) => v == null ? '\\u2014' : '<b>' + v + '</b>ms';
  $('latency').innerHTML = [
    ['Listing read \\u00B7 median', ms(lat.listP50)],
    ['Listing read \\u00B7 p95', (lat.listP95 != null && lat.listP95 > 1500) ? '<span class="warn">' + lat.listP95 + 'ms</span>' : ms(lat.listP95)],
    ['Listing read \\u00B7 worst', ms(lat.listMax)],
    ['Claim post \\u00B7 median', ms(lat.claimP50)],
    ['Claim post \\u00B7 worst', ms(lat.claimMax)],
    ['Samples', (lat.samples ?? 0) + ' <span class="muted">(only non-empty boards carry timings)</span>'],
  ].map(([k,v]) => '<dt>' + k + '</dt><dd>' + v + '</dd>').join('');

  // --- throttle state: a standoff looks exactly like a quiet board ---
  const tn = d.tuning || {};
  const cooling = (tn.cooldownSecLeft || 0) > 0;
  $('tuningCard').classList.toggle('alert', cooling);
  const rt = d.runtime || {};
  const strikeTxt = (x) => x ? (x.spent + '/' + x.max + (x.off ? ' <span class="muted">(stood down)</span>' : '')) : '\\u2014';
  $('tuneHint').textContent = rt.tier ? 'polling tier: ' + rt.tier : '';
  $('tuning').innerHTML = [
    ['Polling tier now', rt.tier
      ? '<b>' + esc(rt.tier) + '</b>' + (rt.gapMs ? ' <span class="muted">(every ' + (rt.gapMs/1000).toFixed(1) + 's)</span>' : '') +
        (rt.alert ? ' <span class="warn">alert window</span>' : '')
      : '\\u2014'],
    ['Time to predicted drop', rt.msToDrop != null
      ? (rt.msToDrop > 0 ? Math.round(rt.msToDrop/1000) + 's' : 'passed')
      : '\\u2014'],
    ['Blind claim (fastest route)', (rt.blindCooldownSec ?? 0) > 0
      ? '<span class="warn">portal asked for ' + rt.blindCooldownSec + 's more</span>'
      : rt.lastStrikeVerdict === 'rework-would-trap'
        ? '<span class="err">DISABLED \\u2014 a held task is in a fixing state, so claimNextTask would hand it straight back. Submitting re-enables it.</span>'
        : '<span class="ok">available</span>'],
    ['Last strike verdict', rt.lastStrikeVerdict
      ? esc(rt.lastStrikeVerdict) + ' <span class="muted">(' + agoStr(rt.lastStrikeAgoSec) + ')</span>'
      : '<span class="muted">none yet</span>'],
    ['Strike budget \\u00B7 on-grid', strikeTxt(rt.strikes)],
    ['Strike budget \\u00B7 off-grid', strikeTxt(rt.hotStrikes)],
    ['Claim cooldown', cooling
      ? '<span class="warn">holding off ' + tn.cooldownSecLeft + 's</span>'
      : '<span class="ok">\\u2713 clear</span>'],
    ['Volley width', tn.volleyCapAdaptive != null
      ? '<span class="warn">narrowed to ' + tn.volleyCapAdaptive + '</span> <span class="muted">(throttled this window)</span>'
      : '<span class="ok">full</span>'],
    ['Backoff rung', tn.throttleBackoffMs ? (tn.throttleBackoffMs/1000) + 's' : '<span class="muted">none</span>'],
    ['Ids known taken', (tn.knownTakenIds ?? 0) + ' <span class="muted">(skipped, 90s memory)</span>'],
  ].map(([k,v]) => '<dt>' + k + '</dt><dd>' + v + '</dd>').join('');

  $('foot').textContent =
    'log ' + (d.logSizeBytes != null ? (d.logSizeBytes/1048576).toFixed(1) + ' MB' : '?') +
    '  \\u00B7  started ' + (d.startedAt ? fmtTime(d.startedAt) : '?') + ' IST' +
    '  \\u00B7  last Telegram heartbeat ' + agoStr(d.lastHeartbeatAt ? Math.round((d.now - d.lastHeartbeatAt)/1000) : null) +
    '  \\u00B7  refreshes every 4s' + (STATIC ? '  \\u00B7  via ' + API.replace(/^https?:\\/\\//, '') : '');
}

// ---------------------------------------------------------------- log
async function tickLog(){
  if ($('pause').checked) return;
  if (STATIC && (!apiReady || !TOKEN)) return;
  const q = $('q').value.trim();
  const polls = $('polls').checked ? '1' : '0';
  let r;
  try { r = await (await api('/api/logs?limit=400&polls=' + polls + '&q=' + encodeURIComponent(q))).json(); }
  catch (e) { return; }
  const el = $('log');
  const atTop = el.scrollTop < 24;
  el.innerHTML = (r.lines || []).map(e =>
    '<div class="line k-' + e.kind + '"><time>' + fmtShort(e.ts) + '</time><span class="m">' + esc(e.text) + '</span></div>'
  ).join('') || '<div class="empty">Nothing matches</div>';
  if (atTop) el.scrollTop = 0;
}

let t1, t2, t3;
function start(){
  loadToken();
  tick(); tickLog();
  clearInterval(t1); clearInterval(t2); clearInterval(t3);
  t1 = setInterval(tick, 4000);
  t2 = setInterval(tickLog, 4000);
  t3 = setInterval(paintHero, 1000);
}
$('powerBtn').addEventListener('click', async () => {
  const btn = $('powerBtn');
  const turningOff = btn.dataset.state === 'on';
  // Single line on purpose: this whole page is a JS template literal.
  if (turningOff && !confirm('Pause auto-claiming? The bot keeps monitoring and alerting, it just stops claiming.')) return;
  btn.disabled = true;
  $('powerTxt').textContent = turningOff ? 'Pausing\\u2026' : 'Resuming\\u2026';
  try {
    await api('/api/pause', {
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

// One delegated handler for every copy button on the page.
document.addEventListener('click', async (e) => {
  const b = e.target.closest && e.target.closest('.copy');
  if (!b) return;
  const v = b.dataset.copy || '';
  try {
    await navigator.clipboard.writeText(v);
  } catch (err) {
    // Clipboard API needs a secure context; over plain http on the LAN it is
    // unavailable, so fall back to a selection the user can copy by hand.
    const ta = document.createElement('textarea');
    ta.value = v; document.body.appendChild(ta); ta.select();
    try { document.execCommand('copy'); } catch (e2) { /* nothing more to try */ }
    ta.remove();
  }
  const was = b.textContent;
  b.textContent = 'copied'; b.classList.add('done');
  setTimeout(() => { b.textContent = was; b.classList.remove('done'); }, 1200);
});

$('q').addEventListener('input', () => { clearTimeout(window._d); window._d = setTimeout(tickLog, 250); });
$('polls').addEventListener('change', tickLog);
// Stop hammering the server while the tab is in the background on a phone.
document.addEventListener('visibilitychange', () => {
  if (document.hidden) { clearInterval(t1); clearInterval(t2); clearInterval(t3); } else start();
});
start();
</script>
</body>
</html>`;

/**
 * Render the page.
 * @param {{mode?: 'served'|'static'}} [opts]
 */
export function renderPage({ mode = 'served' } = {}) {
  const flag = mode === 'static' ? '<script>window.HAI_STATIC = true;</script>\n' : '';
  return HEAD + flag + SCRIPT;
}

/** The page as the bot serves it at /. */
export const PAGE = renderPage({ mode: 'served' });
