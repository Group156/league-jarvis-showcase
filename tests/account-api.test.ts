import test from 'node:test';
import assert from 'node:assert/strict';
import { createApiServer } from '../apps/api/src/server.ts';

const snapshot = {
  schemaVersion: 1 as const, userId: '794e4519-5f2b-40f6-9df6-fe6fa51d6864',
  profile: { displayName: null, region: null, timezone: null, onboardingCompletedAt: null,
    createdAt: '2026-09-22T00:00:00Z', updatedAt: '2026-09-22T00:00:00Z' }, consents: [],
};

async function listen(api: ReturnType<typeof createApiServer>) {
  await new Promise<void>(resolve => api.listen(0, '127.0.0.1', resolve));
  const address = api.address();
  assert.ok(address && typeof address !== 'string');
  return `http://127.0.0.1:${address.port}`;
}
const close = (api: ReturnType<typeof createApiServer>) => new Promise<void>(resolve => api.close(() => resolve()));

test('configured account route requires a bearer, denies foreign origin and returns only reader snapshot', async () => {
  const tokens: string[] = [];
  const api = createApiServer({ accountReader: async token => { tokens.push(token); return snapshot; } });
  const base = await listen(api);
  try {
    assert.equal((await fetch(`${base}/v1/account`)).status, 401);
    assert.equal((await fetch(`${base}/v1/account`, { headers: { Authorization: 'Basic fake' } })).status, 401);
    assert.equal((await fetch(`${base}/v1/account`, { headers: { Origin: 'https://other.example', Authorization: 'Bearer valid' } })).status, 403);
    assert.equal((await fetch(`${base}/v1/account`, { method: 'POST', headers: { Authorization: 'Bearer valid' } })).status, 405);
    const response = await fetch(`${base}/v1/account`, { headers: { Authorization: 'Bearer valid' } });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await response.json(), snapshot);
    assert.deepEqual(tokens, ['valid']);
    // Account integration does not make disabled ingestion or the whole product ready.
    assert.equal((await fetch(`${base}/readyz`)).status, 503);
  } finally { await close(api); }
});

test('account failures never leak upstream details', async () => {
  const api = createApiServer({ accountReader: async () => { throw new Error('private token and upstream response'); } });
  const base = await listen(api);
  try {
    const response = await fetch(`${base}/v1/account`, { headers: { Authorization: 'Bearer valid' } });
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), { error: 'account_unavailable' });
  } finally { await close(api); }
});

test('account concurrency has a fixed capacity and releases it after completion', async () => {
  let entered = 0;
  let notifyEntered!: () => void;
  const allEntered = new Promise<void>(resolve => { notifyEntered = resolve; });
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  const api = createApiServer({ accountReader: async () => {
    entered += 1; if (entered === 8) notifyEntered(); await pending; return snapshot;
  } });
  const base = await listen(api);
  const requests = Array.from({ length: 8 }, () => fetch(`${base}/v1/account`, { headers: { Authorization: 'Bearer valid' } }));
  try {
    await allEntered;
    const rejected = await fetch(`${base}/v1/account`, { headers: { Authorization: 'Bearer valid' } });
    assert.equal(rejected.status, 503);
    assert.deepEqual(await rejected.json(), { error: 'account_busy' });
    assert.equal(entered, 8);
    release();
    for (const response of await Promise.all(requests)) { assert.equal(response.status, 200); await response.text(); }
    const recovered = await fetch(`${base}/v1/account`, { headers: { Authorization: 'Bearer valid' } });
    assert.equal(recovered.status, 200); await recovered.text();
  } finally { release(); await Promise.allSettled(requests); await close(api); }
});

test('disconnect cancels an account lookup', async () => {
  let began!: () => void;
  const started = new Promise<void>(resolve => { began = resolve; });
  let canceled!: () => void;
  const canceledLookup = new Promise<void>(resolve => { canceled = resolve; });
  const api = createApiServer({ accountReader: async (_token, signal) => {
    began();
    await new Promise<void>((_resolve, reject) => signal!.addEventListener('abort', () => { canceled(); reject(new Error('aborted')); }, { once: true }));
    return snapshot;
  } });
  const base = await listen(api);
  const abort = new AbortController();
  const response = fetch(`${base}/v1/account`, { headers: { Authorization: 'Bearer valid' }, signal: abort.signal }).catch(() => undefined);
  try {
    await started; abort.abort(); await canceledLookup; await response;
  } finally { abort.abort(); await close(api); }
});
