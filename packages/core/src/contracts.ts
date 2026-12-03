/** Portable decision-time contracts. Unknown is explicit; future observations never fill it. */
export const SCHEMA_VERSION = 1 as const;
export type Evidence = 'observed' | 'derived' | 'estimated' | 'unknown';
export type Fact<T> = { value: T | null; evidence: Evidence; source: string; observedAtMs: number; confidence: number };
export type Player = {
  id: string; champion: string; team: 'ORDER' | 'CHAOS'; level: number;
  isDead: boolean; respawnSeconds: number; kills: number; deaths: number; assists: number; cs: number;
};
export type GameEvent = { id: number; name: string; gameTimeSeconds: number; actorId: string | null; subject: string | null };
export type GameState = {
  schemaVersion: 1; featureVersion: 'lcd-v1'; sessionId: string; sequence: number;
  capturedAtMs: number; gameTimeSeconds: number; patch: string | null;
  perspective: 'player'; source: 'riot-live-client';
  activePlayerId: string; players: Player[]; events: GameEvent[];
  health: Fact<number>; maxHealth: Fact<number>; currentGold: Fact<number>;
  position: Fact<{x: number; y: number}>; enemyCooldowns: Fact<Record<string, number>>;
};
export type Transition = {
  id: string; sessionId: string; sequence: number; gameTimeSeconds: number;
  kind: 'observed_game_event' | 'level_changed' | 'life_state_changed' | 'observation_gap';
  playerId: string | null; detail: string;
};
export type ModelProvenance = {
  modelVersion: string; calibrationVersion: string; datasetVersion: string;
  featureVersion: string; patch: string; evaluationStatus: 'unvalidated' | 'passed';
};
export type ActionEstimate = {
  action: string; expectedValue: number; lowerValue: number; upperValue: number;
  /** Probability estimate for a declared and calibrated target, not a generic model confidence. */
  confidence: number; support: number;
};
export type Proposal = {
  id: string; sessionId: string; stateSequence: number; computedAtMs: number; expiresAtMs: number;
  baselineAction: string; alternatives: ActionEstimate[]; provenance: ModelProvenance;
  urgency: number; interruptionCost: number; phrase: string;
};
export type Decision = {
  proposalId: string | null; mode: 'shadow'; wouldSpeak: boolean; speak: false;
  reason: string; action: string | null; phrase: string | null; conservativeGain: number | null;
  evaluatedAtMs: number;
};
export function finite(value: unknown, label: string, min = 0, max = Number.MAX_SAFE_INTEGER): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) throw new Error(`Invalid ${label}`);
  return value;
}
export function integer(value: unknown, label: string, min = 0, max = Number.MAX_SAFE_INTEGER): number {
  const number = finite(value, label, min, max);
  if (!Number.isSafeInteger(number)) throw new Error(`Invalid ${label}`);
  return number;
}
export function record(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value) || ![Object.prototype, null].includes(Object.getPrototypeOf(value)) || Object.getOwnPropertySymbols(value).length || Object.values(Object.getOwnPropertyDescriptors(value)).some(descriptor => !('value' in descriptor))) throw new Error(`Invalid ${label}`);
  return value as Record<string, unknown>;
}
export function boundedText(value: unknown, label: string, max = 100): string {
  if (typeof value !== 'string' || !value.length || value.length > max || /[\x00-\x1f\x7f]/u.test(value)) throw new Error(`Invalid ${label}`);
  return value;
}
