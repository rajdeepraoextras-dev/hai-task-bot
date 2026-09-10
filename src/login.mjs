import readline from 'node:readline';
import { readFile } from 'node:fs/promises';
import { USER_DATA_DIR, CONFIG_PATH } from './lib/paths.mjs';
import { launchContext } from './lib/browser.mjs';
import { openPortal, isAuthenticated } from './lib/hai.mjs';

async function readChannel() {
  try {
    return JSON.parse(await readFile(CONFIG_PATH, 'utf8')).browserChannel || undefined;
  } catch {
    return undefined;
  }
}

function waitForEnter(prompt) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => rl.question(prompt, () => { rl.close(); resolve(); }));
}

const run = async () => {
  const context = await launchContext({ headless: false, channel: await readChannel() });
  const page = context.pages()[0] ?? (await context.newPage());

  await page.goto('https://ai.joinhandshake.com/fellow/projects', { waitUntil: 'domcontentloaded' });

  console.log('\n──────────────────────────────────────────────');
  console.log(' Sign in with Google in the browser window.');
  console.log(' Wait until you can see "Your projects".');
  console.log(' Then return here and press Enter.');
  console.log('──────────────────────────────────────────────\n');
  await waitForEnter('Press Enter once you are logged in… ');

  await openPortal(page);
  const ok = await isAuthenticated(page);

  if (ok) {
    console.log('\n✅ Session saved to', USER_DATA_DIR);
    console.log('   You can now run:  npm run poll   (one check)');
    console.log('                     npm run watch  (keep watching)\n');
  } else {
    console.log('\n❌ Could not confirm a logged-in session. Run "npm run login" again.\n');
  }

  await context.close();
  process.exit(ok ? 0 : 1);
};

run().catch((e) => {
  console.error(e);
  process.exit(1);
});
