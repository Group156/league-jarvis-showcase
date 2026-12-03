import test from 'node:test';
import assert from 'node:assert/strict';
import { createPkceAuth, PkceError } from '../packages/account/src/pkce.ts';

const url = 'https://abcdefghijklmnopqrst.supabase.co';
const publishableKey = 'sb_publishable_abcdefghijklmnopqrstuvwx';
const token = 'header.payload.signature';
const challenge = 'a'.repeat(43);
const redirectTo = `http://127.0.0.1:4322/auth/callback?state=${'b'.repeat(43)}`;
const email = 'player@example.invalid';
const emailInput = { email, redirectTo, challenge };
const exchangeInput = { authCode: '11111111-2222-3333-4444-555555555555', verifier: 'c'.repeat(43) };
const session = { access_token: token, token_type: 'bearer', expires_in: 3600, refresh_token: 'private-refresh', user: { email } };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const safeError = (error: unknown) => {
  assert.ok(error instanceof PkceError);
  assert.equal(error.code, 'auth_unavailable');
  assert.equal(error.message, 'Authentication unavailable');
  assert.equal(error.cause, undefined);
  return true;
};
const auth = (fetchImpl: typeof fetch) => createPkceAuth({ url, publishableKey, fetchImpl });

test('PKCE requests stay at the configured origin, disable signup, and retain only access token and expiry', async () => {
  const calls: { url: URL; options: RequestInit }[] = [];
  const client = auth(async (input, options) => {
    const requested = new URL(String(input)); calls.push({ url: requested, options: options! });
    if (requested.pathname === '/auth/v1/otp') return json({});
    if (requested.pathname === '/auth/v1/token') return json(session);
    return new Response(null, { status: 204 });
  });
  assert.equal(await client.requestEmail(emailInput), undefined);
  assert.deepEqual(await client.exchange(exchangeInput), { accessToken: token, expiresInSeconds: 3600 });
  assert.equal(await client.signOut(token), undefined);
  assert.equal(calls.length, 3);
  assert.equal(calls[0].url.searchParams.get('redirect_to'), redirectTo);
  assert.deepEqual(JSON.parse(calls[0].options.body as string), {
    email, create_user: false, code_challenge: challenge, code_challenge_method: 's256',
  });
  assert.equal(calls[1].url.href, url + '/auth/v1/token?grant_type=pkce');
  assert.deepEqual(JSON.parse(calls[1].options.body as string), { auth_code: exchangeInput.authCode, code_verifier: exchangeInput.verifier });
  assert.equal(calls[2].url.href, url + '/auth/v1/logout?scope=local');
  assert.equal(calls[2].options.body, undefined);
  for (const [index, call] of calls.entries()) {
    assert.equal(call.url.origin, url);
    assert.equal(call.options.method, 'POST');
    assert.equal(call.options.redirect, 'error');
    assert.equal(call.options.credentials, 'omit');
    assert.equal(call.options.cache, 'no-store');
    const headers = new Headers(call.options.headers);
    assert.equal(headers.get('apikey'), publishableKey);
    assert.equal(headers.get('authorization'), index === 2 ? `Bearer ${token}` : null);
    assert.equal(call.options.signal?.aborted, true);
  }
});

test('PKCE rejects destination overrides and privileged keys before network access', () => {
  for (const invalidUrl of [url + ':443', url + '/auth', url + '?q=1', url + '#frag', url.replace('https:', 'http:'), url + '.evil.invalid', 'https://user@abcdefghijklmnopqrst.supabase.co', 'http://127.0.0.1']) {
    assert.throws(() => createPkceAuth({ url: invalidUrl, publishableKey }), safeError);
  }
  for (const key of ['', token, 'sb_secret_abcdefghijklmnopqrstuvwx', publishableKey + '\r\n']) {
    assert.throws(() => createPkceAuth({ url, publishableKey: key }), safeError);
  }
});

