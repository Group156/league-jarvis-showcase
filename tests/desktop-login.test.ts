import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer, request, type IncomingHttpHeaders } from 'node:http';
import test from 'node:test';
import { performance } from 'node:perf_hooks';
import { startDesktopLogin } from '../apps/desktop-login/src/server.ts';

type Auth = Parameters<typeof startDesktopLogin>[0]['auth'];
type Broker = Awaited<ReturnType<typeof startDesktopLogin>>;
const TOKEN = 'private_header.private_payload.private_signature';
const EMAIL = 'player@example.test';
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}
function fakeAuth(overrides: Partial<Auth> = {}) {
  const emails: Parameters<Auth['requestEmail']>[0][] = [];
  const exchanges: Parameters<Auth['exchange']>[0][] = [];
  const auth: Auth = {
    async requestEmail(input) { emails.push(input); },
    async exchange(input) { exchanges.push(input); return { accessToken: TOKEN, expiresInSeconds: 600 }; },
    async signOut() {},
    ...overrides,
  };
  return { auth, emails, exchanges };
}
function http(url: string, options: { method?: string; headers?: Record<string, string>; body?: string; chunked?: boolean } = {}) {
  return new Promise<{ status: number; headers: IncomingHttpHeaders; body: string }>((resolve, reject) => {
    const headers = { ...options.headers };
    if (options.body !== undefined && !options.chunked) headers['content-length'] = String(Buffer.byteLength(options.body));
    const call = request(url, { method: options.method ?? 'GET', headers }, response => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', chunk => { body += chunk; });
      response.on('error', reject);
      response.on('end', () => resolve({ status: response.statusCode!, headers: response.headers, body }));
    });
    call.setTimeout(3000, () => call.destroy(new Error('test_http_timeout')));
    call.on('error', reject);
    if (options.chunked && options.body !== undefined) {
      for (let start = 0; start < options.body.length; start += 100) call.write(options.body.slice(start, start + 100));
      call.end();
    } else call.end(options.body);
  });
}
function launch(broker: Broker) {
  const url = new URL(broker.url);
  return { origin: url.origin, headers: { origin: url.origin, 'x-jarvis-launch': url.hash.slice(1), 'content-type': 'application/json' } };
}
async function email(broker: Broker) {
  const { origin, headers } = launch(broker);
  return await http(`${origin}/email`, { method: 'POST', headers, body: JSON.stringify({ email: EMAIL }) });
}
function callback(redirect: string, state?: string) {
  const url = new URL(redirect);
  url.searchParams.set('code', 'single_use_code');
  if (state !== undefined) url.searchParams.set('state', state);
  return url.href;
}
const unavailable = (error: unknown) => error instanceof Error && error.message === 'desktop_login_unavailable';

test('loopback email PKCE binds challenge to exchanged verifier without exposing access token to the browser', async () => {
  const fake = fakeAuth();
  const broker = await startDesktopLogin({ auth: fake.auth, signal: new AbortController().signal, port: 0 });
  try {
    const { origin } = launch(broker);
    const page = await http(origin);
    assert.equal(page.status, 200);
    assert.equal(page.headers['cache-control'], 'no-store');
    assert.equal(page.headers['referrer-policy'], 'no-referrer');
    assert.match(String(page.headers['content-security-policy']), /frame-ancestors 'none'/u);
    assert.equal(page.body.includes(new URL(broker.url).hash.slice(1)), false);
    assert.equal((await email(broker)).status, 200);
    assert.equal(fake.emails.length, 1);
    assert.equal(fake.emails[0].email, EMAIL);
    const redirect = new URL(fake.emails[0].redirectTo);
    assert.equal(redirect.origin, origin);
    assert.equal(redirect.pathname, '/auth/callback');
    assert.match(redirect.searchParams.get('state')!, /^[A-Za-z0-9_-]{43}$/u);
    const exchangeBefore = performance.now();
    const response = await http(callback(redirect.href));
    const result = await broker.result;
    const exchangeAfter = performance.now();
    assert.equal(response.status, 303);
    assert.equal(response.headers.location, '/complete');
    assert.equal(result.accessToken, TOKEN);
    assert.ok(result.expiresAtMonotonicMs >= exchangeBefore + 600000);
    assert.ok(result.expiresAtMonotonicMs <= exchangeAfter + 600000);
    assert.equal(fake.exchanges.length, 1);
    assert.equal(fake.exchanges[0].authCode, 'single_use_code');
    assert.equal(createHash('sha256').update(fake.exchanges[0].verifier).digest('base64url'), fake.emails[0].challenge);
    const complete = await http(`${origin}/complete`);
    assert.equal(complete.status, 200);
    for (const output of [page, response, complete]) {
      assert.equal(JSON.stringify(output).includes(TOKEN), false);
      assert.equal(JSON.stringify(output).includes(fake.exchanges[0].verifier), false);
    }
  } finally { broker.close(); }
});

