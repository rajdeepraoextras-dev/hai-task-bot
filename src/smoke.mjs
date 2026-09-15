// Throwaway smoke test: launches the browser, hits the portal, prints what it sees.
// Does NOT need config.json or Telegram. Safe to delete.
import { launchContext } from './lib/browser.mjs';
import { openPortal, checkAuth, getClaimableTasks } from './lib/hai.mjs';
import { pathToFileURL } from 'node:url';

const run = async () => {
  const context = await launchContext({ headless: true });
  try {
    const page = await context.newPage();
    const finalUrl = await openPortal(page);
    const auth = await checkAuth(page, { afterNavigation: true });
    console.log('final url :', finalUrl);
    console.log('auth      :', auth);
    if (auth === 'ok') {
      const res = await getClaimableTasks(page, 'a1d39753-ae51-41df-8c86-2b7e73c6bd6b');
      console.log('dynamo    :', JSON.stringify(res));
    }
  } finally {
    await context.close();
  }
};
// Only run when invoked as a script. Importing this module must not start the
// process's real work: importing watch.mjs once launched a second bot, and
// importing skip-task.mjs killed the test runner via its usage/exit path.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  run().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
