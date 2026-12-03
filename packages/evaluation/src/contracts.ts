/** Offline-learning contracts. Observed actions, recommendations and outcomes stay separate. */
export const EVALUATION_SCHEMA_VERSION = 1 as const;
export type Split = 'train' | 'validation' | 'holdout' | 'canary';
export type OutcomeWindow = 'short' | 'medium' | 'long';

export type TrajectoryEnvelope = {
  schemaVersion: 1;
  sampleId: string;
  sessionId: string;
  sequence: number;
  split: Split;
  patch: string;
  featureVersion: string;
  stateDigest: string;
  observedAction: string | null;
  behaviorPolicy: { kind: 'human' | 'jarvis_shadow' | 'unknown'; propensity: number | null };
  recommendation: { action: string; modelVersion: string; confidence: number } | null;
  outcome: { window: OutcomeWindow; value: number; observedAtSequence: number } | null;
  createdAtMs: number;
};

const ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/u;
const VERSION = /^[A-Za-z0-9._-]{1,64}$/u;
const DIGEST = /^[a-f0-9]{64}$/u;

function object(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`Invalid ${label}`);
  return value as Record<string, unknown>;
}
function id(value: unknown, label: string, pattern = ID): string {
  if (typeof value !== 'string' || !pattern.test(value)) throw new Error(`Invalid ${label}`);
  return value;
}
function integer(value: unknown, label: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) throw new Error(`Invalid ${label}`);
  return value as number;
}
function probability(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) throw new Error(`Invalid ${label}`);
  return value;
}
function score(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < -1 || value > 1) throw new Error('Invalid outcome value');
  return value;
}

/** Reject records that could train on post-decision information or collapse provenance. */
export function validateTrajectoryEnvelope(input: unknown): TrajectoryEnvelope {
  const value = object(input, 'trajectory');
  if (value.schemaVersion !== 1) throw new Error('Unsupported evaluation schema');
  const sampleId = id(value.sampleId, 'sampleId');
  const sessionId = id(value.sessionId, 'sessionId');
  const sequence = integer(value.sequence, 'sequence');
  if (!['train', 'validation', 'holdout', 'canary'].includes(value.split as string)) throw new Error('Invalid split');
  const patch = id(value.patch, 'patch', /^\d{1,3}\.\d{1,3}(?:\.\d{1,3})?$/u);
  const featureVersion = id(value.featureVersion, 'featureVersion', VERSION);
  const stateDigest = id(value.stateDigest, 'stateDigest', DIGEST);
  const observedAction = value.observedAction;
  if (observedAction !== null && (typeof observedAction !== 'string' || observedAction.length < 1 || observedAction.length > 96 || /[\x00-\x1f\x7f]/u.test(observedAction))) throw new Error('Invalid observed action');

  const behavior = object(value.behaviorPolicy, 'behavior policy');
  if (!['human', 'jarvis_shadow', 'unknown'].includes(behavior.kind as string)) throw new Error('Invalid behavior policy');
  const propensity = behavior.propensity;
  if (propensity !== null) probability(propensity, 'propensity');
  if (behavior.kind === 'human' && observedAction === null) throw new Error('Human behavior requires observed action');
  if (behavior.kind !== 'human' && propensity !== null) throw new Error('Only human behavior may have a propensity');

  let recommendation: TrajectoryEnvelope['recommendation'] = null;
  if (value.recommendation !== null) {
    const raw = object(value.recommendation, 'recommendation');
    const action = raw.action;
    if (typeof action !== 'string' || action.length < 1 || action.length > 96 || /[\x00-\x1f\x7f]/u.test(action)) throw new Error('Invalid recommendation action');
    recommendation = { action, modelVersion: id(raw.modelVersion, 'modelVersion', VERSION), confidence: probability(raw.confidence, 'recommendation confidence') };
  }

  let outcome: TrajectoryEnvelope['outcome'] = null;
  if (value.outcome !== null) {
    const raw = object(value.outcome, 'outcome');
    if (!['short', 'medium', 'long'].includes(raw.window as string)) throw new Error('Invalid outcome window');
    const observedAtSequence = integer(raw.observedAtSequence, 'outcome sequence');
    if (observedAtSequence <= sequence) throw new Error('Outcome cannot be decision-time input');
    outcome = { window: raw.window as OutcomeWindow, value: score(raw.value), observedAtSequence };
  }
  return { schemaVersion: 1, sampleId, sessionId, sequence, split: value.split as Split, patch, featureVersion, stateDigest,
    observedAction, behaviorPolicy: { kind: behavior.kind as 'human' | 'jarvis_shadow' | 'unknown', propensity }, recommendation, outcome,
    createdAtMs: integer(value.createdAtMs, 'created time') };
}

export type EvaluationGate = { minHoldoutSamples: number; maxCalibrationError: number; maxInterventionRate: number };
export type EvaluationReport = { holdoutSamples: number; calibrationError: number; interventionRate: number; passed: boolean; reasons: string[] };

/**
 * Necessary numeric checks only: `passed` is not model-promotion authorization.
 * The release controller must independently verify report provenance, holdout isolation,
 * patch/model identity and the remaining release gates before trusting these metrics.
 */
export function evaluateGate(reportInput: unknown, gateInput: unknown): EvaluationReport {
  const report = object(reportInput, 'evaluation report');
  const gate = object(gateInput, 'evaluation gate');
  const minHoldoutSamples = integer(gate.minHoldoutSamples, 'holdout gate');
  if (minHoldoutSamples < 1) throw new Error('Invalid holdout gate');
  const maxCalibrationError = probability(gate.maxCalibrationError, 'calibrationError gate');
  const maxInterventionRate = probability(gate.maxInterventionRate, 'interventionRate gate');
  const holdoutSamples = integer(report.holdoutSamples, 'holdout samples');
  const calibrationError = probability(report.calibrationError, 'calibration error');
  const interventionRate = probability(report.interventionRate, 'intervention rate');
  const reasons: string[] = [];
  if (holdoutSamples < minHoldoutSamples) reasons.push('insufficient_holdout');
  if (calibrationError > maxCalibrationError) reasons.push('calibration_drift');
  if (interventionRate > maxInterventionRate) reasons.push('intervention_rate');
  return { holdoutSamples, calibrationError, interventionRate, passed: reasons.length === 0, reasons };
}
