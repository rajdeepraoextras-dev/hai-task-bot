import { chromium } from 'playwright';
import { mkdir } from 'node:fs/promises';
import { USER_DATA_DIR, DATA_DIR } from './paths.mjs';

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

/**
 * Launch the shared persistent browser profile.
 * @param {object} opts
 * @param {boolean} [opts.headless]
 * @param {string}  [opts.channel]  e.g. "chrome" or "msedge" to use an installed browser
 */
export async function launchContext({ headless = true, channel } = {}) {
  await mkdir(DATA_DIR, { recursive: true });
  return chromium.launchPersistentContext(USER_DATA_DIR, {
    headless,
    channel: channel || undefined,
    viewport: { width: 1280, height: 800 },
    userAgent: UA,
    locale: 'en-US',
    timezoneId: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
    args: ['--disable-blink-features=AutomationControlled'],
  });
}
