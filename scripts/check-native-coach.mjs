import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { replay } from '../packages/core/src/replay.ts';
import { runNativeCoach } from '../apps/coach/src/bridge.ts';

const executable = resolve(process.argv[2]);
const replayFile = resolve('fixtures/synthetic-session.json');
const reference = replay(JSON.parse(await readFile(replayFile, 'utf8')));
const frames = [];
const report = await runNativeCoach({ executable, origin: 'replay', replayFile, onFrame: frame => frames.push(frame) });
assert.equal(report.frames, reference.frames);
assert.equal(report.transitions, reference.events);
assert.equal(report.quietReasons.no_validated_model_proposal, reference.frames);
assert.equal(report.reason, 'replay_complete');
assert.equal(report.speak, false);
assert.equal(report.cloudUpload, false);
assert.equal(report.recording, false);
for (let index = 0; index < frames.length; index++) {
  assert.equal(frames[index].sequence, index);
  assert.equal(frames[index].transitions, reference.timeline[index].events.length);
  assert.equal(frames[index].decisionReason, reference.timeline[index].decision.reason);
}
console.log(`Native host → state validation → events → silent intervention passed (${report.frames} frames, ${report.transitions} transitions)`);

const diagnostic = spawnSync(process.execPath, ['scripts/validate-session.mjs', '--host', executable,
  '--replay', replayFile], { encoding: 'utf8', maxBuffer: 65536, timeout: 20000 });
assert.equal(diagnostic.status, 0);
assert.equal(diagnostic.stderr, '');
const summary = JSON.parse(diagnostic.stdout);
assert.equal(summary.status, 'completed');
assert.equal(summary.receivedFrames, 4);
assert.equal(summary.stateAgeAtEvaluationMs, null);
assert.equal(summary.nativeResources, null);
assert.equal(summary.gameFpsImpact, null);
assert.equal(summary.speak, false);
assert.match(summary.nativeBinarySha256BeforeRun, /^[a-f0-9]{64}$/u);
assert.ok(summary.supervisorResources.cpuMs >= 0);
assert.ok(summary.supervisorResources.sampledPeakRssBytes > 0);
assert.equal(diagnostic.stdout.includes(replayFile), false);
assert.equal(diagnostic.stdout.includes('Synthetic Player'), false);
const failedDiagnostic = spawnSync(process.execPath, ['scripts/validate-session.mjs', '--host', executable,
  '--replay', resolve('DOES-NOT-EXIST-private-fixture-name')], { encoding: 'utf8', maxBuffer: 65536, timeout: 20000 });
assert.equal(failedDiagnostic.status, 1);
const failedSummary = JSON.parse(failedDiagnostic.stdout);
assert.equal(failedSummary.status, 'failed');
assert.equal(failedSummary.receivedFrames, 0);
assert.equal(failedSummary.coreEvaluationMs, null);
assert.equal(failedDiagnostic.stdout.includes('private-fixture-name'), false);
const missingConsent = spawnSync(process.execPath, ['scripts/validate-session.mjs', '--host', executable],
  { encoding: 'utf8', maxBuffer: 65536, timeout: 20000 });
assert.equal(missingConsent.status, 1);
assert.equal(missingConsent.stdout, '');
console.log('Diagnostic CLI reports measured scope, rejects unconsented capture and preserves failed-run status');

for (const [input, expectedStatus] of [['start\n', 0], ['start\nextra', 1], ['', 1]]) {
  const gated = spawnSync(process.execPath, ['scripts/validate-session.mjs', '--host', executable,
    '--replay', replayFile, '--measurement-gate'], { input, encoding: 'utf8', maxBuffer: 65536, timeout: 20000 });
  assert.equal(gated.status, expectedStatus);
  if (expectedStatus === 0) assert.equal(JSON.parse(gated.stdout).receivedFrames, 4);
  else assert.equal(gated.stdout, '');
}
console.log('Measurement handshake requires exact bounded input and EOF before child launch');
