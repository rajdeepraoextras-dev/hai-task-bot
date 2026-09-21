// A loud alert on the phone the moment a task is actually claimed.
//
// Telegram already carries every notification, but it cannot make a noise on a
// muted iPhone. Pushover can: it holds Apple's Critical Alerts entitlement, so
// with that switched on in its iOS app a message bypasses both the mute switch
// and Do Not Disturb. ntfy was the other candidate and is currently the wrong
// choice - it has no notification sound at all on iOS 26.2+.
//
// Only the claim path uses this. A claim is the one event worth waking someone
// for; everything else stays on Telegram where it belongs.
//
// Emergency priority (2) is deliberate. It repeats until acknowledged, which is
// the difference between "your phone buzzed while you were asleep" and "you
// know you have a task with a 24-hour deadline running".
import { log } from './log.mjs';

const API = 'https://api.pushover.net/1/messages.json';
const TIMEOUT_MS = 6_000;

// Emergency priority must say how often to retry and when to give up, or the
// API rejects it. 30s apart for 5 minutes: insistent, not maddening.
const RETRY_SEC = 30;
const EXPIRE_SEC = 300;

export function pushoverEnabled(config) {
  const p = config?.pushover;
  return Boolean(p && p.enabled !== false && p.token && p.user);
}

/**
 * Send a claim alert. Never throws and never blocks anything that matters:
 * the caller fires it without awaiting, exactly as it does for Telegram.
 *
 * @param {object} config
 * @param {string} title  short, shown in bold on the lock screen
 * @param {string} message
 * @param {string} [url]  tapping the notification opens this
 */
export async function pushoverAlert(config, title, message, url) {
  if (!pushoverEnabled(config)) return { ok: false, skipped: 'not configured' };
  const p = config.pushover;

  const body = new URLSearchParams({
    token: p.token,
    user: p.user,
    title: String(title).slice(0, 250),
    message: String(message).slice(0, 1024),
    // 2 = emergency: repeats until acknowledged. Anything less can be missed.
    priority: String(p.priority ?? 2),
    sound: String(p.sound || 'persistent'),
  });
  if (Number(p.priority ?? 2) === 2) {
    body.set('retry', String(RETRY_SEC));
    body.set('expire', String(EXPIRE_SEC));
  }
  if (url) {
    body.set('url', url);
    body.set('url_title', 'Open the task');
  }

  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), TIMEOUT_MS);
  try {
    const r = await fetch(API, {
      method: 'POST',
      signal: ac.signal,
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body,
    });
    if (!r.ok) {
      const text = await r.text().catch(() => '');
      log(`pushover: alert failed (${r.status}) ${text.slice(0, 160)}`);
      return { ok: false, status: r.status };
    }
    return { ok: true };
  } catch (e) {
    log(`pushover: alert failed ${String(e?.name === 'AbortError' ? 'timed out' : e?.message || e)}`);
    return { ok: false, status: 0 };
  } finally {
    clearTimeout(t);
  }
}
