import { record, integer } from './contracts.ts';
import { IdentityContext, normalizeLiveClient } from './live-client.ts';
import { EventDetector } from './events.ts';
import { InterventionEngine } from './intervention.ts';

/** Replay accepts captured observations, never future labels as decision-time input. */
export function replay(input: unknown) {
  const file = record(input, 'replay');
  if (file.schemaVersion !== 1 || file.kind !== 'live-client-observations') throw new Error('Unsupported replay schema');
  if (typeof file.sessionId !== 'string' || !/^[A-Za-z0-9_-]{1,80}$/u.test(file.sessionId)) throw new Error('Invalid replay session');
  if (file.patch !== null && (typeof file.patch !== 'string' || file.patch.length > 32 || !/^\d+\.\d+(?:\.\d+){0,2}$/u.test(file.patch))) throw new Error('Invalid replay patch');
  if (!Array.isArray(file.frames) || !file.frames.length || file.frames.length > 10000) throw new Error('Invalid replay frame count');
  const detector = new EventDetector();
  const engine = new InterventionEngine();
  const identity = new IdentityContext();
  const timeline = file.frames.map((raw, sequence) => {
    const frame = record(raw, 'frame');
    const capturedAtMs = integer(frame.capturedAtMs, 'capture timestamp');
    const state = normalizeLiveClient(frame.data, { sessionId: file.sessionId as string, sequence, capturedAtMs, patch: file.patch as string | null }, identity);
    const events = detector.ingest(state);
    // Imported replay files cannot supply trusted model manifests or executable policies.
    const decision = engine.evaluate(state, [], capturedAtMs);
    return { state, events, decision };
  });
  return { schemaVersion: 1, mode: 'shadow', modelVersion: null, synthetic: file.synthetic === true, frames: timeline.length,
    events: timeline.reduce((n,f) => n + f.events.length,0), interventions: 0, timeline };
}
