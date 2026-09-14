// Every source module must at least parse and evaluate.
//
// This exists because a syntax error shipped to the running bot twice in one
// session: an identifier collision in dashboard.mjs crash-looped the process at
// startup, and nothing caught it because no test imported that file. The unit
// tests cover behaviour of the modules they exercise, which silently leaves the
// rest — dashboard.mjs, tunnel.mjs, prs.mjs, github.mjs — unparsed until the
// bot itself runs them in front of the user.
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
    if (entry.isDirectory()) {
      out.push(...(await sourceFiles(full)));
    } else if (entry.name.endsWith('.mjs') && !entry.name.endsWith('.test.mjs')) {
      out.push(full);
    }
  }
  return out;
}

const files = await sourceFiles(SRC);

test('the source tree is actually being scanned', () => {
  // Guards the glob itself: a broken walk would make every case below vacuous.
  assert.ok(files.length > 10, `expected a full tree, found ${files.length} module(s)`);
  const names = files.map((f) => path.basename(f));
  for (const required of ['dashboard.mjs', 'claim.mjs', 'check.mjs', 'schedule.mjs']) {
    assert.ok(names.includes(required), `${required} should be covered`);
  }
});

for (const file of files) {
  const rel = path.relative(SRC, file).replace(/\\/g, '/');
  test(`${rel} parses and evaluates`, async () => {
    // Entry points guard their own main() behind an import.meta.url check, so
    // importing them here runs no side effects.
    await assert.doesNotReject(() => import(pathToFileURL(file).href));
  });
}
