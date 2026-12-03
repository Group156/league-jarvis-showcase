import { spawn } from 'node:child_process';
import { lstat } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { performance } from 'node:perf_hooks';
import { record } from '../../../packages/core/src/contracts.ts';
import { validateGameState } from '../../../packages/core/src/state-validation.ts';
import { EventDetector } from '../../../packages/core/src/events.ts';
import { DEFAULT_POLICY, InterventionEngine } from '../../../packages/core/src/intervention.ts';

export const MAX_LINE_BYTES = 2 * 1024 * 1024;
const MAX_STREAM_BYTES = 256 * 1024 * 1024;
const MAX_SAMPLES = 3600;
type Origin = 'live' | 'replay';
type StopReason = 'replay_complete' | 'sample_budget' | 'user_stop';
export type FrameSummary = {
  origin: Origin; sequence: number; gameTimeSeconds: number; transitions: number;
  stateAgeMs: number; usableUntilMs: number; processingMs: number;
  decisionReason: string; wouldSpeak: false; speak: false; cloudUpload: false;
};
export class BridgeError extends Error {
  readonly code: string;
  constructor(code: string) { super(code); this.name = 'BridgeError'; this.code = code; }
}
const fail = (code: string): never => { throw new BridgeError(code); };
function exact(value: Record<string, unknown>, keys: string[]) {
  if (Object.keys(value).length !== keys.length || keys.some(key => !Object.hasOwn(value, key))) fail('invalid_protocol');
}
function waitBounded<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const stop = () => reject(new BridgeError('stopped'));
    if (signal.aborted) { void operation.catch(() => {}); stop(); return; }
    signal.addEventListener('abort', stop, { once: true });
    operation.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop));
  });
}

