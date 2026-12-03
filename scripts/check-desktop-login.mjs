import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { createPkceAuth } from '../packages/account/src/pkce.ts';
import { createAccountReader } from '../packages/account/src/supabase.ts';
import { startDesktopLogin } from '../apps/desktop-login/src/server.ts';
import { runAccountCoach } from '../apps/coach/src/account-session.ts';
import { runNativeCoach } from '../apps/coach/src/bridge.ts';
import { runDesktopSession } from '../apps/desktop-login/src/session.ts';

// Real loopback HTTP broker, PKCE transport, account reader, and native executable.
// Only hosted provider HTTP is substituted. No email is sent and no hosted login,
// real-game behavior, or Windows performance result is claimed by this check.
const executable = resolve(process.argv[2]);
const replayFile = resolve('fixtures/synthetic-session.json');
const providerUrl = 'https://abcdefghijklmnopqrst.supabase.co';
const publishableKey = 'sb_publishable_abcdefghijklmnopqrstuvwx';
const subject = '10000000-0000-4000-8000-000000000001';
const token = 'synthetic.private.token';
const email = 'private-fixture@example.invalid';
const time = '2026-09-22T00:00:00Z';
const authCode = '11111111-2222-3333-4444-555555555555';
const json = body => new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });

for (const scenario of ['verified', 'cancelled']) {
  const external = new AbortController();
  const localConsent = new AbortController();
  let nativeStarts = 0; let frames = 0; let accountCalls = 0;
  const authCalls = [];
  let redirectTo; let challenge;
  const auth = createPkceAuth({ url: providerUrl, publishableKey, fetchImpl: async (input, options) => {
    const requested = new URL(input);
    authCalls.push(requested.pathname);
    assert.equal(requested.origin, providerUrl);
    assert.equal(options.method, 'POST');
    assert.equal(options.redirect, 'error');
    assert.equal(options.credentials, 'omit');
    assert.equal(new Headers(options.headers).get('apikey'), publishableKey);
    if (requested.pathname === '/auth/v1/otp') {
      redirectTo = requested.searchParams.get('redirect_to');
      const body = JSON.parse(options.body);
      assert.equal(body.email, email); assert.equal(body.create_user, false);
      assert.equal(body.code_challenge_method, 's256');
      challenge = body.code_challenge;
      return json({});
    }
    if (requested.pathname === '/auth/v1/token') {
      assert.equal(requested.searchParams.get('grant_type'), 'pkce');
      const body = JSON.parse(options.body);
      assert.equal(body.auth_code, authCode);
      assert.equal(createHash('sha256').update(body.code_verifier).digest('base64url'), challenge);
      return json({ access_token: token, expires_in: 3600, token_type: 'bearer',
        refresh_token: 'PRIVATE REFRESH TOKEN', user: { id: subject, email } });
    }
    assert.equal(requested.pathname, '/auth/v1/logout');
    assert.equal(requested.searchParams.get('scope'), 'local');
    assert.equal(new Headers(options.headers).get('authorization'), `Bearer ${token}`);
    return new Response(null, { status: 204 });
  } });
  const readAccount = createAccountReader({ url: providerUrl, publishableKey, fetchImpl: async (input, options) => {
    accountCalls++;
    assert.equal(new Headers(options.headers).get('authorization'), `Bearer ${token}`);
    const path = new URL(input).pathname;
    assert.ok(['/auth/v1/user', '/rest/v1/profiles', '/rest/v1/privacy_consents'].includes(path));
    return json(path === '/auth/v1/user' ? { id: subject } : path === '/rest/v1/profiles'
      ? [{ id: subject, display_name: 'PRIVATE FIXTURE NAME', region: null, timezone: null,
        onboarding_completed_at: null, created_at: time, updated_at: time }] : []);
  } });
  const login = await startDesktopLogin({ auth, signal: external.signal, port: 0 });
  const launch = new URL(login.url);
  const headers = { 'Content-Type': 'application/json', Origin: launch.origin, 'X-Jarvis-Launch': launch.hash.slice(1) };
  const operation = (async () => {
    const session = await login.result;
    assert.ok(session.expiresAtMonotonicMs > performance.now());
    return runAccountCoach({ executable, replayFile, origin: 'replay', readAccount,
      getAccessToken: async () => {
        assert.ok(performance.now() < session.expiresAtMonotonicMs);
        return session.accessToken;
      }, sessionSignal: external.signal, localConsentSignal: localConsent.signal,
      localProcessingGranted: true, onFrame: () => { frames++; },
    }, { runNative: options => { nativeStarts++; return runNativeCoach(options); } });
  })();
  // Attach a rejection handler before driving the cancellation callback.
  const expectedCancellation = scenario === 'cancelled'
    ? assert.rejects(operation, { message: 'desktop_login_unavailable' }) : undefined;
  try {
    if (scenario === 'cancelled') {
      const cancelled = await fetch(`${launch.origin}/cancel`, { method: 'POST', headers });
      assert.equal(cancelled.status, 200);
      assert.deepEqual(await cancelled.json(), { status: 'cancelled' });
      await expectedCancellation;
      assert.equal(nativeStarts, 0); assert.equal(frames, 0); assert.equal(accountCalls, 0);
      assert.equal(authCalls.length, 0);
      continue;
    }
    const blocked = await fetch(`${launch.origin}/email`, { method: 'POST',
      headers: { ...headers, Origin: 'https://untrusted.example.invalid' }, body: JSON.stringify({ email }) });
    assert.equal(blocked.status, 403); await blocked.arrayBuffer();
    assert.equal(authCalls.length, 0);
    const oversized = await fetch(`${launch.origin}/email`, { method: 'POST', headers, body: JSON.stringify({ email: 'a'.repeat(1024) }) });
    assert.equal(oversized.status, 400); await oversized.arrayBuffer();
    assert.equal(authCalls.length, 0);
    const requested = await fetch(`${launch.origin}/email`, { method: 'POST', headers, body: JSON.stringify({ email }) });
    assert.equal(requested.status, 200);
    assert.deepEqual(await requested.json(), { status: 'check_email' });
    assert.equal(new URL(redirectTo).origin, launch.origin);
    assert.equal(nativeStarts, 0); assert.equal(accountCalls, 0);
    const callback = new URL(redirectTo); callback.searchParams.set('code', authCode);
    const exchanged = await fetch(callback, { redirect: 'manual' });
    assert.equal(exchanged.status, 303);
    assert.equal(exchanged.headers.get('location'), '/complete');
    assert.equal(await exchanged.text(), '');
    const report = await operation;
    assert.equal(report.accountVerified, true); assert.equal(report.frames, 4); assert.equal(report.transitions, 4);
    assert.equal(nativeStarts, 1); assert.equal(frames, 4); assert.equal(accountCalls, 3);
    assert.equal(report.speak, false); assert.equal(report.cloudUpload, false);
    for (const privateValue of [token, subject, email, 'PRIVATE']) assert.equal(JSON.stringify(report).includes(privateValue), false);
    assert.deepEqual(authCalls, ['/auth/v1/otp', '/auth/v1/token']);
    await auth.signOut(token);
    assert.equal(authCalls.at(-1), '/auth/v1/logout');
  } finally { login.close(); external.abort(); localConsent.abort(); }
}


