import test from 'node:test';
import assert from 'node:assert/strict';
import { runAccountCoach, type AccountCoachOptions } from '../apps/coach/src/account-session.ts';
import { BridgeError } from '../apps/coach/src/bridge.ts';
import type { AccountSnapshot } from '../packages/account/src/supabase.ts';
import type { FrameSummary } from '../apps/coach/src/bridge.ts';

const snapshot: AccountSnapshot = {
  schemaVersion: 1, userId: '10000000-0000-4000-8000-000000000001',
  profile: { displayName: 'PRIVATE NAME', region: null, timezone: null, onboardingCompletedAt: null,
    createdAt: '2026-09-22T00:00:00Z', updatedAt: '2026-09-22T00:00:00Z' }, consents: [],
};
const report = { protocolVersion: 1, origin: 'replay' as const, frames: 1, transitions: 0,
  bytes: 100, maxProcessingMs: 1, maxStateAgeMs: 0, quietReasons: { no_validated_model_proposal: 1 },
  reason: 'replay_complete' as const, speak: false, cloudUpload: false, recording: false };
const frame: FrameSummary = { origin: 'replay', sequence: 0, gameTimeSeconds: 0, transitions: 0,
  stateAgeMs: 0, usableUntilMs: 100, processingMs: 1, decisionReason: 'no_validated_model_proposal',
  wouldSpeak: false, speak: false, cloudUpload: false };
function fixture() {
  const session = new AbortController(); const consent = new AbortController(); let reads = 0; let tokens = 0;
  const options: AccountCoachOptions = { executable: '/unused', origin: 'replay', replayFile: '/unused-fixture',
    sessionSignal: session.signal, localConsentSignal: consent.signal, localProcessingGranted: true,
    getAccessToken: async () => { tokens++; return 'private.token.value'; },
    readAccount: async () => { reads++; return structuredClone(snapshot); },
  };
  return { session, consent, options, counts: () => ({ reads, tokens }) };
}

test('verified account precedes native startup; optional cloud consent is not required or enabled', async () => {
  const f = fixture(); let emitted = 0;
  const result = await runAccountCoach({ ...f.options, onFrame: () => emitted++ }, { runNative: async options => {
    assert.deepEqual(f.counts(), { reads: 1, tokens: 1 });
    assert.equal(options.consentLocalProcessing, true);
    assert.equal(Object.hasOwn(options, 'readAccount'), false);
    assert.equal(Object.hasOwn(options, 'getAccessToken'), false);
    options.assertActive?.(); options.onFrame?.(frame); return report;
  } });
  assert.equal(result.accountVerified, true); assert.equal(emitted, 1);
  assert.equal(result.cloudUpload, false);
  const output = JSON.stringify(result);
  assert.equal(output.includes('PRIVATE'), false); assert.equal(output.includes(snapshot.userId), false);
  assert.equal(output.includes('private.token'), false);
});

test('missing consent, revoked grant or signed-out launch never reads credentials or starts native', async () => {
  for (const reason of ['local_processing_required', 'local_processing_revoked', 'signed_out']) {
    const f = fixture(); let starts = 0;
    if (reason === 'local_processing_required') f.options.localProcessingGranted = false;
    if (reason === 'local_processing_revoked') f.consent.abort();
    if (reason === 'signed_out') f.session.abort();
    await assert.rejects(runAccountCoach(f.options, { runNative: async () => { starts++; return report; } }), { code: reason });
    assert.equal(starts, 0); assert.deepEqual(f.counts(), { reads: 0, tokens: 0 });
  }
});

test('account failure and cancellation during verification cannot launch capture', async () => {
  const f = fixture(); let starts = 0;
  await assert.rejects(runAccountCoach({ ...f.options, readAccount: async () => { throw new Error('PRIVATE TOKEN'); } },
    { runNative: async () => { starts++; return report; } }), { code: 'account_unavailable' });
  assert.equal(starts, 0);
  let late!: (account: AccountSnapshot) => void;
  let entered!: () => void; const readStarted = new Promise<void>(resolve => { entered = resolve; });
  const pending = runAccountCoach({ ...f.options, readAccount: () => { entered(); return new Promise(resolve => { late = resolve; }); } },
    { runNative: async () => { starts++; return report; } });
  await readStarted; f.consent.abort();
  await assert.rejects(pending, { code: 'local_processing_revoked' });
  late(snapshot); await Promise.resolve(); assert.equal(starts, 0);
});

test('logout and local revocation abort native and reject frames buffered after revocation', async () => {
  for (const reason of ['signed_out', 'local_processing_revoked']) {
    const f = fixture(); let delivered = 0;
    await assert.rejects(runAccountCoach({ ...f.options, onFrame: () => delivered++ }, { runNative: async options => {
      options.onFrame?.(frame);
      (reason === 'signed_out' ? f.session : f.consent).abort();
      assert.equal(options.signal?.aborted, true);
      assert.throws(options.assertActive!, { code: reason });
      assert.throws(() => options.onFrame?.(frame), { code: reason });
      throw new BridgeError('stopped');
    } }), { code: reason });
    assert.equal(delivered, 1);
  }
});

test('unconfirmed native stop is never disguised as successful sign-out', async () => {
  const f = fixture();
  await assert.rejects(runAccountCoach(f.options, { runNative: async () => {
    f.session.abort(); throw new BridgeError('host_stop_unconfirmed');
  } }), { code: 'host_stop_unconfirmed' });
});

test('completed runner closes the lease and cannot leave account refresh running', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture(); let nativeSignal: AbortSignal | undefined;
  await runAccountCoach(f.options, { runNative: async options => { nativeSignal = options.signal; return report; } });
  assert.equal(nativeSignal?.aborted, true);
  t.mock.timers.tick(120000); await Promise.resolve();
  assert.deepEqual(f.counts(), { reads: 1, tokens: 1 });
});

test('desktop credential guard blocks expired credentials after verification and at every native boundary', async () => {
  const f = fixture(); let current = true; let starts = 0;
  const guard = () => { if (!current) throw new Error('credential_expired'); };
  await assert.rejects(runAccountCoach({ ...f.options, assertSessionCurrent: guard,
    readAccount: async () => { current = false; return snapshot; } },
  { runNative: async () => { starts++; return report; } }), { message: 'credential_expired' });
  assert.equal(starts, 0);
  current = true;
  await assert.rejects(runAccountCoach({ ...f.options, assertSessionCurrent: guard }, { runNative: async options => {
    starts++; options.assertActive?.(); current = false;
    assert.throws(options.assertActive!, { message: 'credential_expired' });
    assert.throws(() => options.onFrame?.(frame), { message: 'credential_expired' });
    return report;
  } }), { message: 'credential_expired' });
  assert.equal(starts, 1);
});
