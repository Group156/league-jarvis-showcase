import { createHash } from 'node:crypto';
import { open, lstat } from 'node:fs/promises';
import { constants } from 'node:fs';
import { resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { BridgeError, runNativeCoach } from '../apps/coach/src/bridge.ts';
import { SessionDiagnostics } from '../apps/coach/src/diagnostics.ts';

// Developer validation only. No persistence, speech, uploads or service credentials.
const args = process.argv.slice(2); const seen = new Set();
let executable; let replayFile; let consent = false; let samples = 600; let measurementGate = false;
const controller = new AbortController();
const stop = () => controller.abort();
process.once('SIGINT', stop); process.once('SIGTERM', stop);
process.stdout.on('error', stop);
try {
  while (args.length) {
    const option = args.shift();
    if (seen.has(option)) throw new Error(); seen.add(option);
    if (option === '--measurement-gate') measurementGate = true;
    else if (option === '--consent-local-processing') consent = true;
    else if (['--host', '--replay', '--samples'].includes(option)) {
      const value = args.shift(); if (!value || value.startsWith('--')) throw new Error();
      if (option === '--host') executable = resolve(value);
      else if (option === '--replay') replayFile = resolve(value);
      else { if (!/^\d{1,4}$/u.test(value)) throw new Error(); samples = Number(value); }
    } else throw new Error();
  }
  if (!executable || samples < 1 || samples > 3600 || (replayFile && (consent || seen.has('--samples')))
    || (!replayFile && (!consent || process.platform !== 'win32'))) throw new Error();
  // The Windows measurement parent assigns this process to its kill-on-close job
  // before releasing the gate. No native child exists until exact input and EOF.
  if (measurementGate) await new Promise((resolveGate, rejectGate) => {
    let value = ''; let count = 0;
    const cleanup = () => {
      clearTimeout(timer); process.stdin.pause();
      process.stdin.removeListener('data', data); process.stdin.removeListener('end', end);
      process.stdin.removeListener('error', failed); process.stdin.removeListener('close', failed);
      controller.signal.removeEventListener('abort', failed);
    };
    const failed = () => { cleanup(); rejectGate(new Error()); };
    const data = chunk => {
      count += chunk.length;
      if (count > 6) { failed(); return; }
      value += chunk.toString('utf8');
    };
    const end = () => { cleanup(); if (value === 'start\n') resolveGate(); else rejectGate(new Error()); };
    const timer = setTimeout(failed, 10000);
    process.stdin.on('data', data); process.stdin.once('end', end);
    process.stdin.once('error', failed); process.stdin.once('close', failed);
    controller.signal.addEventListener('abort', failed, { once: true });
    if (controller.signal.aborted) failed(); else process.stdin.resume();
  });
  // Bind the report to the tested binary without recording its potentially identifying path.
  const candidate = await lstat(executable);
  if (!candidate.isFile() || candidate.isSymbolicLink() || candidate.size > 64 * 1024 * 1024) throw new Error();
  const openFlags = constants.O_RDONLY | (process.platform === 'win32' ? 0 : constants.O_NONBLOCK | constants.O_NOFOLLOW);
  const handle = await open(executable, openFlags); let digest;
  try {
    const info = await handle.stat(); if (!info.isFile() || info.size > 64 * 1024 * 1024) throw new Error();
    const hash = createHash('sha256'); const buffer = Buffer.allocUnsafe(65536); let count = 0;
    while (true) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
      if (!bytesRead) break;
      count += bytesRead; if (count > 64 * 1024 * 1024 || controller.signal.aborted) throw new Error();
      hash.update(buffer.subarray(0, bytesRead));
    }
    digest = hash.digest('hex');
  } finally { await handle.close(); }
  const origin = replayFile ? 'replay' : 'live'; const started = performance.now();
  const cpuStarted = process.cpuUsage();
  let sampledPeakRssBytes = process.memoryUsage.rss(); let rssSamples = 1;
  const sampleMemory = () => { sampledPeakRssBytes = Math.max(sampledPeakRssBytes, process.memoryUsage.rss()); rssSamples += 1; };
  const memoryTimer = setInterval(sampleMemory, 250);
  const diagnostics = new SessionDiagnostics(origin, started);
  let status = 'completed'; let failure = null; let terminalReason = null;
  try {
    const result = await runNativeCoach({ executable, origin, replayFile,
      consentLocalProcessing: consent, samples: replayFile ? 3600 : samples, signal: controller.signal,
      onFrame: frame => { diagnostics.observe(frame, performance.now()); sampleMemory(); } });
    terminalReason = result.reason;
    if (result.reason === 'user_stop') status = 'stopped';
  } catch (error) {
    status = error instanceof BridgeError && error.code === 'stopped' ? 'stopped' : 'failed';
    // Only static internal codes are accepted, never exception text or input paths.
    const safeCodes = new Set(['stopped', 'invalid_configuration', 'live_consent_or_platform_required',
      'invalid_replay_path', 'host_unavailable', 'host_start_failed', 'host_signal_failed',
      'host_stop_unconfirmed', 'host_error_budget_exceeded', 'host_stalled', 'runtime_budget_exceeded',
      'host_failed', 'invalid_state_stream', 'invalid_protocol', 'invalid_sequence', 'delivery_boundary',
      'stream_budget_exceeded', 'frame_budget_exceeded', 'truncated_stream']);
    failure = error instanceof BridgeError && safeCodes.has(error.code) ? error.code : 'diagnostic_failed';
    process.exitCode = 1;
  } finally { clearInterval(memoryTimer); }
  sampleMemory();
  const ended = performance.now(); const cpu = process.cpuUsage(cpuStarted);
  const report = diagnostics.finish(status, ended, replayFile ? null : samples);
  const cpuMs = (cpu.user + cpu.system) / 1000;
  process.stdout.write(JSON.stringify({ ...report, failure, terminalReason,
    nativeBinarySha256BeforeRun: digest, runtime: { node: process.version, platform: process.platform, architecture: process.arch },
    supervisorResources: { cpuMs, averageOneCorePercent: ended > started ? cpuMs / (ended - started) * 100 : null,
      sampledPeakRssBytes, rssSamples, nominalMemorySampleIntervalMs: 250 },
    nativeResources: null }) + '\n');
} catch {
  process.stderr.write('Validation failed: check host, platform, consent and bounded arguments.\n');
  process.exitCode = 1;
} finally { process.removeListener('SIGINT', stop); process.removeListener('SIGTERM', stop); }
