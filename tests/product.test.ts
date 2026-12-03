import test from 'node:test';
import assert from 'node:assert/strict';
import { hasConsent, validateProductAccount } from '../packages/product/src/contracts.ts';

const account = () => validateProductAccount({
  schemaVersion: 1, userId: 'user_123', plan: 'pro',
  subscription: { status: 'active', provider: 'stripe', providerCustomerRef: 'cus_123', currentPeriodEndMs: 2_000 },
  onboarding: { version: 1, completedSteps: ['welcome', 'permissions', 'welcome'], completedAtMs: 1_500 },
  consent: [
    { purpose: 'local_recording', granted: true, policyVersion: '2026.1', changedAtMs: 100 },
    { purpose: 'global_training', granted: false, policyVersion: '2026.1', changedAtMs: 100 },
  ], createdAtMs: 1, updatedAtMs: 2_000,
});

test('product account validation canonicalizes onboarding and isolates consent purposes', () => {
  const value = account();
  assert.deepEqual(value.onboarding.completedSteps, ['permissions', 'welcome']);
  assert.equal(hasConsent(value, 'local_recording'), true);
  assert.equal(hasConsent(value, 'global_training'), false);
});

test('product account validation rejects unsafe identifiers, duplicate consent and backwards time', () => {
  assert.throws(() => validateProductAccount({ ...account(), userId: 'name@example.com' }), /userId/);
  assert.throws(() => validateProductAccount({ ...account(), createdAtMs: 3_000 }), /Account time/);
  assert.throws(() => validateProductAccount({ ...account(), consent: [
    { purpose: 'local_recording', granted: true, policyVersion: '2026.1', changedAtMs: 100 },
    { purpose: 'local_recording', granted: false, policyVersion: '2026.1', changedAtMs: 200 },
  ] }), /Duplicate consent/);
});
