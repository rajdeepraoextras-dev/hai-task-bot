// Throwaway smoke test: launches the browser, hits the portal, prints what it sees.
// Does NOT need config.json or Telegram. Safe to delete.
import { launchContext } from './lib/browser.mjs';
import { openPortal, checkAuth, getClaimableTasks } from './lib/hai.mjs';

const run = async () => {
  const context = await launchContext({ headless: true });
  try {
    const page = await context.newPage();
    const finalUrl = await openPortal(page);
    const auth = await checkAuth(page);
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
run().catch((e) => {
  console.error(e);
  process.exit(1);
});
