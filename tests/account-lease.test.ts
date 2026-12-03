import test from 'node:test';
import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import { startAccountLease, AccountLeaseError } from '../packages/account/src/lease.ts';
import type { AccountSnapshot } from '../packages/account/src/supabase.ts';

const alice = '10000000-0000-4000-8000-000000000001';
const bob = '10000000-0000-4000-8000-000000000002';
const snapshot = (userId = alice): AccountSnapshot => ({
  schemaVersion: 1, userId,
  profile: { displayName: null, region: null, timezone: null, onboardingCompletedAt: null, createdAt: '2026-09-22T00:00:00Z', updatedAt: '2026-09-22T00:00:00Z' },
  consents: [],
});
const safeError = (code: string) => (error: unknown) => {
  assert.ok(error instanceof AccountLeaseError);
  assert.equal(error.code, code); assert.equal(error.message, code); assert.equal(error.cause, undefined);
  return true;
};
const flush = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
function fixture() {
  const session = new AbortController();
  let time = 0;
  return {
    session, setTime: (value: number) => { time = value; },
    options: { sessionSignal: session.signal, now: () => time, getAccessToken: async () => 'private-token', readAccount: async () => snapshot() },
  };
}

test('lease verifies before resolving and requires no optional training consents', async () => {
  const f = fixture(); const response = deferred<AccountSnapshot>(); let called = false;
  const starting = startAccountLease({ ...f.options, readAccount: async (token, signal) => {
    assert.equal(token, 'private-token'); assert.equal(signal?.aborted, false); called = true; return response.promise;
  } });
  let resolved = false; void starting.then(() => { resolved = true; });
  await flush(); assert.equal(called, true); assert.equal(resolved, false);
  response.resolve(snapshot()); const lease = await starting;
  lease.assertCurrent(); assert.deepEqual(Object.keys(lease).sort(), ['assertCurrent', 'close', 'signal']);
  lease.close(); assert.throws(lease.assertCurrent, safeError('closed'));
  assert.equal(getEventListeners(f.session.signal, 'abort').length, 0);
});

test('pre-cancelled sessions never obtain credentials; active cancellation cannot leak its reason', async () => {
  const f = fixture(); f.session.abort(new Error('private detail'));
  let called = false;
  await assert.rejects(startAccountLease({ ...f.options, getAccessToken: async () => { called = true; return 'token'; } }), safeError('signed_out'));
  assert.equal(called, false);
  const active = fixture(); const lease = await startAccountLease(active.options);
  active.session.abort(new Error('sensitive reason'));
  assert.throws(lease.assertCurrent, safeError('signed_out'));
  assert.equal(getEventListeners(active.session.signal, 'abort').length, 0);
});

test('eight-second budget bounds stalled token suppliers and account readers ignoring abort', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const stallToken of [true, false]) {
    const f = fixture(); const pendingToken = deferred<string>(); const pendingAccount = deferred<AccountSnapshot>();
    let usedSignal: AbortSignal | undefined;
    const pending = assert.rejects(startAccountLease({ ...f.options,
      getAccessToken: async signal => { usedSignal = signal; return stallToken ? pendingToken.promise : 'token'; },
      readAccount: async () => pendingAccount.promise,
    }), safeError('account_unavailable'));
    await flush(); f.setTime(8000); t.mock.timers.tick(8000); await pending;
    assert.equal(usedSignal?.aborted, true);
    pendingToken.resolve('late-token'); pendingAccount.resolve(snapshot()); await flush();
    assert.equal(getEventListeners(f.session.signal, 'abort').length, 0);
  }
});

test('credential acquisition and account verification share one deadline', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture(); const token = deferred<string>(); let reads = 0;
  const pending = assert.rejects(startAccountLease({ ...f.options,
    getAccessToken: () => token.promise,
    readAccount: async () => { reads++; return new Promise(() => {}); },
  }), safeError('account_unavailable'));
  f.setTime(6000); t.mock.timers.tick(6000); token.resolve('token'); await flush();
  assert.equal(reads, 1); f.setTime(8000); t.mock.timers.tick(2000); await pending;
});