test('concurrent or repeated email requests cannot send a second email', async () => {
  const entered = deferred<void>(); const release = deferred<void>(); let sends = 0;
  const fake = fakeAuth({ async requestEmail() { sends += 1; entered.resolve(); await release.promise; } });
  const broker = await startDesktopLogin({ auth: fake.auth, signal: new AbortController().signal, port: 0 });
  let first: ReturnType<typeof email> | undefined;
  try {
    first = email(broker);
    await entered.promise;
    assert.equal((await email(broker)).status, 409);
    assert.equal(sends, 1);
    release.resolve();
    assert.equal((await first).status, 200);
    assert.equal((await email(broker)).status, 409);
    assert.equal(sends, 1);
  } finally { release.resolve(); await first?.catch(() => {}); broker.close(); }
});

test('origin, launch capability and Host checks reject unauthorized email and cancellation', async () => {
  const fake = fakeAuth();
  const broker = await startDesktopLogin({ auth: fake.auth, signal: new AbortController().signal, port: 0 });
  try {
    const { origin, headers } = launch(broker);
    const denied = [
      { ...headers, origin: 'https://attacker.example' },
      { ...headers, 'x-jarvis-launch': 'A'.repeat(43) },
      { origin, 'content-type': 'application/json' },
      { 'x-jarvis-launch': headers['x-jarvis-launch'], 'content-type': 'application/json' },
      { ...headers, host: 'attacker.example' },
    ];
    for (const supplied of denied) {
      for (const endpoint of ['/email', '/cancel']) {
        const response = await http(`${origin}${endpoint}`, { method: 'POST', headers: supplied, body: JSON.stringify({ email: EMAIL }) });
        assert.equal(response.status, 403);
      }
    }
    assert.equal(fake.emails.length, 0);
    assert.equal((await email(broker)).status, 200);
  } finally { broker.close(); }
});

test('callback state and duplicate parameters are rejected and exchange cannot be replayed', async () => {
  const entered = deferred<void>(); const release = deferred<void>(); let exchanges = 0;
  const fake = fakeAuth({ async exchange() { exchanges += 1; entered.resolve(); await release.promise; return { accessToken: TOKEN, expiresInSeconds: 600 }; } });
  const broker = await startDesktopLogin({ auth: fake.auth, signal: new AbortController().signal, port: 0 });
  let active: ReturnType<typeof http> | undefined;
  try {
    assert.equal((await email(broker)).status, 200);
    const valid = callback(fake.emails[0].redirectTo);
    assert.equal((await http(callback(fake.emails[0].redirectTo, 'wrong_state'))).status, 400);
    assert.equal((await http(`${valid}&code=another_code`)).status, 400);
    assert.equal((await http(`${valid}&state=another_state`)).status, 400);
    assert.equal(exchanges, 0);
    active = http(valid);
    await entered.promise;
    assert.equal((await http(valid)).status, 409);
    assert.equal(exchanges, 1);
    release.resolve();
    assert.equal((await active).status, 303);
    await broker.result;
    assert.ok([400, 409].includes((await http(valid)).status));
    assert.equal(exchanges, 1);
  } finally { release.resolve(); await active?.catch(() => {}); broker.close(); }
});

test('cancelled login rejects immediately and late exchange completion cannot produce a session', async () => {
  const entered = deferred<void>(); const release = deferred<void>(); let exchangeSignal: AbortSignal | undefined;
  const fake = fakeAuth({ async exchange(_input, signal) {
    exchangeSignal = signal; entered.resolve(); await release.promise;
    return { accessToken: TOKEN, expiresInSeconds: 600 };
  } });
  const broker = await startDesktopLogin({ auth: fake.auth, signal: new AbortController().signal, port: 0 });
  let active: ReturnType<typeof http> | undefined;
  try {
    assert.equal((await email(broker)).status, 200);
    const rejection = assert.rejects(broker.result, unavailable);
    active = http(callback(fake.emails[0].redirectTo));
    await entered.promise;
    const { origin, headers } = launch(broker);
    assert.equal((await http(`${origin}/cancel`, { method: 'POST', headers })).status, 200);
    await rejection;
    assert.equal(exchangeSignal?.aborted, true);
    release.resolve();
    const response = await active;
    assert.equal(response.status, 400);
    assert.equal(response.body.includes(TOKEN), false);
    await assert.rejects(broker.result, unavailable);
  } finally { release.resolve(); await active?.catch(() => {}); broker.close(); }
});

test('oversized declared and chunked email bodies never call the email adapter', async () => {
  const fake = fakeAuth();
  const broker = await startDesktopLogin({ auth: fake.auth, signal: new AbortController().signal, port: 0 });
  try {
    const { origin, headers } = launch(broker);
    const body = JSON.stringify({ email: 'x'.repeat(1100) });
    for (const chunked of [false, true]) {
      const response = await http(`${origin}/email`, { method: 'POST', headers, body, chunked });
      assert.equal(response.status, 400);
      assert.equal(fake.emails.length, 0);
    }
    assert.equal((await email(broker)).status, 200);
    assert.equal(fake.emails.length, 1);
  } finally { broker.close(); }
});