/** Parse only bounded, versioned native frames. No imported model proposals. */
export async function consumeNativeStream(source: AsyncIterable<Uint8Array>, options: {
  origin: Origin; samples: number; signal: AbortSignal;
  now?: () => number; onFrame?: (summary: FrameSummary) => void; assertActive?: () => void;
}) {
  if (!['live', 'replay'].includes(options.origin) || !Number.isSafeInteger(options.samples)
    || options.samples < 1 || options.samples > MAX_SAMPLES) fail('invalid_configuration');
  const detector = new EventDetector();
  const engine = new InterventionEngine();
  const clock = options.now ?? Date.now;
  let frames = 0; let bytes = 0; let transitions = 0; let maxProcessingMs = 0;
  let maxStateAgeMs = 0; let end: StopReason | null = null;
  const quietReasons: Record<string, number> = {};
  const iterator = source[Symbol.asyncIterator]();
  let buffer = Buffer.allocUnsafe(65536); let lineBytes = 0;
  function line(chunk: Uint8Array) {
    if (options.signal.aborted) fail('stopped');
    options.assertActive?.();
    if (end !== null || !chunk.length) fail('invalid_protocol');
    let message: Record<string, unknown>;
    try { message = record(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(chunk)), 'message'); }
    catch { fail('invalid_protocol'); }
    if (message.protocolVersion !== 1 || message.origin !== options.origin) fail('invalid_protocol');
    if (message.kind === 'end') {
      exact(message, ['protocolVersion', 'kind', 'origin', 'observations', 'reason', 'speak', 'cloudUpload']);
      if (message.observations !== frames || message.speak !== false || message.cloudUpload !== false) fail('invalid_protocol');
      if (options.origin === 'replay') {
        if (message.reason !== 'replay_complete' || frames === 0) fail('invalid_protocol');
      } else if (message.reason === 'sample_budget') {
        if (frames !== options.samples) fail('invalid_protocol');
      } else if (message.reason !== 'user_stop') fail('invalid_protocol');
      end = message.reason as StopReason; return;
    }
    exact(message, ['protocolVersion', 'kind', 'origin', 'state']);
    if (message.kind !== 'state' || frames >= options.samples) fail('invalid_protocol');
    const started = performance.now();
    const state = validateGameState(message.state);
    if (state.sequence !== frames) fail('invalid_sequence');
    const now = options.origin === 'replay' ? state.capturedAtMs : clock();
    const events = detector.ingest(state);
    const decision = engine.evaluate(state, [], now);
    // No proposal source or delivery adapter exists in this connection.
    if (decision.speak || decision.wouldSpeak || decision.phrase !== null) fail('delivery_boundary');
    const processingMs = performance.now() - started;
    frames += 1; transitions += events.length;
    maxProcessingMs = Math.max(maxProcessingMs, processingMs);
    maxStateAgeMs = Math.max(maxStateAgeMs, now - state.capturedAtMs);
    quietReasons[decision.reason] = (quietReasons[decision.reason] ?? 0) + 1;
    if (options.signal.aborted) fail('stopped');
    options.onFrame?.({ origin: options.origin, sequence: state.sequence,
      gameTimeSeconds: state.gameTimeSeconds, transitions: events.length,
      stateAgeMs: now - state.capturedAtMs, usableUntilMs: Math.min(Number.MAX_SAFE_INTEGER, state.capturedAtMs + DEFAULT_POLICY.maxStateAgeMs),
      processingMs, decisionReason: decision.reason, wouldSpeak: false, speak: false, cloudUpload: false });
  }
  try {
    while (true) {
      const next = await waitBounded(iterator.next(), options.signal);
      if (next.done) break;
      if (!(next.value instanceof Uint8Array)) fail('invalid_protocol');
      const chunk = next.value; bytes += chunk.length;
      if (bytes > MAX_STREAM_BYTES) fail('stream_budget_exceeded');
      let start = 0;
      for (let index = 0; index <= chunk.length; index += 1) {
        if (index < chunk.length && chunk[index] !== 10) continue;
        const piece = chunk.subarray(start, index);
        const required = lineBytes + piece.length;
        if (required + 1 > MAX_LINE_BYTES) fail('frame_budget_exceeded');
        if (required > buffer.length) {
          const expanded = Buffer.allocUnsafe(Math.min(MAX_LINE_BYTES - 1, Math.max(required, buffer.length * 2)));
          buffer.copy(expanded, 0, 0, lineBytes); buffer = expanded;
        }
        buffer.set(piece, lineBytes); lineBytes = required;
        if (index < chunk.length) {
          line(buffer.subarray(0, lineBytes)); lineBytes = 0;
        }
        start = index + 1;
      }
    }
    if (options.signal.aborted) fail('stopped');
    if (lineBytes || end === null) fail('truncated_stream');
    return { protocolVersion: 1, origin: options.origin, frames, transitions, bytes,
      maxProcessingMs, maxStateAgeMs, quietReasons, reason: end,
      speak: false, cloudUpload: false, recording: false };
  } catch (error) {
    if (error instanceof BridgeError) throw error;
    throw new BridgeError('invalid_state_stream');
  } finally {
    // Closing a malicious/incomplete iterator is not allowed to delay cancellation.
    try { void iterator.return?.().catch(() => {}); } catch { /* no data is retained */ }
    buffer.fill(0);
  }
}

export type NativeCoachOptions = {
  executable: string; origin: Origin; replayFile?: string; consentLocalProcessing?: boolean;
  samples?: number; signal?: AbortSignal; onFrame?: (summary: FrameSummary) => void; assertActive?: () => void;
};

