import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CONSENT_PURPOSES, toSpoolConsent } from '../packages/consent/src/consent.ts';
import { TelemetrySpool } from '../packages/telemetry/src/spool.ts';
const grant = (purpose: string, granted = true) => ({ purpose, granted, policyVersion: '2026.1', changedAtMs: 1 });

test('optional purposes are independent and no alias silently widens a grant', () => {
  assert.deepEqual(toSpoolConsent([]), { globalTraining: false, personalTraining: false, diagnostics: false });
  for (const purpose of CONSENT_PURPOSES) {
    assert.deepEqual(toSpoolConsent([grant(purpose)]), {
      globalTraining: purpose === 'global_training', personalTraining: purpose === 'personal_training', diagnostics: purpose === 'diagnostics',
    });
  }
  for (const purpose of ['global_learning', 'model_improvement', 'personalization', 'service']) assert.throws(() => toSpoolConsent([grant(purpose)]), /Invalid consent purpose/);
  assert.throws(() => toSpoolConsent([grant('global_training'), grant('global_training', false)]), /Duplicate/);
  assert.throws(() => toSpoolConsent([Object.create(grant('global_training'))]), /Invalid/);
  assert.throws(() => toSpoolConsent(new Array(1)), /Invalid/);
  const accessor = [];
  Object.defineProperty(accessor, '0', { get() { throw new Error('must not execute'); } });
  assert.throws(() => toSpoolConsent(accessor), /Invalid consent grant/);
});

test('canonical grants control the durable spool without stale enqueue restoring permission', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'lj-consent-'));
  try {
    const spool = new TelemetrySpool({ directory, maxBytes: 10000, maxEventBytes: 1000, maxEvents: 10 });
    await spool.initialize();
    const event = { schemaVersion: 1 as const, eventId: 'e1', sessionId: 's1', sequence: 0, capturedAtMs: 1, patch: null, purpose: 'global_training' as const, payload: { kind: 'quality' as const, observationCount: 1, staleCount: 0, missingCount: 0 } };
    await spool.setConsent(toSpoolConsent([grant('local_recording')]));
    await assert.rejects(() => spool.enqueue(event), /not consented/);
    await spool.setConsent(toSpoolConsent([grant('global_training')]));
    await spool.enqueue(event);
    assert.equal((await spool.pending(1)).length, 1);
    await spool.setConsent(toSpoolConsent([grant('global_training', false)]));
    await assert.rejects(() => spool.enqueue({ ...event, eventId: 'e2' }), /not consented/);
    assert.deepEqual(await spool.pending(1), []);
  } finally { await rm(directory, { recursive: true, force: true }); }
});
