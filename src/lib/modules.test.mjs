// Every source module must at least parse and evaluate.
//
// A syntax error and a broken import have each crash-looped the running bot in
// this project, both in files no other test imported. The unit tests cover the
// behaviour of the modules they exercise and silently leave the rest unparsed
// until the bot runs them in front of the user.
//
// Deliberately mechanical: it globs the tree rather than naming modules, so a
// new file is covered the moment it is added.
process.env.HAI_BOT_REQ_LIMIT = '0';

import test from 'node:test';
import assert from 'node:assert/strict';
import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const SRC = path.resolve(import.meta.dirname, '..');

async function sourceFiles(dir) {
  const out = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await sourceFiles(full)));
    else if (entry.name.endsWith('.mjs') && !entry.name.endsWith('.test.mjs')) out.push(full);
  }
  return out;
}

const files = await sourceFiles(SRC);

test('the source tree is actually being scanned', () => {
  // Guards the glob itself: a broken walk would make every case below vacuous.
  assert.ok(files.length > 10, `expected a full tree, found ${files.length} module(s)`);
  const names = files.map((f) => path.basename(f));
  for (const required of ['dashboard.mjs', 'claim.mjs', 'check.mjs', 'watch.mjs']) {
    assert.ok(names.includes(required), `${required} should be covered`);
  }
});

for (const file of files) {
  const rel = path.relative(SRC, file).split(path.sep).join('/');
  test(`${rel} parses and evaluates`, async () => {
    // Entry points guard their own run() behind an import.meta.url check, so
    // importing them here must start nothing. If one ever stops doing that,
    // this test hangs or starts a bot — which is itself the signal.
    await assert.doesNotReject(() => import(pathToFileURL(file).href));
  });
}