test('refresh is timed from verification start and cannot overlap or restart after failure', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture(); const initial = deferred<AccountSnapshot>(); let reads = 0; const refresh = deferred<AccountSnapshot>();
  const starting = startAccountLease({ ...f.options, readAccount: async () => ++reads === 1 ? initial.promise : refresh.promise });
  await flush(); f.setTime(7000); t.mock.timers.tick(7000); initial.resolve(snapshot()); const lease = await starting;
  f.setTime(29999); t.mock.timers.tick(22999); await flush(); assert.equal(reads, 1);
  f.setTime(30000); t.mock.timers.tick(1); await flush(); assert.equal(reads, 2);
  f.setTime(37999); t.mock.timers.tick(7999); await flush(); assert.equal(reads, 2); lease.assertCurrent();
  f.setTime(38000); t.mock.timers.tick(1); await flush(); assert.throws(lease.assertCurrent, safeError('account_unavailable'));
  refresh.resolve(snapshot()); await flush(); f.setTime(100000); t.mock.timers.tick(62000); await flush(); assert.equal(reads, 2);
});

test('successful refresh renews identity lease but a subject change closes it permanently', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture(); let reads = 0;
  const lease = await startAccountLease({ ...f.options, readAccount: async () => snapshot(++reads < 3 ? alice : bob) });
  f.setTime(30000); t.mock.timers.tick(30000); await flush(); assert.equal(reads, 2); lease.assertCurrent();
  f.setTime(60000); t.mock.timers.tick(30000); await flush(); assert.equal(reads, 3);
  assert.throws(lease.assertCurrent, safeError('account_changed'));
  f.setTime(120000); t.mock.timers.tick(60000); await flush(); assert.equal(reads, 3);
});

test('assertCurrent enforces expiry and clock reversal despite delayed timers', async () => {
  for (const invalidTime of [60000, -1, NaN, Infinity]) {
    const f = fixture(); const lease = await startAccountLease(f.options);
    f.setTime(invalidTime); assert.throws(lease.assertCurrent, safeError('account_expired'));
    f.setTime(0); assert.throws(lease.assertCurrent, safeError('account_expired'));
  }
  const f = fixture(); f.setTime(100); const lease = await startAccountLease(f.options);
  f.setTime(99); assert.throws(lease.assertCurrent, safeError('account_expired'));
});

test('late verification is rejected using monotonic time even before deadline timer fires', async () => {
  const f = fixture(); const result = deferred<AccountSnapshot>();
  const pending = assert.rejects(startAccountLease({ ...f.options, readAccount: () => result.promise }), safeError('account_unavailable'));
  await flush(); f.setTime(8000); result.resolve(snapshot()); await pending;
});

test('cancellation during verification rejects immediately and late results never restart refresh', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture(); const result = deferred<AccountSnapshot>(); let calls = 0;
  const pending = assert.rejects(startAccountLease({ ...f.options, readAccount: () => { calls++; return result.promise; } }), safeError('signed_out'));
  await flush(); f.session.abort(); await pending;
  result.resolve(snapshot()); await flush(); f.setTime(100000); t.mock.timers.tick(100000); await flush(); assert.equal(calls, 1);
});

test('provider errors, missing tokens and invalid subjects are static failures without retries', async () => {
  const cases = [
    { getAccessToken: async () => { throw new Error('secret'); } },
    { getAccessToken: async () => '' },
    { readAccount: async () => { throw new Error('secret'); } },
    { readAccount: async () => snapshot('not-a-subject') },
  ];
  for (const overrides of cases) {
    const f = fixture(); await assert.rejects(startAccountLease({ ...f.options, ...overrides }), safeError('account_unavailable'));
    assert.equal(getEventListeners(f.session.signal, 'abort').length, 0);
  }
});

test('closing during refresh removes listeners, aborts the reader, and prevents renewal', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture(); const refresh = deferred<AccountSnapshot>(); let reads = 0; let signal: AbortSignal | undefined;
  const lease = await startAccountLease({ ...f.options, readAccount: async (_token, readerSignal) => {
    signal = readerSignal; return ++reads === 1 ? snapshot() : refresh.promise;
  } });
  f.setTime(30000); t.mock.timers.tick(30000); await flush(); assert.equal(reads, 2);
  lease.close(); lease.close(); assert.equal(signal?.aborted, true);
  assert.equal(getEventListeners(f.session.signal, 'abort').length, 0);
  refresh.resolve(snapshot()); await flush(); f.setTime(90000); t.mock.timers.tick(60000); await flush();
  assert.equal(reads, 2); assert.throws(lease.assertCurrent, safeError('closed'));
});

test('slow initial verification does not extend the hard sixty-second lease', async () => {
  const f = fixture(); const response = deferred<AccountSnapshot>();
  const starting = startAccountLease({ ...f.options, readAccount: () => response.promise });
  await flush(); f.setTime(7000); response.resolve(snapshot()); const lease = await starting;
  f.setTime(59999); lease.assertCurrent();
  f.setTime(60000); assert.throws(lease.assertCurrent, safeError('account_expired'));
});
