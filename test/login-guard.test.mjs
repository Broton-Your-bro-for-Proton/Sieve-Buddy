import { test } from 'node:test';
import assert from 'node:assert/strict';

import { LoginBlockedError, LoginGuard, isAbuseError } from '../addon/lib/login-guard.js';
import { ProtonApiError, ProtonClient } from '../addon/lib/proton-api.js';

const memory = () => {
  let value = null;
  return { load: async () => value, save: async (v) => (value = structuredClone(v)) };
};
const clock = (start = Date.parse('2026-11-04T10:00:00Z')) => {
  let t = start;
  const now = () => t;
  now.advance = (ms) => (t += ms);
  return now;
};
const MIN = 60_000;

test('at most three password attempts per 15 minutes', async () => {
  const now = clock();
  const g = new LoginGuard(memory(), now);
  for (let i = 0; i < 3; i++) await g.beforeAttempt();
  await assert.rejects(g.beforeAttempt(), LoginBlockedError);
  now.advance(15 * MIN + 1);
  await g.beforeAttempt();
});

test('wrong password and captcha do not cause a pause, other errors back off exponentially', async () => {
  const now = clock();
  const g = new LoginGuard(memory(), now);
  await g.onError(new ProtonApiError('Incorrect login credentials', { status: 422, code: 8002 }));
  await g.onError(new ProtonApiError('CAPTCHA', { status: 422, code: 9001 }));
  assert.equal((await g.status()).blockedUntil, null);

  await g.onError(new ProtonApiError('Something odd', { status: 422, code: 12345 }));
  assert.equal((await g.status()).blockedUntil, now() + 5 * MIN);
  await g.onError(new ProtonApiError('Something odd', { status: 500 }));
  assert.equal((await g.status()).blockedUntil, now() + 10 * MIN);
  await g.onSuccess();
  assert.equal((await g.status()).blockedUntil, null);
});

test('Proton abuse message causes no pause, the login says to use the web login first', async () => {
  const now = clock();
  const g = new LoginGuard(memory(), now);
  const message =
    'Our systems detected unusual activity targeting your account. To protect you from potential compromise, we have temporarily limited access to it.';
  assert.equal(isAbuseError(new ProtonApiError(message, { status: 422, code: 2028 })), true);
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({ Code: 2028, Error: message }), { status: 422 });
  try {
    const client = new ProtonClient({ bcrypt: {}, store: memory(), guard: g });
    await assert.rejects(client.login('a', 'b'), (e) => e.code === 2028 && /Proton web login, then try again/.test(e.message));
  } finally {
    globalThis.fetch = realFetch;
  }
  const s = await g.status();
  assert.equal(s.blockedUntil, null);
  assert.equal(s.lastError.code, 2028);
  await g.beforeAttempt();
});

test('the client consults the guard and does not even contact Proton while blocked', async () => {
  const now = clock();
  const guard = new LoginGuard(memory(), now);
  await guard.onError(new ProtonApiError('server error', { status: 500 }));
  let calls = 0;
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    calls++;
    throw new Error('must not be called');
  };
  try {
    const client = new ProtonClient({ bcrypt: {}, store: memory(), guard });
    await assert.rejects(client.login('a', 'b'), LoginBlockedError);
    assert.equal(calls, 0);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('API errors are reported to the logging hook without secrets', async () => {
  const seen = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({ Code: 2028, Error: 'unusual activity' }), { status: 422 });
  try {
    const client = new ProtonClient({ bcrypt: {}, store: memory(), onApiError: (i) => seen.push(i) });
    await assert.rejects(client.request('POST', 'core/v4/auth/info', { body: { Username: 'x' }, auth: false }));
    assert.deepEqual(seen, [{ method: 'POST', path: 'core/v4/auth/info', status: 422, code: 2028, message: 'unusual activity' }]);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('Proton\'s captcha request is not abuse, although it links to the appeal-abuse page', async () => {
  const now = clock();
  const g = new LoginGuard(memory(), now);
  const captcha = new ProtonApiError(
    'For security reasons, please complete CAPTCHA. If you can\'t pass it, please try updating your app or contact us here: https://proton.me/support/appeal-abuse',
    { status: 422, code: 9001 },
  );
  assert.equal(isAbuseError(captcha), false);
  await g.onError(captcha);
  assert.equal((await g.status()).blockedUntil, null);
});

test('a 24-hour pause stored by 0.6.5 is lifted, a backoff pause stays', async () => {
  const now = clock();
  const at = now() - 60 * MIN;
  const old = memory();
  await old.save({ attempts: [], failures: 0, blockedUntil: at + 24 * 60 * MIN, reason: 'x', lastError: { at, code: 9001 } });
  assert.equal((await new LoginGuard(old, now).status()).blockedUntil, null);
  await new LoginGuard(old, now).beforeAttempt();

  const backoff = new LoginGuard(memory(), now);
  await backoff.onError(new ProtonApiError('server error', { status: 500 }));
  assert.equal((await backoff.status()).blockedUntil, now() + 5 * MIN);
});
