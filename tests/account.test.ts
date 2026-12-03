import test from 'node:test';
import assert from 'node:assert/strict';
import { createAccountReader, AccountError } from '../packages/account/src/supabase.ts';

const url = 'https://abcdefghijklmnopqrst.supabase.co';
const publishableKey = 'sb_publishable_abcdefghijklmnopqrstuvwx';
const token = 'header.payload.signature';
const alice = '10000000-0000-4000-8000-000000000001';
const bob = '10000000-0000-4000-8000-000000000002';
const time = '2026-09-22T05:00:00.123456+00:00';
const profile = { id: alice, display_name: 'Player', region: 'EUW', timezone: 'Europe/Copenhagen', onboarding_completed_at: null, created_at: time, updated_at: time };
const consent = { user_id: alice, purpose: 'personal_training', granted: true, revision: 3, consent_version: '2026.1', recorded_at: time, revoked_at: null };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const safeError = (status: number) => (error: unknown) => {
  assert.ok(error instanceof AccountError);
  assert.equal(error.status, status);
  assert.equal(error.code, status === 401 ? 'unauthorized' : 'account_unavailable');
  assert.equal(error.message, status === 401 ? 'Authentication required' : 'Account unavailable');
  assert.equal(error.cause, undefined);
  return true;
};
function fixture(overrides: { user?: unknown; profiles?: unknown; consents?: unknown } = {}) {
  const requests: { url: URL; options: RequestInit }[] = [];
  const fetchImpl: typeof fetch = async (input, options) => {
    const requested = new URL(String(input));
    requests.push({ url: requested, options: options! });
    switch (requested.pathname) {
      case '/auth/v1/user': return json(overrides.user ?? { id: alice });
      case '/rest/v1/profiles': return json(overrides.profiles ?? [profile]);
      case '/rest/v1/privacy_consents': return json(overrides.consents ?? [consent]);
      default: throw new Error('Unexpected request');
    }
  };
  return { requests, read: createAccountReader({ url, publishableKey, fetchImpl }) };
}

test('account reader verifies Auth every time, scopes RLS reads and returns only trusted allowlisted fields', async () => {
  const config = fixture({
    user: { id: alice, email: 'private@example.invalid', user_metadata: { id: bob, plan: 'admin' } },
    profiles: [{ ...profile, entitlement: 'admin', private_notes: 'not returned' }],
    consents: [{ ...consent, source: 'system', extra: 'not returned' }],
  });
  const snapshot = await config.read(token);
  assert.deepEqual(snapshot, {
    schemaVersion: 1, userId: alice,
    profile: { displayName: 'Player', region: 'EUW', timezone: 'Europe/Copenhagen', onboardingCompletedAt: null, createdAt: time, updatedAt: time },
    consents: [{ purpose: 'personal_training', granted: true, revision: 3, version: '2026.1', recordedAt: time, revokedAt: null }],
  });
  await config.read(token);
  assert.equal(config.requests.length, 6);
  for (const request of config.requests) {
    assert.equal(request.url.origin, url);
    assert.equal(request.options.method, 'GET');
    assert.equal(request.options.redirect, 'error');
    assert.equal(request.options.cache, 'no-store');
    assert.equal(request.options.credentials, 'omit');
    assert.equal(new Headers(request.options.headers).get('authorization'), `Bearer ${token}`);
    assert.equal(new Headers(request.options.headers).get('apikey'), publishableKey);
  }
  const profiles = config.requests[1].url;
  assert.equal(profiles.searchParams.get('id'), `eq.${alice}`);
  assert.equal(profiles.searchParams.get('limit'), '1');
  assert.equal(profiles.searchParams.get('select'), 'id,display_name,region,timezone,onboarding_completed_at,created_at,updated_at');
  assert.equal(config.requests[2].url.searchParams.get('user_id'), `eq.${alice}`);
  assert.equal(config.requests[2].url.searchParams.get('limit'), '8');
});

test('unconfigured origins, destination overrides and elevated keys are rejected before network access', () => {
  for (const invalidUrl of [url + ':443', url + '/rest/v1', url + '?x=1', url + '#x', url.replace('https:', 'http:'), url.replace('https://', 'https://user:pass@'), url + '.evil.invalid', 'https://127.0.0.1']) {
    assert.throws(() => createAccountReader({ url: invalidUrl, publishableKey }), safeError(503));
  }
  for (const key of ['sb_secret_abcdefghijklmnopqrst', token, '', publishableKey + '\n']) {
    assert.throws(() => createAccountReader({ url, publishableKey: key }), safeError(503));
  }
});

test('invalid token syntax and expired/invalid Auth responses fail closed without data requests', async () => {
  const config = fixture();
  for (const invalid of ['', 'Bearer ' + token, token + '\r\n', 'a'.repeat(8193), 'a.b']) {
    await assert.rejects(config.read(invalid), safeError(401));
  }
  assert.equal(config.requests.length, 0);
  for (const status of [401, 403, 500, 429, 302]) {
    let calls = 0;
    const read = createAccountReader({ url, publishableKey, fetchImpl: async () => { calls++; return json({ error: 'secret internal failure' }, status); } });
    await assert.rejects(read(token), safeError([401, 403].includes(status) ? 401 : 503));
    assert.equal(calls, 1);
  }
});