// Exercise the production orchestrator too: credentials must travel through its
// memory-only session lifetime rather than a test-assembled account runner.
for (const scenario of ['verified', 'cancelled_before_login', 'local_stop']) {
  const external = new AbortController(); const localConsent = new AbortController();
  let frames = 0; let accountCalls = 0; let providerCalls = 0;
  let redirectTo; let challenge; let drive;
  const auth = createPkceAuth({ url: providerUrl, publishableKey, fetchImpl: async (input, options) => {
    providerCalls++;
    const requested = new URL(input); const body = JSON.parse(options.body);
    assert.equal(requested.origin, providerUrl);
    if (requested.pathname === '/auth/v1/otp') {
      assert.equal(body.email, email); assert.equal(body.create_user, false);
      redirectTo = requested.searchParams.get('redirect_to'); challenge = body.code_challenge;
      return json({});
    }
    assert.equal(requested.pathname, '/auth/v1/token');
    assert.equal(body.auth_code, authCode);
    assert.equal(createHash('sha256').update(body.code_verifier).digest('base64url'), challenge);
    return json({ access_token: token, expires_in: 3600, token_type: 'bearer', refresh_token: 'PRIVATE REFRESH TOKEN' });
  } });
  const readAccount = createAccountReader({ url: providerUrl, publishableKey, fetchImpl: async (input, options) => {
    accountCalls++;
    assert.equal(new Headers(options.headers).get('authorization'), `Bearer ${token}`);
    const path = new URL(input).pathname;
    assert.ok(['/auth/v1/user', '/rest/v1/profiles', '/rest/v1/privacy_consents'].includes(path));
    return json(path === '/auth/v1/user' ? { id: subject } : path === '/rest/v1/profiles'
      ? [{ id: subject, display_name: 'PRIVATE FIXTURE NAME', region: null, timezone: null,
        onboarding_completed_at: null, created_at: time, updated_at: time }] : []);
  } });
  const operation = runDesktopSession({ executable, replayFile, origin: 'replay', auth, readAccount,
    signal: external.signal, localConsentSignal: localConsent.signal, localProcessingGranted: true,
    onLoginUrl: value => {
      if (scenario === 'cancelled_before_login') { external.abort(); return; }
      drive = (async () => {
        const launch = new URL(value);
        assert.equal(launch.origin, 'http://127.0.0.1:4322');
        const requested = await fetch(`${launch.origin}/email`, { method: 'POST',
          headers: { 'Content-Type': 'application/json', Origin: launch.origin, 'X-Jarvis-Launch': launch.hash.slice(1) },
          body: JSON.stringify({ email }),
        });
        assert.equal(requested.status, 200); await requested.arrayBuffer();
        assert.equal(frames, 0); assert.equal(accountCalls, 0);
        const callback = new URL(redirectTo); callback.searchParams.set('code', authCode);
        const completed = await fetch(callback, { redirect: 'manual' });
        assert.equal(completed.status, 303); assert.equal(await completed.text(), '');
      })();
      // Convert browser-driver failure into a bounded session failure, while
      // preserving the original assertion through the awaited driver below.
      void drive.catch(() => external.abort());
    },
    onFrame: () => { frames++; if (scenario === 'local_stop') localConsent.abort(); },
  });
  try {
    if (scenario === 'cancelled_before_login') {
      await assert.rejects(operation, { message: 'desktop_login_unavailable' });
      assert.equal(providerCalls, 0); assert.equal(accountCalls, 0); assert.equal(frames, 0);
    } else if (scenario === 'local_stop') {
      await assert.rejects(operation, { code: 'stopped' });
      await drive;
      assert.equal(providerCalls, 2); assert.equal(accountCalls, 3); assert.equal(frames, 1);
    } else {
      const report = await operation; await drive;
      assert.equal(report.accountVerified, true); assert.equal(report.frames, 4); assert.equal(report.transitions, 4);
      assert.equal(report.speak, false); assert.equal(report.cloudUpload, false);
      assert.equal(providerCalls, 2); assert.equal(accountCalls, 3); assert.equal(frames, 4);
      for (const privateValue of [token, subject, email, 'PRIVATE']) assert.equal(JSON.stringify(report).includes(privateValue), false);
    }
  } finally { external.abort(); localConsent.abort(); }
}
console.log('Loopback broker and production desktop session → PKCE/account adapters (fixture provider HTTP) → real native replay passed; pre-login cancellation and post-auth local stop checked');
