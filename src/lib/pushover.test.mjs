// The loud phone alert on a claim.
//
// It exists because Telegram cannot make a noise on a muted iPhone. Pushover
// holds Apple's Critical Alerts entitlement and can - but only at Emergency
// priority, and only if the request is well formed. The API REJECTS priority 2
// without retry and expire, so a typo there means the one notification worth
// waking for silently never arrives.
//
// It is called without await from the claim path, so it must never throw and
// never hang.
import test from 'node:test';
import assert from 'node:assert/strict';

const { pushoverAlert, pushoverEnabled } = await import('./pushover.mjs');

const CFG = { pushover: { token: 't'.repeat(30), user: 'u'.repeat(30) } };

/** Swap in a fake fetch, capture what was sent, restore afterwards. */
async function capture(fn, impl) {
  const real = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, opts) => {
    calls.push({ url: String(url), opts });
    return impl ? impl() : { ok: true, status: 200, text: async () => '' };
  };
  try {
    await fn();
  } finally {
    globalThis.fetch = real;
  }
  return calls;
}

const body = (c) => Object.fromEntries(new URLSearchParams(c.opts.body));

test('it does nothing at all when not configured', async () => {
  // The common case until the keys are pasted in. It must be a no-op, not a
  // crash on the claim path.
  const calls = await capture(async () => {
    const r = await pushoverAlert({}, 'Task claimed', 'body');
    assert.equal(r.ok, false);
    assert.equal(r.skipped, 'not configured');
  });
  assert.equal(calls.length, 0, 'an unconfigured alert must not hit the network');

  assert.equal(pushoverEnabled({}), false);
  assert.equal(pushoverEnabled({ pushover: { token: 'x' } }), false, 'a token alone is not enough');
  assert.equal(pushoverEnabled({ pushover: { token: 'x', user: 'y' } }), true);
  assert.equal(pushoverEnabled({ pushover: { token: 'x', user: 'y', enabled: false } }), false);
});

test('emergency priority carries retry and expire, or the API rejects it', async () => {
  // This is the one that matters. Pushover returns 400 for priority=2 without
  // both, and the alert would vanish with no sound and no error the caller sees.
  const calls = await capture(() => pushoverAlert(CFG, 'Task claimed', 'a task is yours'));
  assert.equal(calls.length, 1);
  const b = body(calls[0]);
  assert.equal(b.priority, '2', 'claims default to emergency');
  assert.ok(Number(b.retry) >= 30, 'retry is required at priority 2, and 30s is the API minimum');
  assert.ok(Number(b.expire) > 0, 'expire is required at priority 2');
  assert.equal(b.title, 'Task claimed');
  assert.ok(b.sound, 'a sound must be named or the phone may stay silent');
});

test('a lower priority does not send retry/expire', async () => {
  // They are only valid at priority 2; sending them otherwise is a 400.
  const calls = await capture(() =>
    pushoverAlert({ pushover: { ...CFG.pushover, priority: 1 } }, 'x', 'y'),
  );
  const b = body(calls[0]);
  assert.equal(b.priority, '1');
  assert.equal(b.retry, undefined);
  assert.equal(b.expire, undefined);
});

test('a task link is attached so the notification is actionable', async () => {
  const calls = await capture(() => pushoverAlert(CFG, 't', 'm', 'https://example.test/task/1'));
  const b = body(calls[0]);
  assert.equal(b.url, 'https://example.test/task/1');
  assert.ok(b.url_title, 'a bare url with no label reads badly on a lock screen');
});

test('an API failure is swallowed, never thrown', async () => {
  // The claim path calls this without awaiting. A throw here would surface as
  // an unhandled rejection in the middle of a drop.
  const calls = await capture(
    async () => {
      const r = await pushoverAlert(CFG, 't', 'm');
      assert.equal(r.ok, false);
      assert.equal(r.status, 400);
    },
    () => ({ ok: false, status: 400, text: async () => 'application token is invalid' }),
  );
  assert.equal(calls.length, 1);
});

test('a transport failure is swallowed too', async () => {
  await capture(
    async () => {
      const r = await pushoverAlert(CFG, 't', 'm');
      assert.equal(r.ok, false);
      assert.equal(r.status, 0);
    },
    () => {
      throw new Error('getaddrinfo ENOTFOUND');
    },
  );
});

test('the message is bounded so a long body cannot be rejected', async () => {
  const calls = await capture(() => pushoverAlert(CFG, 'x'.repeat(500), 'y'.repeat(5000)));
  const b = body(calls[0]);
  assert.ok(b.title.length <= 250, 'Pushover caps the title');
  assert.ok(b.message.length <= 1024, 'and the message');
});

test('both claim routes raise a loud alert, through one helper', async () => {
  // Wiring, not behaviour: if a call site is lost the feature is silently gone
  // and every test above still passes.
  //
  // Both routes go through loudClaimAlert rather than calling Pushover
  // directly, so the free channel (a claims-only Telegram chat, where iOS lets
  // a loud per-chat tone mean "a task is yours") and the paid one cannot drift
  // apart - a claim must make a noise by whatever route is configured.
  const { readFile } = await import('node:fs/promises');
  const src = await readFile(new URL('./claim.mjs', import.meta.url), 'utf8');

  assert.match(src, /import \{ pushoverAlert \} from '\.\/pushover\.mjs';/);
  assert.match(src, /function loudClaimAlert\(config, title, message, url\)/);

  // One definition plus exactly two call sites: the blind and targeted claims.
  const hits = (src.match(/loudClaimAlert\(/g) || []).length;
  assert.equal(hits, 3, `expected the helper plus both claim sites, found ${hits}`);

  // The helper must try BOTH channels.
  const start = src.indexOf('function loudClaimAlert');
  const body = src.slice(start, src.indexOf('\n}', start));
  assert.match(body, /config\.telegramClaimChatId/, 'the free channel must be attempted');
  assert.match(body, /pushoverAlert\(/, 'and the critical-alert channel too');

  // Never awaited: a phone alert must not sit in front of the next cycle.
  assert.doesNotMatch(src, /await loudClaimAlert\(/, 'the alert must not be awaited on the claim path');
  assert.doesNotMatch(src, /await pushoverAlert\(/);
});
