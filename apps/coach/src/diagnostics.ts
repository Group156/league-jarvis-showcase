import type { FrameSummary } from './bridge.ts';

const MAX_FRAMES = 3600;
function distribution(values: number[]) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return { samples: sorted.length, min: sorted[0], p50: sorted[Math.ceil(sorted.length * 0.5) - 1],
    p95: sorted[Math.ceil(sorted.length * 0.95) - 1], max: sorted.at(-1)! };
}

/** Bounded, aggregate-only diagnostics; never accepts or retains gameplay state. */
export class SessionDiagnostics {
  private origin: 'live' | 'replay';
  private startedMs: number;
  private lastReceivedMs: number | null = null;
  private processing: number[] = [];
  private ages: number[] = [];
  private intervals: number[] = [];
  private reasons: Record<string, number> = Object.create(null);
  private frames = 0;
  private futureFrames = 0;
  private staleFrames = 0;
  private delayedIntervals = 0;
  constructor(origin: 'live' | 'replay', startedMs: number) {
    if (!['live', 'replay'].includes(origin) || !Number.isFinite(startedMs) || startedMs < 0) throw new Error('invalid_diagnostics');
    this.origin = origin; this.startedMs = startedMs;
  }
  observe(frame: FrameSummary, receivedMs: number) {
    if (this.frames >= MAX_FRAMES || frame.origin !== this.origin || frame.sequence !== this.frames
      || !Number.isFinite(receivedMs) || receivedMs < (this.lastReceivedMs ?? this.startedMs)
      || !Number.isFinite(frame.processingMs) || frame.processingMs < 0
      || !Number.isFinite(frame.stateAgeMs) || frame.speak !== false || frame.wouldSpeak !== false
      || frame.cloudUpload !== false || !/^[a-z_]{1,80}$/u.test(frame.decisionReason)
      || (!Object.hasOwn(this.reasons, frame.decisionReason) && Object.keys(this.reasons).length >= 32)) {
      throw new Error('invalid_diagnostics');
    }
    this.processing.push(frame.processingMs);
    if (this.origin === 'live') {
      this.ages.push(frame.stateAgeMs);
      if (frame.stateAgeMs < 0) this.futureFrames += 1;
      if (frame.decisionReason === 'stale_state') this.staleFrames += 1;
      if (this.lastReceivedMs !== null) {
        const interval = receivedMs - this.lastReceivedMs;
        this.intervals.push(interval);
        if (interval > 1500) this.delayedIntervals += 1;
      }
    }
    this.lastReceivedMs = receivedMs; this.frames += 1;
    this.reasons[frame.decisionReason] = (this.reasons[frame.decisionReason] ?? 0) + 1;
  }
  finish(status: 'completed' | 'failed' | 'stopped', endedMs: number, requestedSamples: number | null) {
    if (!['completed', 'failed', 'stopped'].includes(status) || !Number.isFinite(endedMs)
      || endedMs < (this.lastReceivedMs ?? this.startedMs)
      || (this.origin === 'live' && (!Number.isSafeInteger(requestedSamples) || requestedSamples! < 1 || requestedSamples! > MAX_FRAMES))
      || (this.origin === 'replay' && requestedSamples !== null)
      || (this.origin === 'live' && (this.frames > requestedSamples! || (status === 'completed' && this.frames !== requestedSamples)))
      || (status === 'completed' && this.frames === 0)) throw new Error('invalid_diagnostics');
    return { schemaVersion: 1, kind: 'session_diagnostics', origin: this.origin, status,
      elapsedMs: endedMs - this.startedMs, receivedFrames: this.frames, requestedSamples,
      completeSampleBudget: this.origin === 'live' ? status === 'completed' && this.frames === requestedSamples : null,
      coreEvaluationMs: distribution(this.processing),
      stateAgeAtEvaluationMs: distribution(this.ages),
      frameArrivalIntervalMs: distribution(this.intervals),
      delayedArrivalIntervalsOver1500Ms: this.origin === 'live' ? this.delayedIntervals : null,
      futureTimestampFrames: this.origin === 'live' ? this.futureFrames : null,
      staleOrFutureSuppressedFrames: this.origin === 'live' ? this.staleFrames : null,
      quietReasons: { ...this.reasons },
      gameFpsImpact: null, coachingQuality: 'not_evaluated', speak: false, cloudUpload: false, gameplayRecording: false };
  }
}
