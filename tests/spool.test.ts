import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { TelemetrySpool, type TelemetryEvent, type Consent } from '../packages/telemetry/src/spool.ts';
const yes: Consent = { globalTraining: true, personalTraining: true, diagnostics: true };
const no: Consent = { globalTraining: false, personalTraining: false, diagnostics: false };
const event = (eventId = 'event-1', purpose: TelemetryEvent['purpose'] = 'global_training'): TelemetryEvent => ({ schemaVersion: 1, eventId, sessionId: 'session-1', sequence: 1, capturedAtMs: 1_000, patch: '16.18', purpose, payload: { kind: 'intervention', decision: 'abstain', confidence: 0.7, latencyMs: 4 } });
async function fixture(t: any, changes = {}) {
  const root = await fs.mkdtemp(join(tmpdir(), 'jarvis-spool-')); t.after(() => fs.rm(root, { recursive: true, force: true }));
  const options = { directory: join(root, 'spool'), maxBytes: 20_000, maxEvents: 10, maxEventBytes: 1_000, ...changes };
  const spool = new TelemetrySpool(options); await spool.initialize(); return { root, options, spool };
}
const code = (name: string) => (e: any) => e.code === name;
test('durable duplicate and conflict detection, including acknowledged events', async t => {
  const { spool, options } = await fixture(t); await spool.setConsent(yes);
  assert.equal((await spool.enqueue(event())).status, 'accepted');
  assert.equal((await spool.enqueue(event())).status, 'duplicate');
  await assert.rejects(spool.enqueue({ ...event(), sequence: 2 }), code('CONFLICT'));
  const restarted = new TelemetrySpool(options); await restarted.initialize();
  assert.deepEqual(await restarted.pending(10), [event()]);
  await restarted.acknowledge(['event-1']);
  assert.deepEqual(await restarted.pending(10), []);
  const again = new TelemetrySpool(options); await again.initialize();
  assert.equal((await again.enqueue(event())).status, 'acknowledged');
  await assert.rejects(again.enqueue({ ...event(), sequence: 2 }), code('CONFLICT'));
});
test('consent denied by default, purpose-specific purge and durable total revocation', async t => {
  const { spool, options } = await fixture(t);
  await assert.rejects(spool.enqueue(event()), code('CONSENT_REQUIRED'));
  await spool.setConsent(yes);
  await spool.enqueue(event('global')); await spool.enqueue(event('personal', 'personal_training'));
  const result = await spool.setConsent({ ...yes, globalTraining: false });
  await spool.enqueue(event('diagnostic', 'diagnostics'));
  assert.deepEqual(result.purgedEventIds, ['global']);
  assert.deepEqual((await spool.pending(10)).map(e => e.eventId).sort(), ['diagnostic', 'personal']);
  assert.equal((await spool.revokeConsent()).removedRecords, 2);
  const restarted = new TelemetrySpool(options); await restarted.initialize(); assert.deepEqual(await restarted.pending(10), []);
  const state = JSON.parse(await fs.readFile(join(options.directory, 'state.json'), 'utf8'));
  assert.deepEqual(state.consent, no);
});
test('enqueue queued after revocation reads durable denial and cannot restore a stale grant', async t => {
  const { spool, options } = await fixture(t);
  await spool.setConsent(yes);
  await spool.enqueue(event('before-revoke'));
  const revoked = spool.revokeConsent();
  const rejected = assert.rejects(spool.enqueue(event('queued-after-revoke')), code('CONSENT_REQUIRED'));
  await revoked;
  await rejected;
  const restarted = new TelemetrySpool(options);
  await restarted.initialize();
  assert.deepEqual(await restarted.pending(10), []);
  await assert.rejects(restarted.enqueue(event('after-restart')), code('CONSENT_REQUIRED'));
  const state = JSON.parse(await fs.readFile(join(options.directory, 'state.json'), 'utf8'));
  assert.deepEqual(state, { version: 1, consent: no });
  await restarted.setConsent(yes);
  assert.equal((await restarted.enqueue(event('after-explicit-grant'))).status, 'accepted');
});
test('legacy enqueue consent arguments reject at runtime without writing or granting', async t => {
  const { spool, options } = await fixture(t);
  for (const legacyConsent of [yes, no, undefined]) {
    await assert.rejects(Reflect.apply(spool.enqueue, spool, [event(), legacyConsent]), code('INVALID_ARGUMENTS'));
  }
  assert.deepEqual(await spool.pending(10), []);
  await assert.rejects(spool.enqueue(event()), code('CONSENT_REQUIRED'));
  await spool.setConsent(yes);
  const revoked = spool.revokeConsent();
  const legacyRejected = assert.rejects(Reflect.apply(spool.enqueue, spool, [event(), yes]), code('INVALID_ARGUMENTS'));
  await revoked;
  await legacyRejected;
  const state = JSON.parse(await fs.readFile(join(options.directory, 'state.json'), 'utf8'));
  assert.deepEqual(state.consent, no);
});
test('explicit consent changes are cloned and reject malformed grants', async t => {
  const { spool } = await fixture(t);
  await assert.rejects(spool.setConsent({ ...yes, diagnostics: 'true' } as any), code('INVALID_CONSENT'));
  const selected = { ...no, diagnostics: true };
  const setting = spool.setConsent(selected);
  selected.globalTraining = true;
  selected.diagnostics = false;
  await setting;
  await assert.rejects(spool.enqueue(event()), code('CONSENT_REQUIRED'));
  assert.equal((await spool.enqueue(event('diagnostic', 'diagnostics'))).status, 'accepted');
});
test('partial consent withdrawal commits denial even if corrupt records prevent purge', async t => {
  const { spool, options } = await fixture(t);
  await spool.setConsent(yes);
  await spool.enqueue(event());
  await fs.writeFile(join(options.directory, 'unexpected.tmp'), 'corrupt');
  await assert.rejects(spool.setConsent({ ...yes, globalTraining: false }), code('CORRUPT'));
  const state = JSON.parse(await fs.readFile(join(options.directory, 'state.json'), 'utf8'));
  assert.deepEqual(state.consent, { ...yes, globalTraining: false });
});
test('interrupted revocation purges before any pending upload or consent re-enable', async t => {
  const { spool, options } = await fixture(t); await spool.setConsent(yes);
  await spool.enqueue(event());
  await fs.writeFile(join(options.directory, 'state.json'), JSON.stringify({ version: 1, consent: no }));
  const restarted = new TelemetrySpool(options);
  assert.deepEqual((await restarted.initialize()).purgedEventIds, ['event-1']);
  await restarted.setConsent(yes);
  await restarted.enqueue(event('new'));
  assert.deepEqual((await restarted.pending(10)).map(e => e.eventId), ['new']);
});
test('byte and event budgets reject without eviction and reserve space for acknowledgment/revocation', async t => {
  const { spool, options } = await fixture(t, { maxBytes: 2_048, maxEvents: 100 }); await spool.setConsent(yes);
  let accepted = 0;
  for (let i = 0; i < 100; i++) {
    try { await spool.enqueue(event(`event-${i}`)); accepted++; }
    catch (e: any) { assert.equal(e.code, 'CAPACITY'); break; }
  }
  assert.ok(accepted > 0 && accepted < 100);
  assert.equal((await spool.pending(100)).length, accepted);
  const names = await fs.readdir(options.directory);
  const bytes = (await Promise.all(names.map(n => fs.stat(join(options.directory, n))))).reduce((a, b) => a + b.size, 0);
  assert.ok(bytes <= options.maxBytes);
  await spool.acknowledge(['event-0']);
  await spool.revokeConsent();
  assert.deepEqual(await spool.pending(100), []);
  const other = await fixture(t, { maxEvents: 1 }); await other.spool.setConsent(yes); await other.spool.enqueue(event()); await other.spool.acknowledge(['event-1']);
  await assert.rejects(other.spool.enqueue(event('next')), code('CAPACITY'));
});
test('corrupt records fail closed without returning remaining good records', async t => {
  const { spool, options } = await fixture(t); await spool.setConsent(yes);
  await spool.enqueue(event()); await spool.enqueue(event('event-2'));
  const path = join(options.directory, `${createHash('sha256').update('event-1').digest('hex')}.json`);
  await fs.writeFile(path, '{broken');
  await assert.rejects(spool.pending(10), code('CORRUPT'));
  const restarted = new TelemetrySpool(options); await assert.rejects(restarted.initialize(), code('CORRUPT'));
  assert.equal(await fs.readFile(path, 'utf8'), '{broken');
  await spool.revokeConsent(); assert.deepEqual(await spool.pending(10), []);
});
test('malformed consent and missing state cannot leak persisted records', async t => {
  const { spool, options } = await fixture(t); await spool.setConsent(yes); await spool.enqueue(event());
  await fs.unlink(join(options.directory, 'state.json'));
  await assert.rejects(spool.pending(10), code('CORRUPT'));
  await assert.rejects(new TelemetrySpool(options).initialize(), code('CORRUPT'));
});
test('path traversal, symlinks, arbitrary text and non-finite metrics rejected', async t => {
  const { spool, options, root } = await fixture(t);
  for (const eventId of ['../stolen', '/tmp/stolen', 'a/b', '..', '']) await assert.rejects(spool.enqueue({ ...event(), eventId }), code('INVALID_EVENT'));
  await assert.rejects(spool.enqueue({ ...event(), secret: 'not accepted' } as any), code('INVALID_EVENT'));
  await assert.rejects(spool.enqueue({ ...event(), payload: { ...event().payload, rawText: 'not accepted' } } as any), code('INVALID_EVENT'));
  await assert.rejects(spool.enqueue({ ...event(), payload: { kind: 'intervention', decision: 'speak', confidence: NaN, latencyMs: 3 } }), code('INVALID_EVENT'));
  const outside = join(root, 'outside'); await fs.writeFile(outside, 'do not touch');
  await fs.symlink(outside, join(options.directory, 'a'.repeat(64) + '.json'));
  await assert.rejects(spool.pending(10), code('UNSAFE_PATH')); assert.equal(await fs.readFile(outside, 'utf8'), 'do not touch');
  const linked = join(root, 'linked'); await fs.symlink(options.directory, linked);
  await assert.rejects(new TelemetrySpool({ ...options, directory: linked }).initialize(), code('UNSAFE_PATH'));
});
test('mutation after enqueue does not alter a queued event', async t => {
  const { spool } = await fixture(t); await spool.setConsent(yes); const original = event(); const promise = spool.enqueue(original); original.eventId = 'mutated';
  await promise; assert.equal((await spool.pending(10))[0].eventId, 'event-1');
});
test('same instance serializes concurrent enqueue and durable filesystem lock rejects other owners', async t => {
  const { spool, options } = await fixture(t); await spool.setConsent(yes);
  const result = await Promise.all([spool.enqueue(event()), spool.enqueue(event())]);
  assert.deepEqual(result.map(r => r.status), ['accepted', 'duplicate']);
  await fs.mkdir(join(options.directory, '.operation-lock'));
  await assert.rejects(spool.pending(10), code('BUSY'));
  await fs.rmdir(join(options.directory, '.operation-lock'));
  assert.equal((await spool.pending(10)).length, 1);
});
test('orphan atomic-write recovery is explicit and leaves committed record intact', async t => {
  const { spool, options } = await fixture(t); await spool.setConsent(yes); await spool.enqueue(event());
  await fs.writeFile(join(options.directory, 'write-11111111-1111-1111-1111-111111111111.tmp'), 'unfinished');
  await assert.rejects(spool.pending(10), code('CORRUPT'));
  const restarted = new TelemetrySpool(options);
  assert.equal((await restarted.initialize()).recoveredTemporaryFiles, 1);
  assert.deepEqual(await restarted.pending(10), [event()]);
});

test('revocation commits denial even when an unrelated corrupt entry blocks normal inventory', async t => {
  const { spool, options } = await fixture(t); await spool.setConsent(yes);
  await spool.enqueue(event());
  await fs.writeFile(join(options.directory, 'unexpected.tmp'), 'not a spool record');
  const result = await spool.revokeConsent();
  assert.equal(result.removedRecords, 1);
  const state = JSON.parse(await fs.readFile(join(options.directory, 'state.json'), 'utf8'));
  assert.deepEqual(state.consent, no);
  const restarted = new TelemetrySpool(options);
  await assert.rejects(restarted.initialize(), code('CORRUPT'));
});

test('existing spool permissions fail closed when the directory is not private', async t => {
  if (process.platform === 'win32') return;
  const { spool, options } = await fixture(t); await spool.setConsent(yes);
  await fs.chmod(options.directory, 0o755);
  await assert.rejects(spool.pending(10), code('UNSAFE_PATH'));
});
