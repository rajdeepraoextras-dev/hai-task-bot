// The Pages copy must not go stale.
//
// endpoint.json has always been kept current, so the static dashboard always
// knew which bot to talk to. Nothing kept the PAGE current: it was built and
// committed by hand. On 2026-09-21 the dashboard was redesigned and deployed,
// the tunnel served the new page, and the stable GitHub Pages link went on
// serving the old one with nothing anywhere to say it was stale. The bot now
// publishes the page alongside the endpoint.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';

test('the tunnel publishes the page, not just the endpoint', async () => {
  const src = await readFile(new URL('./tunnel.mjs', import.meta.url), 'utf8');
  assert.match(src, /import \{[^}]*publishPage[^}]*\} from '\.\/pages\.mjs';/, 'publishPage must be imported');
  assert.match(
    src,
    /publishPage\(config, renderPage\(\{ mode: 'static' \}\)\)/,
    'the STATIC render is what Pages serves; the served render would call the wrong origin',
  );
  assert.match(src, /publishEndpoint\(config, url\)/, 'and the endpoint must still be published');
});

test('an unchanged page is not committed', async () => {
  // A restart that changes nothing must cost one API read, not a commit on
  // every tunnel bounce - and the tunnel bounces often.
  const src = await readFile(new URL('./pages.mjs', import.meta.url), 'utf8');
  assert.match(src, /if \(sha === mine\) return \{ ok: true, unchanged: true \};/, 'must short-circuit on an identical blob');
});

test('the blob hash matches how git names a blob', async () => {
  // If this is wrong, every publish looks changed and the repo grows a commit
  // per restart - or worse, looks unchanged and never updates again.
  const src = await readFile(new URL('./pages.mjs', import.meta.url), 'utf8');
  assert.match(src, /'blob ' \+ body\.length \+ '\\u0000'/, 'git prefixes "blob <bytes>\\0"');

  // Verified against a value git itself produces: `git hash-object` of "hi\n".
  const body = Buffer.from('hi\n');
  const mine = createHash('sha1')
    .update('blob ' + body.length + '\u0000')
    .update(body)
    .digest('hex');
  assert.equal(mine, '45b983be36b73c0788dc9cbcb76cbb80fc7bb057', 'must agree with git hash-object');
});

test('the static build is what gets published, and it differs from the served one', async () => {
  // They diverge deliberately: the served page calls its own origin, the static
  // one learns the origin from endpoint.json and carries the token as a header.
  const { renderPage } = await import('./dashboard-page.mjs');
  const stat = renderPage({ mode: 'static' });
  const served = renderPage({ mode: 'served' });
  assert.notEqual(stat, served, 'publishing the served page would point Pages at the wrong origin');
  assert.ok(stat.length > 1000, 'the static build should be a whole page');
});

test('the two publishes are serialised, not raced', async () => {
  // They commit to the same branch and the GitHub Contents API 409s when two
  // commits race on it. Firing them together is exactly what failed on the
  // first deploy after page publishing was added: endpoint.json landed and
  // index.html came back "409 is at <sha> but expected <sha>", leaving the
  // stable link a version behind with nothing to say so.
  const src = await readFile(new URL('./tunnel.mjs', import.meta.url), 'utf8');
  assert.match(
    src,
    /await publishEndpoint\(config, url\)[\s\S]{0,200}await publishPage\(/,
    'the endpoint must be awaited before the page is pushed',
  );
});

test('a conflicted page publish is retried against a fresh sha', async () => {
  const src = await readFile(new URL('./pages.mjs', import.meta.url), 'utf8');
  assert.match(src, /if \(put\.status === 409\)/, 'a conflict must be handled, not just logged');
  assert.match(src, /freshSha/, 'and retried against a re-read sha, since the old one is stale');
  assert.match(src, /if \(freshSha === mine\) return \{ ok: true, unchanged: true \};/,
    'if the winning commit was our own content, there is nothing left to do');
});
