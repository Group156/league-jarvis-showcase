import test from 'node:test';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import assert from 'node:assert/strict';
import { readFile, writeFile, mkdtemp, rm, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { replay } from '../packages/core/src/replay.ts';
import { BridgeError, MAX_LINE_BYTES, consumeNativeStream, runNativeCoach } from '../apps/coach/src/bridge.ts';

const fixture = JSON.parse(await readFile(new URL('../fixtures/synthetic-session.json', import.meta.url), 'utf8'));
const reference = replay(fixture);
const messages = () => [
  ...reference.timeline.map(frame => ({ protocolVersion: 1, kind: 'state', origin: 'replay', state: structuredClone(frame.state) })),
  { protocolVersion: 1, kind: 'end', origin: 'replay', observations: 4, reason: 'replay_complete', speak: false, cloudUpload: false },
];
const encode = (values: unknown[]) => Buffer.from(values.map(value => JSON.stringify(value)).join('\n') + '\n');
async function* chunks(bytes: Uint8Array, size = bytes.length) {
  for (let offset = 0; offset < bytes.length; offset += size) yield bytes.subarray(offset, offset + size);
}
const consume = (bytes: Uint8Array, extra = {}) => consumeNativeStream(chunks(bytes, 97), {
  origin: 'replay', samples: 3600, signal: new AbortController().signal, ...extra,
});

test('fragmented native stream reaches the existing event and intervention engines without speech', async () => {
  const summaries: any[] = [];
  const report = await consume(encode(messages()), { onFrame: (frame: any) => summaries.push(frame) });
  assert.equal(report.frames, reference.frames);
  assert.equal(report.transitions, reference.events);
  assert.equal(report.quietReasons.no_validated_model_proposal, 4);
  assert.equal(report.speak, false);
  assert.equal(report.cloudUpload, false);
  assert.equal(report.recording, false);
  assert.ok(report.maxProcessingMs >= 0);
  assert.equal(report.maxStateAgeMs, 0);
  assert.equal(summaries.length, 4);
  assert.ok(summaries.every(frame => !frame.speak && !frame.wouldSpeak && !frame.cloudUpload));
  assert.equal(JSON.stringify(report).includes('Synthetic Player'), false);
  assert.equal(JSON.stringify(summaries).includes('champion'), false);
});

test('protocol rejects imported proposals, false source claims and malformed terminal markers', async () => {
  for (const mutate of [
    (m: any[]) => { m[0].proposal = { speak: true }; },
    (m: any[]) => { m[0].origin = 'live'; },
    (m: any[]) => { m[0].protocolVersion = 2; },
    (m: any[]) => { m[4].observations = 3; },
    (m: any[]) => { m[4].speak = true; },
    (m: any[]) => { m[4].reason = 'sample_budget'; },
    (m: any[]) => { m.push(m[0]); },
    (m: any[]) => { m[0].state.position.value = { x: 1, y: 2 }; },
    (m: any[]) => { m[1].state.sequence = 3; },
    (m: any[]) => { m[1].state.players[0].champion = 'Changed'; },
    (m: any[]) => { m[1].state.events[0].name = 'MinionSpawn'; },
  ]) {
    const input = messages(); mutate(input);
    await assert.rejects(() => consume(encode(input)), BridgeError);
  }
  await assert.rejects(() => consume(Buffer.from('{bad}\n')), BridgeError);
  await assert.rejects(() => consume(Buffer.from([0xff, 10])), BridgeError);
});

test('incomplete streams, missing final newline and frame budget overflow fail closed', async () => {
  await assert.rejects(() => consume(encode(messages().slice(0, 4))), { code: 'truncated_stream' });
  await assert.rejects(() => consume(encode(messages()).subarray(0, -1)), { code: 'truncated_stream' });
  await assert.rejects(() => consume(Buffer.alloc(MAX_LINE_BYTES, 32)), { code: 'frame_budget_exceeded' });
  await assert.rejects(() => consume(encode(messages()), { samples: 3 }), { code: 'invalid_protocol' });
});

test('live evaluation uses wall time, retains unknown patch and suppresses stale state', async () => {
  for (const age of [0, 2000, -100]) {
    const state = structuredClone(reference.timeline[0].state); state.patch = null;
    const input = [
      { protocolVersion: 1, kind: 'state', origin: 'live', state },
      { protocolVersion: 1, kind: 'end', origin: 'live', observations: 1, reason: 'sample_budget', speak: false, cloudUpload: false },
    ];
    const report = await consume(encode(input), { origin: 'live', samples: 1, now: () => state.capturedAtMs + age });
    assert.equal(report.quietReasons[age === 0 ? 'unknown_patch' : 'stale_state'], 1);
    assert.equal(report.speak, false);
  }
});

test('stop discards buffered observations and cancels a stalled source', async () => {
  const controller = new AbortController(); let emitted = 0;
  await assert.rejects(() => consume(encode(messages()), { signal: controller.signal,
    onFrame: () => { emitted += 1; controller.abort(); } }), { code: 'stopped' });
  assert.equal(emitted, 1);
  const stop = new AbortController();
  const source = { [Symbol.asyncIterator]() { return { next: () => new Promise<any>(() => {}), return: () => new Promise<any>(() => {}) }; } };
  const promise = consumeNativeStream(source, { origin: 'replay', samples: 1, signal: stop.signal });
  stop.abort(); await assert.rejects(promise, { code: 'stopped' });
});

test('native supervisor refuses missing executable, missing consent/platform and canceled starts', async () => {
  await assert.rejects(() => runNativeCoach({ executable: 'relative', origin: 'replay', replayFile: '/x' }), { code: 'invalid_configuration' });
  await assert.rejects(() => runNativeCoach({ executable: '/not-present', origin: 'live' }), { code: 'live_consent_or_platform_required' });
  await assert.rejects(() => runNativeCoach({ executable: '/not-present', origin: 'replay', replayFile: '/x' }), { code: 'host_unavailable' });
  await assert.rejects(() => runNativeCoach({ executable: '/not-present', origin: 'replay', replayFile: '/x', signal: AbortSignal.abort() }), { code: 'stopped' });
});

test('supervisor detects crashes and kills a child that ignores graceful stop', { skip: process.platform === 'win32', timeout: 10000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'lj-coach-child-'));
  const binary = join(directory, 'fixture-host'); const pidFile = join(directory, 'pid');
  const node = await realpath(process.execPath);
  try {
    await writeFile(binary, `#!${node}\nprocess.stderr.write('PRIVATE NATIVE ERROR');process.exit(1);`, { mode: 0o700 });
    await assert.rejects(() => runNativeCoach({ executable: binary, origin: 'replay', replayFile: '/unused' }), (error: any) => {
      assert.equal(error.message.includes('PRIVATE'), false); return error instanceof BridgeError;
    });
    const firstFrame = JSON.stringify(messages()[0]) + '\n';
    await writeFile(binary, `#!${node}\nrequire('node:fs').writeFileSync(${JSON.stringify(pidFile)},String(process.pid));process.on('SIGTERM',()=>{});process.stdout.write(${JSON.stringify(firstFrame)});setInterval(()=>{},100);`, { mode: 0o700 });
    const controller = new AbortController();
    await assert.rejects(() => runNativeCoach({ executable: binary, origin: 'replay', replayFile: '/unused',
      signal: controller.signal, onFrame: () => controller.abort() }), { code: 'stopped' });
    const pid = Number(await readFile(pidFile, 'utf8'));
    assert.throws(() => process.kill(pid, 0), (error: any) => error.code === 'ESRCH');
  } finally { await rm(directory, { recursive: true, force: true }); }
});