test('only exact loopback callback destinations and bounded login inputs can send email', async () => {
  let calls = 0;
  const client = auth(async () => { calls++; return json({}); });
  for (const value of [redirectTo.replace('127.0.0.1', 'localhost'), redirectTo.replace('127.0.0.1', '2130706433'), redirectTo.replace('127.0.0.1', '[::1]'), redirectTo.replace('http:', 'https:'), redirectTo.replace(':4322', ':0'), redirectTo.replace(':4322', ':65536'), redirectTo.replace(':4322', ':04322'), redirectTo.replace('/auth/callback', '/other'), redirectTo + '&extra=1', redirectTo + '#fragment', redirectTo.replace('127.0.0.1', 'user@127.0.0.1'), redirectTo.replace('state=', 'state=%61'), redirectTo + '\n']) {
    await assert.rejects(client.requestEmail({ ...emailInput, redirectTo: value }), safeError);
  }
  for (const value of ['', 'a@', '@example.invalid', 'player@example.invalid\r\nsecret', 'p'.repeat(257) + '@example.invalid']) {
    await assert.rejects(client.requestEmail({ ...emailInput, email: value }), safeError);
  }
  for (const value of ['', 'a'.repeat(42), 'a'.repeat(44), '='.repeat(43), challenge + '\n']) {
    await assert.rejects(client.requestEmail({ ...emailInput, challenge: value }), safeError);
  }
  assert.equal(calls, 0);
  await client.requestEmail({ ...emailInput, redirectTo: redirectTo.replace(':4322', ':65535') });
  assert.equal(calls, 1);
});

test('invalid code, verifier and logout token never reach transport', async () => {
  let calls = 0;
  const client = auth(async () => { calls++; return json(session); });
  for (const value of ['', 'https://example.invalid/code', 'a'.repeat(2049), 'secret\r\n']) {
    await assert.rejects(client.exchange({ ...exchangeInput, authCode: value }), safeError);
  }
  for (const value of ['', 'a'.repeat(42), 'a'.repeat(129), '/'.repeat(43)]) {
    await assert.rejects(client.exchange({ ...exchangeInput, verifier: value }), safeError);
  }
  for (const value of ['', 'Bearer ' + token, token + '\n', 'a'.repeat(8193), 'a.b']) {
    await assert.rejects(client.signOut(value), safeError);
  }
  assert.equal(calls, 0);
});

test('provider failures are static, secret-free and never retried', async () => {
  for (const status of [201, 202, 204, 301, 302, 400, 401, 403, 429, 500]) {
    let calls = 0;
    const client = auth(async () => { calls++; return status === 204 ? new Response(null, { status }) : json({ error: email + token + 'secret-internal-error' }, status); });
    await assert.rejects(client.requestEmail(emailInput), safeError);
    assert.equal(calls, 1);
  }
  let calls = 0;
  const client = auth(async () => { calls++; throw new Error(email + token); });
  await assert.rejects(client.exchange(exchangeInput), safeError);
  assert.equal(calls, 1);
  const redirected = json(session);
  Object.defineProperty(redirected, 'redirected', { value: true });
  await assert.rejects(auth(async () => redirected).exchange(exchangeInput), safeError);
  await assert.rejects(auth(async () => json({})).signOut(token), safeError);
});

test('malformed token responses cannot become a session', async () => {
  for (const body of [null, [], 'secret', {}, { ...session, access_token: 'secret' }, { ...session, access_token: 'a'.repeat(8193) }, { ...session, token_type: 'Basic' }, { ...session, expires_in: 0 }, { ...session, expires_in: 86401 }, { ...session, expires_in: 1.5 }, { ...session, expires_in: '3600' }]) {
    await assert.rejects(auth(async () => json(body)).exchange(exchangeInput), safeError);
  }
  for (const response of [new Response('secret', { headers: { 'content-type': 'text/plain' } }), new Response('not-json', { headers: { 'content-type': 'application/json' } }), new Response(Uint8Array.from([0xff]), { headers: { 'content-type': 'application/json' } })]) {
    await assert.rejects(auth(async () => response).exchange(exchangeInput), safeError);
  }
});

