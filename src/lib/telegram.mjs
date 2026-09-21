export function escapeHtml(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

// Every caller fires this without awaiting, so a failure is silent by design.
// That is fine for a routine line and not fine for "you just claimed a task".
// The tunnel announce has already been lost this way once - "telegram announce
// failed TypeError: fetch failed", nine seconds after a restart on a home
// connection that dropped briefly. So: a short bounded retry, and a deadline,
// because a hung request on a caller that is not watching never comes back.
const TG_TIMEOUT_MS = 8_000;
const TG_ATTEMPTS = 3;
const TG_BACKOFF_MS = [400, 1_200];

/** Transient failures only. A 400 (bad HTML, bad chat id) never becomes a 200. */
function worthRetrying(status) {
  return status === 0 || status === 429 || (status >= 500 && status < 600);
}

/**
 * @param {object} config
 * @param {string} text
 * @param {string} [chatId] send somewhere other than the usual chat. Used by
 *   the claim alert, which goes to its own chat so a loud custom tone can be
 *   set there WITHOUT making every routine availability ping loud too - iOS
 *   notification sounds are per-chat, not per-message.
 */
export async function sendTelegram(config, text, chatId) {
  const url = `https://api.telegram.org/bot${config.telegramBotToken}/sendMessage`;
  let last = null;

  for (let attempt = 0; attempt < TG_ATTEMPTS; attempt++) {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), TG_TIMEOUT_MS);
    try {
      const res = await fetch(url, {
        method: 'POST',
        signal: ac.signal,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          chat_id: chatId || config.telegramChatId,
          text,
          parse_mode: 'HTML',
          disable_web_page_preview: false,
        }),
      });
      if (res.ok) return;
      const body = await res.text().catch(() => '');
      const err = new Error(`Telegram sendMessage failed: ${res.status} ${body}`);
      if (!worthRetrying(res.status)) throw err;
      last = err;
    } catch (e) {
      // Rethrow a non-retryable we raised ourselves; keep anything else.
      if (e instanceof Error && /^Telegram sendMessage failed/.test(e.message) && e !== last) throw e;
      last = e instanceof Error ? e : new Error(String(e));
    } finally {
      clearTimeout(timer);
    }
    const wait = TG_BACKOFF_MS[attempt];
    if (wait != null) await new Promise((r) => setTimeout(r, wait));
  }
  throw last ?? new Error('Telegram sendMessage failed');
}
