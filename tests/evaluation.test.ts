import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluateGate, validateTrajectoryEnvelope } from '../packages/evaluation/src/contracts.ts';

const base = {
  schemaVersion: 1, sampleId: 'sample_1', sessionId: 'session_1', sequence: 4, split: 'holdout', patch: '14.18', featureVersion: 'lcd-v1',
  stateDigest: 'a'.repeat(64), observedAction: 'recall', behaviorPolicy: { kind: 'human', propensity: 0.4 },
  recommendation: { action: 'hold_wave', modelVersion: 'shadow-0.1', confidence: 0.92 }, outcome: { window: 'short', value: 0.2, observedAtSequence: 7 }, createdAtMs: 10,
};

test('evaluation envelope preserves separate behavior, recommendation and later outcome', () => {
  const value = validateTrajectoryEnvelope(base);
  assert.equal(value.behaviorPolicy.propensity, 0.4);
  assert.equal(value.recommendation?.action, 'hold_wave');
  assert.equal(value.outcome?.observedAtSequence, 7);
});

test('evaluation envelope rejects leakage and invalid policy provenance', () => {
  assert.throws(() => validateTrajectoryEnvelope({ ...base, outcome: { window: 'short', value: 0, observedAtSequence: 4 } }), /decision-time/);
  assert.throws(() => validateTrajectoryEnvelope({ ...base, behaviorPolicy: { kind: 'jarvis_shadow', propensity: 0.2 } }), /Only human/);
  assert.throws(() => validateTrajectoryEnvelope({ ...base, stateDigest: 'not-a-digest' }), /stateDigest/);
});

test('evaluation gate requires holdout, calibration and intervention budgets', () => {
  const report = evaluateGate({ holdoutSamples: 10, calibrationError: 0.04, interventionRate: 0.1 }, { minHoldoutSamples: 20, maxCalibrationError: 0.05, maxInterventionRate: 0.2 });
  assert.deepEqual(report, { holdoutSamples: 10, calibrationError: 0.04, interventionRate: 0.1, passed: false, reasons: ['insufficient_holdout'] });
  assert.equal(evaluateGate({ holdoutSamples: 20, calibrationError: 0.05, interventionRate: 0.2 }, { minHoldoutSamples: 20, maxCalibrationError: 0.05, maxInterventionRate: 0.2 }).passed, true);
});

const validReport = { holdoutSamples: 20, calibrationError: 0.05, interventionRate: 0.2 };
const validGate = { minHoldoutSamples: 20, maxCalibrationError: 0.05, maxInterventionRate: 0.2 };

test('evaluation gate rejects malformed reports instead of passing unordered comparisons', () => {
  for (const malformed of [undefined, null, [], 'report', {}]) {
    assert.throws(() => evaluateGate(malformed, validGate), /Invalid/);
  }
  for (const field of ['holdoutSamples', 'calibrationError', 'interventionRate']) {
    for (const invalid of [undefined, null, NaN, Infinity, -Infinity, -1, '0', true, {}]) {
      assert.throws(() => evaluateGate({ ...validReport, [field]: invalid }, validGate), /Invalid/, `${field} must reject ${String(invalid)}`);
    }
  }
  for (const invalid of [0.5, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => evaluateGate({ ...validReport, holdoutSamples: invalid }, validGate), /holdout samples/);
  }
  for (const field of ['calibrationError', 'interventionRate']) {
    assert.throws(() => evaluateGate({ ...validReport, [field]: 1.01 }, validGate), /Invalid/);
  }
});

test('evaluation gate validates configuration and permits legitimate metric boundaries', () => {
  for (const malformed of [undefined, null, [], 'gate', {}]) {
    assert.throws(() => evaluateGate(validReport, malformed), /Invalid/);
  }
  for (const field of ['minHoldoutSamples', 'maxCalibrationError', 'maxInterventionRate']) {
    for (const invalid of [undefined, null, NaN, Infinity, -Infinity, -1, '1', true]) {
      assert.throws(() => evaluateGate(validReport, { ...validGate, [field]: invalid }), /Invalid/);
    }
  }
  for (const invalid of [0, 0.5, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => evaluateGate(validReport, { ...validGate, minHoldoutSamples: invalid }), /holdout gate/);
  }
  for (const field of ['maxCalibrationError', 'maxInterventionRate']) {
    assert.throws(() => evaluateGate(validReport, { ...validGate, [field]: 1.01 }), /Invalid/);
  }
  for (const edge of [0, 1]) {
    const result = evaluateGate({ holdoutSamples: 1, calibrationError: edge, interventionRate: edge },
      { minHoldoutSamples: 1, maxCalibrationError: edge, maxInterventionRate: edge });
    assert.equal(result.passed, true);
  }
  assert.deepEqual(evaluateGate({ holdoutSamples: 0, calibrationError: 1, interventionRate: 1 }, validGate).reasons,
    ['insufficient_holdout', 'calibration_drift', 'intervention_rate']);
});

test('evaluation gate computes its own result and excludes untrusted report metadata', () => {
  const result = evaluateGate({ ...validReport, holdoutSamples: 0, passed: true, reasons: [], promotionAuthorized: true }, validGate);
  assert.deepEqual(result, { holdoutSamples: 0, calibrationError: 0.05, interventionRate: 0.2, passed: false, reasons: ['insufficient_holdout'] });
});