test('response headers and streaming bytes enforce the 64 KiB budget', async () => {
  for (const length of ['65537', '-1', 'NaN']) {
    let cancelled = false;
    const stream = new ReadableStream({ cancel() { cancelled = true; } });
    const response = new Response(stream, { headers: { 'content-type': 'application/json', 'content-length': length } });
    await assert.rejects(auth(async () => response).requestEmail(emailInput), safeError);
    assert.equal(cancelled, true);
  }
  let cancelled = false;
  const stream = new ReadableStream({
    start(controller) { controller.enqueue(new Uint8Array(65537)); }, cancel() { cancelled = true; },
  });
  await assert.rejects(auth(async () => new Response(stream, { headers: { 'content-type': 'application/json' } })).exchange(exchangeInput), safeError);
  assert.equal(cancelled, true);
  const emptyChunks = new ReadableStream({ pull(controller) { controller.enqueue(new Uint8Array(0)); } });
  await assert.rejects(auth(async () => new Response(emptyChunks, { headers: { 'content-type': 'application/json' } })).requestEmail(emailInput), safeError);
  const data = new TextEncoder().encode(JSON.stringify({ ...session, padding: 'x'.repeat(5000) }));
  let index = 0;
  const fragments = new ReadableStream({ pull(controller) {
    if (index < data.length) controller.enqueue(data.subarray(index, ++index)); else controller.close();
  } });
  assert.deepEqual(await auth(async () => new Response(fragments, { headers: { 'content-type': 'application/json' } })).exchange(exchangeInput), { accessToken: token, expiresInSeconds: 3600 });
});

test('cancellation bounds stalled fetch and body even when their transport ignores abort', async () => {
  for (const bodyStall of [false, true]) {
    const controller = new AbortController();
    let started!: () => void;
    const ready = new Promise<void>(resolve => { started = resolve; });
    let signal: AbortSignal | undefined;
    const client = auth(async (_input, options) => {
      signal = options?.signal as AbortSignal;
      if (bodyStall) return new Response(new ReadableStream({ pull() { started(); } }, { highWaterMark: 0 }), { headers: { 'content-type': 'application/json' } });
      started(); return new Promise<Response>(() => {});
    });
    const pending = assert.rejects(client.exchange(exchangeInput, controller.signal), safeError);
    await ready; controller.abort(new Error('secret reason')); await pending;
    assert.equal(signal?.aborted, true);
  }
  let calls = 0;
  const controller = new AbortController(); controller.abort();
  const client = auth(async () => { calls++; return json({}); });
  await assert.rejects(client.requestEmail(emailInput, controller.signal), safeError);
  assert.equal(calls, 0);
});

test('the eight-second deadline covers both fetch and body; late responses are discarded', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let release!: (response: Response) => void;
  let bodyStarted!: () => void;
  let cancelled = false;
  const ready = new Promise<void>(resolve => { bodyStarted = resolve; });
  const client = auth(async () => new Promise<Response>(resolve => { release = resolve; }));
  const pending = assert.rejects(client.exchange(exchangeInput), safeError);
  t.mock.timers.tick(6000);
  release(new Response(new ReadableStream({ pull() { bodyStarted(); }, cancel() { cancelled = true; } }, { highWaterMark: 0 }), { headers: { 'content-type': 'application/json' } }));
  await ready;
  t.mock.timers.tick(2000); await pending;
  assert.equal(cancelled, true);
  let lateRelease!: (response: Response) => void;
  let lateCancelled = false;
  const lateClient = auth(async () => new Promise<Response>(resolve => { lateRelease = resolve; }));
  const latePending = assert.rejects(lateClient.requestEmail(emailInput), safeError);
  t.mock.timers.tick(8000); await latePending;
  lateRelease(new Response(new ReadableStream({ cancel() { lateCancelled = true; } }), { headers: { 'content-type': 'application/json' } }));
  await Promise.resolve(); await Promise.resolve();
  assert.equal(lateCancelled, true);
});
