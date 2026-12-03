import type { Decision, GameState, Proposal } from './contracts.ts';

export type Policy = { minConfidence: number; minSupport: number; minGain: number; maxStateAgeMs: number; cooldownMs: number; maxPerMinute: number };
export const DEFAULT_POLICY: Readonly<Policy> = Object.freeze({ minConfidence: 0.9, minSupport: 100, minGain: 0.03, maxStateAgeMs: 1500, cooldownMs: 15000, maxPerMinute: 3 });

/** Research policy, not a learned League model. All output is shadow-only until product/platform validation. */
export class InterventionEngine {
  #spokenAt: number[] = [];
  #lastNow = -1;
  #session: string | null = null;
  #policy: Policy;
  constructor(policy: Policy = DEFAULT_POLICY) {
    if (!Object.values(policy).every(Number.isFinite) || policy.minConfidence < 0 || policy.minConfidence > 1 || policy.minSupport < 1 || policy.minGain < 0 || policy.maxStateAgeMs <= 0 || policy.cooldownMs < 0 || !Number.isInteger(policy.maxPerMinute) || policy.maxPerMinute < 1) throw new Error('Invalid intervention policy');
    this.#policy = {...policy};
  }
  evaluate(state: GameState, proposals: unknown[], nowMs: number): Decision {
    const quiet = (reason: string, proposalId: string | null = null): Decision => ({ proposalId, mode: 'shadow', wouldSpeak: false, speak: false, reason, action: null, phrase: null, conservativeGain: null, evaluatedAtMs: nowMs });
    if (!Number.isSafeInteger(nowMs) || nowMs < 0 || nowMs < this.#lastNow) throw new Error('Invalid evaluation clock');
    if (this.#session !== null && this.#session !== state.sessionId) throw new Error('Session boundary requires a new intervention engine');
    this.#session = state.sessionId; this.#lastNow = nowMs;
    if (nowMs < state.capturedAtMs || nowMs - state.capturedAtMs > this.#policy.maxStateAgeMs) return quiet('stale_state');
    if (state.patch === null) return quiet('unknown_patch');
    if (!Array.isArray(proposals) || !proposals.length) return quiet('no_validated_model_proposal');
    if (proposals.length > 64) return quiet('proposal_budget_exceeded');
    this.#spokenAt = this.#spokenAt.filter(at => nowMs - at < 60000);
    if (this.#spokenAt.length >= this.#policy.maxPerMinute || (this.#spokenAt.length && nowMs - this.#spokenAt.at(-1)! < this.#policy.cooldownMs)) return quiet('interruption_budget');
    const candidates: { proposal: Proposal; action: string; gain: number; priority: number }[] = [];
    const ids = new Set<string>();
    let lastReason = 'insufficient_evidence';
    const isObject = (value: unknown): value is Record<string, any> => !!value && typeof value === 'object' && !Array.isArray(value);
    const validEstimate = (value: unknown): value is Proposal['alternatives'][number] => isObject(value) && typeof value.action === 'string' && value.action.length > 0 && value.action.length <= 64 && [value.expectedValue, value.lowerValue, value.upperValue, value.confidence, value.support].every(Number.isFinite) && value.lowerValue >= -1 && value.upperValue <= 1 && value.lowerValue <= value.expectedValue && value.expectedValue <= value.upperValue && value.confidence >= 0 && value.confidence <= 1 && value.support >= 0 && Number.isSafeInteger(value.support);
    for (const candidate of proposals) {
      if (!isObject(candidate)) { lastReason = 'invalid_proposal'; continue; }
      const p = candidate as unknown as Proposal;
      if (typeof p.id !== 'string' || !p.id || p.id.length > 128 || typeof p.sessionId !== 'string' || typeof p.stateSequence !== 'number' || typeof p.baselineAction !== 'string' || !Array.isArray(p.alternatives)) { lastReason = 'invalid_proposal'; continue; }
      if (ids.has(p.id)) return quiet('duplicate_proposal');
      ids.add(p.id);
      if (p.sessionId !== state.sessionId || p.stateSequence !== state.sequence) { lastReason = 'state_mismatch'; continue; }
      if (![p.computedAtMs, p.expiresAtMs].every(Number.isSafeInteger) || p.computedAtMs < state.capturedAtMs || p.computedAtMs > nowMs || p.expiresAtMs <= nowMs || p.expiresAtMs > state.capturedAtMs + this.#policy.maxStateAgeMs) { lastReason = 'expired_or_invalid_proposal'; continue; }
      const m = p.provenance;
      if (!isObject(m) || m.evaluationStatus !== 'passed' || m.patch !== state.patch || m.featureVersion !== state.featureVersion || typeof m.modelVersion !== 'string' || typeof m.datasetVersion !== 'string' || typeof m.calibrationVersion !== 'string' || !m.modelVersion || !m.datasetVersion || !m.calibrationVersion) { lastReason = 'unvalidated_model'; continue; }
      if (!Number.isFinite(p.urgency) || p.urgency < 0 || p.urgency > 1 || !Number.isFinite(p.interruptionCost) || p.interruptionCost < 0 || p.interruptionCost > 1) { lastReason = 'invalid_cost'; continue; }
      if (typeof p.phrase !== 'string' || !p.phrase.trim() || p.phrase.length > 100 || p.phrase.trim().split(/\s+/u).length > 12 || /[\x00-\x1f\x7f]/u.test(p.phrase)) { lastReason = 'invalid_phrase'; continue; }
      const alternatives = p.alternatives;
      if (alternatives.length < 2 || alternatives.length > 32 || alternatives.some(a => !validEstimate(a)) || new Set(alternatives.map(a => (a as Record<string, any>).action)).size !== alternatives.length) { lastReason = 'invalid_estimates'; continue; }
      const baseline = alternatives.find(a => a.action === p.baselineAction);
      if (!baseline || baseline.confidence < this.#policy.minConfidence || baseline.support < this.#policy.minSupport) { lastReason = 'unsupported_baseline'; continue; }
      for (const a of alternatives) {
        if (a.action === baseline.action || a.confidence < this.#policy.minConfidence || a.support < this.#policy.minSupport) continue;
        // Both actions must share utility/horizon. Conservative interval separation, not observed success.
        const gain = a.lowerValue - baseline.upperValue - p.interruptionCost;
        if (gain >= this.#policy.minGain) candidates.push({proposal: p, action: a.action, gain, priority: gain * p.urgency});
      }
    }
    candidates.sort((a,b) => b.priority - a.priority || b.gain - a.gain || a.proposal.id.localeCompare(b.proposal.id) || a.action.localeCompare(b.action));
    const best = candidates[0];
    if (!best || best.priority <= 0) return quiet(lastReason);
    this.#spokenAt.push(nowMs);
    return { proposalId: best.proposal.id, mode: 'shadow', wouldSpeak: true, speak: false, reason: 'conservative_value_gain', action: best.action, phrase: best.proposal.phrase, conservativeGain: best.gain, evaluatedAtMs: nowMs };
  }
}