test('cross-subject, missing, duplicate and malformed rows never produce partial account snapshots', async () => {
  for (const overrides of [
    { user: { id: 'not-a-uuid', user_metadata: { id: alice } } },
    { profiles: [{ ...profile, id: bob }] }, { profiles: [] }, { profiles: [profile, profile] },
    { profiles: [{ ...profile, display_name: 'x'.repeat(65) }] },
    { profiles: [{ ...profile, region: 'injected&limit=100' }] },
    { profiles: [{ ...profile, timezone: undefined }] },
    { profiles: [{ ...profile, created_at: 'yesterday' }] },
    { profiles: [{ ...profile, created_at: '2026-02-30T05:00:00Z' }] },
    { consents: [{ ...consent, user_id: bob }] }, { consents: [consent, consent] },
    { consents: [{ ...consent, purpose: 'all_training' }] },
    { consents: [{ ...consent, revision: Number.MAX_SAFE_INTEGER + 1 }] },
    { consents: [{ ...consent, revision: '3' }] },
    { consents: [{ ...consent, consent_version: 'bad policy!' }] },
    { consents: [{ ...consent, granted: 'true' }] },
    { consents: [{ ...consent, granted: false, revoked_at: null }] },
    { consents: Array.from({ length: 8 }, () => consent) },
  ]) await assert.rejects(fixture(overrides).read(token), safeError(503));
  assert.deepEqual((await fixture({ consents: [] }).read(token)).consents, []);
  assert.equal((await fixture({ consents: [{ ...consent, granted: false, revoked_at: time }] }).read(token)).consents[0].granted, false);
});

test('oversized headers, streaming bodies, malformed JSON, wrong media and invalid UTF-8 are rejected', async () => {
  const responses = [
    () => new Response('{}', { headers: { 'content-type': 'application/json', 'content-length': '65537' } }),
    () => new Response('x'.repeat(65537), { headers: { 'content-type': 'application/json' } }),
    () => new Response('{ invalid secret', { headers: { 'content-type': 'application/json' } }),
    () => new Response('{}', { headers: { 'content-type': 'text/html' } }),
    () => new Response(new Uint8Array([0xff]), { headers: { 'content-type': 'application/json' } }),
  ];
  for (const response of responses) {
    const read = createAccountReader({ url, publishableKey, fetchImpl: async () => response() });
    await assert.rejects(read(token), safeError(503));
  }
});

test('redirect failures and transport details remain private and are never retried', async () => {
  let calls = 0;
  const read = createAccountReader({ url, publishableKey, fetchImpl: async () => { calls++; throw new Error('secret token url and transport error'); } });
  await assert.rejects(read(token), safeError(503));
  assert.equal(calls, 1);
});

test('caller cancellation aborts both the pending request and a stalled response body', async () => {
  for (const bodyStall of [false, true]) {
    const controller = new AbortController();
    let requestSignal: AbortSignal | undefined;
    let started!: () => void;
    const ready = new Promise<void>(resolve => { started = resolve; });
    const read = createAccountReader({ url, publishableKey, fetchImpl: async (_input, options) => {
      requestSignal = options?.signal as AbortSignal;
      if (bodyStall) return new Response(new ReadableStream({ pull() { started(); } }, { highWaterMark: 0 }), { headers: { 'content-type': 'application/json' } });
      started();
      return new Promise<Response>(() => {});
    } });
    const pending = assert.rejects(read(token, controller.signal), safeError(503));
    await ready;
    controller.abort(new Error('private cancellation reason'));
    await pending;
    assert.equal(requestSignal?.aborted, true);
  }
  const controller = new AbortController(); controller.abort();
  const config = fixture();
  await assert.rejects(config.read(token, controller.signal), safeError(503));
  assert.equal(config.requests.length, 0);
});

test('one eight-second deadline bounds the whole operation even when transport ignores cancellation', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let requestSignal: AbortSignal | undefined;
  const read = createAccountReader({ url, publishableKey, fetchImpl: async (_input, options) => {
    requestSignal = options?.signal as AbortSignal;
    return new Promise<Response>(() => {});
  } });
  const pending = assert.rejects(read(token), safeError(503));
  t.mock.timers.tick(8000);
  await pending;
  assert.equal(requestSignal?.aborted, true);
});

test('Auth time is charged to the same deadline as subsequent profile and consent reads', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let releaseAuth!: (response: Response) => void;
  let dataRequests = 0;
  let startedData!: () => void;
  const dataReady = new Promise<void>(resolve => { startedData = resolve; });
  const read = createAccountReader({ url, publishableKey, fetchImpl: async input => {
    if (String(input).endsWith('/auth/v1/user')) return new Promise<Response>(resolve => { releaseAuth = resolve; });
    if (++dataRequests === 2) startedData();
    return new Promise<Response>(() => {});
  } });
  const pending = assert.rejects(read(token), safeError(503));
  t.mock.timers.tick(6000);
  releaseAuth(json({ id: alice }));
  await dataReady;
  t.mock.timers.tick(2000);
  await pending;
  assert.equal(dataRequests, 2);
});
