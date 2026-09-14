// The dashboard page is one big JS template literal, which means every `\n`,
// backtick and ${...} inside it is interpreted TWICE: once when the module is
// evaluated, and again by the browser. On 2026-09-12 a `\n` in a confirm()
// message was unescaped into a real newline, producing an unterminated string
// literal. The whole <script> failed to parse, so the page rendered its static
// headings and nothing else: no data, no log, pill stuck on "connecting".
//
// Nothing in the unit tests could see that, because the page is never parsed as
// JavaScript anywhere else. So: parse it here.
import test from 'node:test';
import assert from 'node:assert/strict';
import { PAGE } from './dashboard-page.mjs';

/** Every <script> body in the page. */
function scripts(html) {
  const out = [];
  const re = /<script\b[^>]*>([\s\S]*?)<\/script>/gi;
  let m;
  while ((m = re.exec(html))) out.push(m[1]);
  return out;
}

test('the dashboard page contains at least one inline script', () => {
  assert.ok(scripts(PAGE).length >= 1, 'nothing to validate means this test is lying to us');
});

test('every inline script parses as valid JavaScript', () => {
  scripts(PAGE).forEach((src, i) => {
    // new Function parses without executing, so this is a pure syntax check and
    // needs no DOM.
    assert.doesNotThrow(() => new Function(src), `<script> #${i + 1} does not parse`);
  });
});

test('no stray unescaped newline inside a single-quoted string', () => {
  // The precise shape of the 2026-09-12 break: a quote opened, then a raw line
  // ending before it closed.
  for (const src of scripts(PAGE)) {
    for (const [n, line] of src.split('\n').entries()) {
      const withoutEscapes = line.replace(/\\./g, '');
      const singles = (withoutEscapes.match(/'/g) || []).length;
      assert.equal(singles % 2, 0, `line ${n + 1} leaves a single-quoted string open: ${line.trim().slice(0, 90)}`);
    }
  }
});

test('the page still wires up the pieces the bot depends on', () => {
  // Cheap smoke checks: if an element id is renamed in the HTML but not in the
  // script (or the other way round), the page silently half-works.
  for (const id of ['pill', 'pilltxt', 'stats', 'avail', 'held', 'days', 'cfg', 'health', 'log', 'powerBtn', 'powerTxt']) {
    assert.ok(PAGE.includes(`id="${id}"`), `missing element id="${id}"`);
    assert.ok(PAGE.includes(`'${id}'`), `nothing in the script references '${id}'`);
  }
  for (const path of ['/api/status', '/api/logs', '/api/pause', '/prs']) {
    assert.ok(PAGE.includes(path), `page never calls ${path}`);
  }
});

test('every timestamp helper is pinned to IST, not the viewer locale', () => {
  // A phone in another timezone must still show the times the bot and the
  // portal actually operate in, so none of these may fall back to the default
  // locale/zone.
  // Each helper body contains its own semicolons, so match through to the
  // closing "};" rather than stopping at the first one.
  const helpers = PAGE.match(/const fmt\w+ = \(v\) => \{[\s\S]*?\};/g) || [];
  assert.ok(helpers.length >= 3, `expected the time helpers, found ${helpers.length}`);
  for (const h of helpers) {
    assert.match(h, /timeZone:\s*IST/, `helper is not pinned to IST: ${h.slice(0, 90)}`);
    assert.doesNotMatch(h, /toLocale\w*\(undefined/, `helper uses the viewer locale: ${h.slice(0, 90)}`);
  }
});
