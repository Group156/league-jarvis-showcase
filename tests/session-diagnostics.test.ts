import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SessionDiagnostics } from '../apps/coach/src/diagnostics.ts';
import type { FrameSummary } from '../apps/coach/src/bridge.ts';

function frame(sequence: number, extras = {}): FrameSummary {
  return { origin: 'live', sequence, gameTimeSeconds: sequence, transitions: 0,
    stateAgeMs: 50, usableUntilMs: 1000, processingMs: sequence + 1,
    decisionReason: 'unknown_patch', wouldSpeak: false, speak: false, cloudUpload: false, ...extras };
}

test('live diagnostics distinguish cadence, stale/future observations and core latency', () => {
  const metrics = new SessionDiagnostics('live', 0);
  metrics.observe(frame(0), 200);
  metrics.observe(frame(1, { stateAgeMs: 2000, decisionReason: 'stale_state' }), 2300);
  metrics.observe(frame(2, { stateAgeMs: -20, decisionReason: 'stale_state' }), 3300);
  const report = metrics.finish('completed', 3400, 3);
  assert.equal(report.completeSampleBudget, true);
  assert.deepEqual(report.coreEvaluationMs, { samples: 3, min: 1, p50: 2, p95: 3, max: 3 });
  assert.equal(report.frameArrivalIntervalMs?.max, 2100);
  assert.equal(report.delayedArrivalIntervalsOver1500Ms, 1);
  assert.equal(report.staleOrFutureSuppressedFrames, 2);
  assert.equal(report.futureTimestampFrames, 1);
  assert.equal(report.gameFpsImpact, null);
  assert.equal(report.coachingQuality, 'not_evaluated');
});

test('partial and empty failures cannot look like a completed live validation', () => {
  const metrics = new SessionDiagnostics('live', 10);
  const empty = metrics.finish('failed', 20, 600);
  assert.equal(empty.receivedFrames, 0);
  assert.equal(empty.coreEvaluationMs, null);
  assert.equal(empty.stateAgeAtEvaluationMs, null);
  assert.equal(empty.completeSampleBudget, false);
  assert.throws(() => metrics.finish('completed', 20, 600));
  metrics.observe(frame(0), 30);
  assert.equal(metrics.finish('stopped', 40, 600).completeSampleBudget, false);
  assert.throws(() => metrics.finish('completed', 40, 600));
});

test('replay timing cannot masquerade as real capture freshness or cadence', () => {
  const metrics = new SessionDiagnostics('replay', 0);
  metrics.observe(frame(0, { origin: 'replay' }), 10);
  const report = metrics.finish('completed', 15, null);
  assert.equal(report.stateAgeAtEvaluationMs, null);
  assert.equal(report.frameArrivalIntervalMs, null);
  assert.equal(report.completeSampleBudget, null);
  assert.equal(report.delayedArrivalIntervalsOver1500Ms, null);
  assert.throws(() => metrics.finish('completed', 15, 1));
});

test('invalid timing, sequence and delivery data cannot contaminate a report', () => {
  const metrics = new SessionDiagnostics('live', 10);
  for (const invalid of [frame(1), frame(0, { origin: 'replay' }), frame(0, { speak: true }),
    frame(0, { processingMs: NaN }), frame(0, { stateAgeMs: Infinity }), frame(0, { decisionReason: 'PRIVATE USER NAME' })]) {
    assert.throws(() => metrics.observe(invalid, 20));
  }
  assert.throws(() => metrics.observe(frame(0), 9));
  metrics.observe(frame(0), 20);
  assert.throws(() => metrics.observe(frame(1), 19));
  assert.throws(() => metrics.finish('completed', 19, 1));
  assert.equal(metrics.finish('completed', 21, 1).receivedFrames, 1);
});

test('diagnostics retain bounded aggregates and reject frames beyond the hour budget', () => {
  const metrics = new SessionDiagnostics('live', 0);
  for (let i = 0; i < 3600; i++) metrics.observe(frame(i), i * 1000);
  assert.throws(() => metrics.observe(frame(3600), 3600000));
  const report = metrics.finish('completed', 3600000, 3600);
  assert.equal(report.coreEvaluationMs?.samples, 3600);
  assert.equal(report.frameArrivalIntervalMs?.samples, 3599);
  assert.ok(JSON.stringify(report).length < 2000);
  assert.equal(Object.hasOwn(report, 'gameTimeSeconds'), false);
});


test('diagnostic CLI rejects FIFO host without blocking before its runtime watchdog', { skip: process.platform === 'win32' }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'lj-diagnostic-'));
  try {
    const pipe = join(directory, 'private-host-pipe');
    const creation = spawnSync('mkfifo', [pipe], { encoding: 'utf8', timeout: 2000 });
    assert.equal(creation.status, 0);
    const cli = fileURLToPath(new URL('../scripts/validate-session.mjs', import.meta.url));
    const result = spawnSync(process.execPath, [cli, '--host', pipe, '--replay', '/unused'],
      { encoding: 'utf8', timeout: 2000, killSignal: 'SIGKILL', maxBuffer: 65536 });
    assert.equal(result.error, undefined);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    assert.equal(result.stderr.includes('private-host-pipe'), false);
  } finally { await rm(directory, { recursive: true, force: true }); }
});