test('one-byte fragmentation handles a large frame with bounded accumulation', async () => {
  const input = Buffer.concat([Buffer.alloc(200000, 32), encode(messages())]);
  const report = await consumeNativeStream(chunks(input, 1), {
    origin: 'replay', samples: 3600, signal: new AbortController().signal,
  });
  assert.equal(report.frames, 4);
  assert.equal(report.bytes, input.length);
});

function fakeProcess() {
  const child: any = new EventEmitter();
  child.pid = 123456; child.stdout = new PassThrough(); child.stderr = new PassThrough();
  child.unref = () => {}; child.kill = () => true;
  return child;
}

test('exit before pipe closure destroys inherited streams without signaling an exited PID', async () => {
  const child = fakeProcess(); const controller = new AbortController(); let kills = 0;
  child.kill = () => { kills += 1; return true; };
  const running = runNativeCoach({ executable: process.execPath, origin: 'replay', replayFile: '/unused',
    signal: controller.signal, onFrame: () => { child.emit('exit', 0, null); controller.abort(); } },
  { spawnProcess: (() => { setImmediate(() => child.stdout.write(encode([messages()[0]]))); return child; }) as any });
  await assert.rejects(running, { code: 'stopped' });
  assert.equal(kills, 0);
  assert.equal(child.stdout.destroyed, true); assert.equal(child.stderr.destroyed, true);
});

test('failed process signals neither recurse nor claim confirmed shutdown', { timeout: 10000 }, async () => {
  await Promise.all(['emit', 'throw'].map(async mode => {
    const child = fakeProcess(); const controller = new AbortController(); let kills = 0; let unref = false;
    child.unref = () => { unref = true; };
    child.kill = () => {
      kills += 1;
      if (mode === 'emit') { child.emit('error', new Error('EPERM')); return false; }
      throw new Error('EINVAL');
    };
    await assert.rejects(() => runNativeCoach({ executable: process.execPath, origin: 'replay', replayFile: '/unused',
      signal: controller.signal, onFrame: () => controller.abort() }, {
      spawnProcess: (() => { setImmediate(() => child.stdout.write(encode([messages()[0]]))); return child; }) as any,
    }), { code: 'host_stop_unconfirmed' });
    assert.equal(kills, 2); assert.equal(unref, true);
    assert.equal(child.stdout.destroyed, true); assert.equal(child.stderr.destroyed, true);
  }));
});