test('pre-aborted startup and occupied ports fail without sending email', async () => {
  const fake = fakeAuth();
  const cancelled = new AbortController(); cancelled.abort();
  await assert.rejects(startDesktopLogin({ auth: fake.auth, signal: cancelled.signal, port: 0 }), unavailable);
  const occupied = createServer();
  await new Promise<void>(resolve => occupied.listen(0, '127.0.0.1', resolve));
  try {
    const address = occupied.address();
    assert.ok(address && typeof address !== 'string');
    await assert.rejects(startDesktopLogin({ auth: fake.auth, signal: new AbortController().signal, port: address.port }), unavailable);
    assert.equal(fake.emails.length, 0);
  } finally { await new Promise<void>((resolve, reject) => occupied.close(error => error ? reject(error) : resolve())); }
});

test('abort immediately after startup cancels an in-progress listen without hanging', { timeout: 1000 }, async () => {
  const fake = fakeAuth(); const external = new AbortController();
  const pending = startDesktopLogin({ auth: fake.auth, signal: external.signal, port: 0 });
  external.abort();
  await assert.rejects(pending, unavailable);
  assert.equal(fake.emails.length, 0);
});

test('a valid callback arriving before the email response waits for that email attempt', async () => {
  const entered = deferred<void>(); const release = deferred<void>();
  let redirect = '';
  const fake = fakeAuth({ async requestEmail(input) { redirect = input.redirectTo; entered.resolve(); await release.promise; } });
  const broker = await startDesktopLogin({ auth: fake.auth, signal: new AbortController().signal, port: 0 });
  let emailRequest: ReturnType<typeof email> | undefined;
  let callbackRequest: ReturnType<typeof http> | undefined;
  try {
    emailRequest = email(broker);
    await entered.promise;
    callbackRequest = http(callback(redirect));
    // Another completed HTTP roundtrip lets the pending callback reach the server.
    assert.equal((await http(launch(broker).origin)).status, 200);
    assert.equal(fake.exchanges.length, 0);
    release.resolve();
    assert.equal((await emailRequest).status, 200);
    assert.equal((await callbackRequest).status, 303);
    assert.equal((await broker.result).accessToken, TOKEN);
    assert.equal(fake.exchanges.length, 1);
  } finally {
    release.resolve();
    await Promise.all([emailRequest?.catch(() => {}), callbackRequest?.catch(() => {})]);
    broker.close();
  }
});

test('broker stop signal remains live after successful login and aborts on authenticated cancel', async () => {
  const fake = fakeAuth();
  const broker = await startDesktopLogin({ auth: fake.auth, signal: new AbortController().signal, port: 0 });
  try {
    assert.equal((await email(broker)).status, 200);
    assert.equal((await http(callback(fake.emails[0].redirectTo))).status, 303);
    await broker.result;
    assert.equal(broker.signal.aborted, false);
    const { origin, headers } = launch(broker);
    assert.equal((await http(`${origin}/cancel`, { method: 'POST', headers })).status, 200);
    assert.equal(broker.signal.aborted, true);
  } finally { broker.close(); }
});

test('runtime adapter output rejects a token-like object without coercing or publishing it', async () => {
  let coerced = false;
  const invalidToken = { toString() { coerced = true; return TOKEN; } };
  const fake = fakeAuth({ async exchange() {
    return { accessToken: invalidToken as unknown as string, expiresInSeconds: 600 };
  } });
  const broker = await startDesktopLogin({ auth: fake.auth, signal: new AbortController().signal, port: 0 });
  try {
    const rejection = assert.rejects(broker.result, unavailable);
    assert.equal((await email(broker)).status, 200);
    const response = await http(callback(fake.emails[0].redirectTo));
    assert.equal(response.status, 400);
    await rejection;
    assert.equal(broker.signal.aborted, true);
    assert.equal(coerced, false);
    assert.equal(response.body.includes(TOKEN), false);
  } finally { broker.close(); }
});

test('uncompleted login lifetime expiry closes the broker and rejects the session', async context => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const fake = fakeAuth();
  const broker = await startDesktopLogin({ auth: fake.auth, signal: new AbortController().signal, port: 0 });
  try {
    const rejection = assert.rejects(broker.result, unavailable);
    context.mock.timers.tick(299999);
    assert.equal(broker.signal.aborted, false);
    context.mock.timers.tick(1);
    assert.equal(broker.signal.aborted, true);
    await rejection;
    assert.equal(fake.emails.length, 0);
  } finally { broker.close(); }
});

test('completed login clears the login deadline while preserving explicit session cancellation', async context => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const fake = fakeAuth(); const external = new AbortController();
  const broker = await startDesktopLogin({ auth: fake.auth, signal: external.signal, port: 0 });
  try {
    assert.equal((await email(broker)).status, 200);
    assert.equal((await http(callback(fake.emails[0].redirectTo))).status, 303);
    await broker.result;
    context.mock.timers.tick(300000);
    assert.equal(broker.signal.aborted, false);
    external.abort();
    assert.equal(broker.signal.aborted, true);
  } finally { broker.close(); }
});