/** A single child, no shell/network listener, no persistence and no restart loop. */
export async function runNativeCoach(options: NativeCoachOptions, dependencies: {
  spawnProcess?: typeof spawn;
} = {}) {
  const samples = options.samples ?? (options.origin === 'live' ? 600 : MAX_SAMPLES);
  if (!isAbsolute(options.executable) || !['live', 'replay'].includes(options.origin)
    || !Number.isSafeInteger(samples) || samples < 1 || samples > MAX_SAMPLES) fail('invalid_configuration');
  if (options.origin === 'live' && (process.platform !== 'win32' || options.consentLocalProcessing !== true || options.replayFile)) fail('live_consent_or_platform_required');
  if (options.origin === 'replay' && (!options.replayFile || !isAbsolute(options.replayFile))) fail('invalid_replay_path');
  if (options.signal?.aborted) fail('stopped');
  options.assertActive?.();
  const executable = await lstat(options.executable).catch(() => fail('host_unavailable'));
  if (!executable.isFile() || executable.isSymbolicLink()) fail('host_unavailable');
  if (options.signal?.aborted) fail('stopped');
  options.assertActive?.();
  const args = options.origin === 'live'
    ? ['observe-stream', '--consent-local-processing', '--samples', String(samples)]
    : ['replay-stream', options.replayFile!];
  const env: NodeJS.ProcessEnv = {};
  for (const key of ['SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'LANG']) if (process.env[key]) env[key] = process.env[key];
  const child = (dependencies.spawnProcess ?? spawn)(options.executable, args, { shell: false, windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'], env });
  const controller = new AbortController();
  let problem: string | null = null; let exited = false; let stopping = false; let escalation: ReturnType<typeof setTimeout> | undefined;
  let idle: ReturnType<typeof setTimeout> | undefined;
  const signalChild = (signal: NodeJS.Signals) => {
    if (exited || child.pid === undefined) return;
    try { child.kill(signal); } catch { problem ??= 'host_signal_failed'; }
  };
  const stop = (reason: string) => {
    problem ??= reason; controller.abort();
    if (stopping) return;
    stopping = true;
    signalChild('SIGTERM');
    if (!exited) escalation = setTimeout(() => signalChild('SIGKILL'), 750);
  };
  // kill() can emit errors synchronously. Never signal again from its error handler.
  child.on('error', () => {
    problem ??= child.pid === undefined ? 'host_start_failed' : 'host_signal_failed';
    controller.abort();
  });
  child.once('exit', () => { exited = true; });
  const closed = new Promise<{ code: number | null; signal: string | null }>(resolve => {
    child.once('close', (code, signal) => { exited = true; resolve({ code, signal }); });
  });
  let stderrBytes = 0;
  child.stderr.on('data', (chunk: Buffer) => {
    stderrBytes += chunk.length;
    // Never relay arbitrary native stderr or permit an unbounded error stream.
    if (stderrBytes > 8192) stop('host_error_budget_exceeded');
  });
  const resetIdle = () => { clearTimeout(idle); idle = setTimeout(() => stop('host_stalled'), 5000); };
  const cancel = () => stop('stopped');
  options.signal?.addEventListener('abort', cancel, { once: true });
  if (options.signal?.aborted) cancel();
  resetIdle();
  const lifetime = setTimeout(() => stop('runtime_budget_exceeded'), options.origin === 'live' ? samples * 1000 + 10000 : 15000);
  try {
    const report = await consumeNativeStream(child.stdout, { origin: options.origin, samples,
      signal: controller.signal, assertActive: options.assertActive, onFrame: frame => { resetIdle(); options.onFrame?.(frame); } });
    const exit = await waitBounded(closed, controller.signal);
    if (options.signal?.aborted || problem) fail(problem ?? 'stopped');
    if (exit.code !== 0 || exit.signal !== null || stderrBytes !== 0) fail('host_failed');
    return report;
  } catch (error) {
    const code = problem ?? (error instanceof BridgeError ? error.code : 'host_failed');
    stop(code); throw new BridgeError(code);
  } finally {
    clearTimeout(idle); clearTimeout(lifetime); options.signal?.removeEventListener('abort', cancel);
    if (!exited) {
      const deadline = new AbortController();
      const timer = setTimeout(() => deadline.abort(), 3000);
      try { await waitBounded(closed, deadline.signal); } catch { /* failure is already reported */ }
      finally { clearTimeout(timer); }
    }
    clearTimeout(escalation);
    child.stdout.destroy(); child.stderr.destroy();
    if (!exited && child.pid !== undefined) {
      child.unref();
      throw new BridgeError('host_stop_unconfirmed');
    }
  }
}
