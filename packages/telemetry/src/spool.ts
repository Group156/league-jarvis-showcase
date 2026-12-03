import { SPOOL_PURPOSES } from '../../consent/src/consent.ts';
import type { SpoolPurpose, SpoolConsent } from '../../consent/src/consent.ts';
import { constants } from 'node:fs';
import * as fs from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { join, resolve } from 'node:path';

export type Consent = SpoolConsent;
export type Purpose = SpoolPurpose;
/** Deliberately no text, account names, screen images, voice or arbitrary metadata. */
export type TelemetryPayload =
  | { kind: 'session_summary'; durationMs: number; observedFrames: number; droppedFrames: number }
  | { kind: 'intervention'; decision: 'speak' | 'abstain' | 'suppress'; confidence: number; latencyMs: number }
  | { kind: 'quality'; observationCount: number; staleCount: number; missingCount: number }
  | { kind: 'client_health'; uptimeMs: number; errorCount: number; queueDepth: number };
export type TelemetryEvent = { schemaVersion: 1; eventId: string; sessionId: string; sequence: number; capturedAtMs: number; patch: string | null; purpose: Purpose; payload: TelemetryPayload };
export type SpoolOptions = { directory: string; maxBytes: number; maxEventBytes: number; maxEvents: number };
type RecordEntry = { version: 1; status: 'pending'; digest: string; event: TelemetryEvent }
  | { version: 1; status: 'acknowledged'; digest: string; eventId: string; purpose: Purpose };
type State = { version: 1; consent: Consent };
const NONE: Consent = { globalTraining: false, personalTraining: false, diagnostics: false };
const IDS = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const RECORD = /^[a-f0-9]{64}\.json$/;
const TEMP = /^write-[a-f0-9-]{36}\.tmp$/;
const PURPOSES = SPOOL_PURPOSES;
export class TelemetrySpoolError extends Error {
  code: string;
  constructor(code: string, message: string) { super(message); this.name = 'TelemetrySpoolError'; this.code = code; }
}
function fail(code: string, message: string): never { throw new TelemetrySpoolError(code, message); }
function object(value: unknown): asserts value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value) || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) fail('INVALID_EVENT', 'Expected a plain object.');
  if (Object.getOwnPropertySymbols(value).length || Object.values(Object.getOwnPropertyDescriptors(value)).some(d => !('value' in d))) fail('INVALID_EVENT', 'Accessors and symbols are not accepted.');
}
function exact(value: unknown, keys: string[]): asserts value is Record<string, unknown> {
  object(value);
  if (Object.keys(value).length !== keys.length || keys.some(k => !Object.hasOwn(value, k))) fail('INVALID_EVENT', 'Unexpected or missing fields.');
}
function integer(value: unknown, max = Number.MAX_SAFE_INTEGER) {
  if (!Number.isSafeInteger(value) || (value as number) < 0 || (value as number) > max) fail('INVALID_EVENT', 'Expected a bounded non-negative integer.');
}
function id(value: unknown) { if (typeof value !== 'string' || !IDS.test(value)) fail('INVALID_EVENT', 'Invalid identifier.'); }
function consent(value: unknown): Consent {
  exact(value, ['globalTraining', 'personalTraining', 'diagnostics']);
  if (Object.values(value).some(v => typeof v !== 'boolean')) fail('INVALID_CONSENT', 'Consent must be explicit booleans.');
  return { globalTraining: value.globalTraining as boolean, personalTraining: value.personalTraining as boolean, diagnostics: value.diagnostics as boolean };
}
function allowed(purpose: Purpose, c: Consent) { return purpose === 'global_training' ? c.globalTraining : purpose === 'personal_training' ? c.personalTraining : c.diagnostics; }
function normalize(input: unknown): TelemetryEvent {
  exact(input, ['schemaVersion', 'eventId', 'sessionId', 'sequence', 'capturedAtMs', 'patch', 'purpose', 'payload']);
  if (input.schemaVersion !== 1) fail('INVALID_EVENT', 'Unsupported schema version.');
  id(input.eventId); id(input.sessionId); integer(input.sequence); integer(input.capturedAtMs);
  if (input.patch !== null && (typeof input.patch !== 'string' || !/^\d{1,3}\.\d{1,3}(?:\.\d{1,3})?$/.test(input.patch))) fail('INVALID_EVENT', 'Invalid patch.');
  if (!PURPOSES.includes(input.purpose as Purpose)) fail('INVALID_EVENT', 'Invalid purpose.');
  object(input.payload);
  const p = input.payload;
  let payload: TelemetryPayload;
  switch (p.kind) {
    case 'session_summary':
      exact(p, ['kind', 'durationMs', 'observedFrames', 'droppedFrames']);
      integer(p.durationMs, 86_400_000); integer(p.observedFrames, 100_000_000); integer(p.droppedFrames, 100_000_000);
      payload = { kind: p.kind, durationMs: p.durationMs as number, observedFrames: p.observedFrames as number, droppedFrames: p.droppedFrames as number }; break;
    case 'intervention':
      exact(p, ['kind', 'decision', 'confidence', 'latencyMs']);
      if (!['speak', 'abstain', 'suppress'].includes(p.decision as string) || typeof p.confidence !== 'number' || !Number.isFinite(p.confidence) || p.confidence < 0 || p.confidence > 1) fail('INVALID_EVENT', 'Invalid intervention metrics.');
      integer(p.latencyMs, 60_000);
      payload = { kind: p.kind, decision: p.decision as 'speak', confidence: p.confidence, latencyMs: p.latencyMs as number }; break;
    case 'quality':
      exact(p, ['kind', 'observationCount', 'staleCount', 'missingCount']);
      integer(p.observationCount, 100_000_000); integer(p.staleCount, 100_000_000); integer(p.missingCount, 100_000_000);
      payload = { kind: p.kind, observationCount: p.observationCount as number, staleCount: p.staleCount as number, missingCount: p.missingCount as number }; break;
    case 'client_health':
      exact(p, ['kind', 'uptimeMs', 'errorCount', 'queueDepth']);
      integer(p.uptimeMs); integer(p.errorCount, 100_000_000); integer(p.queueDepth, 100_000_000);
      payload = { kind: p.kind, uptimeMs: p.uptimeMs as number, errorCount: p.errorCount as number, queueDepth: p.queueDepth as number }; break;
    default: fail('INVALID_EVENT', 'Unsupported payload kind.');
  }
  return { schemaVersion: 1, eventId: input.eventId as string, sessionId: input.sessionId as string, sequence: input.sequence as number, capturedAtMs: input.capturedAtMs as number, patch: input.patch as string | null, purpose: input.purpose as Purpose, payload };
}
const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const filename = (eventId: string) => `${hash(eventId)}.json`;
const purposeOf = (r: RecordEntry) => r.status === 'pending' ? r.event.purpose : r.purpose;
const idOf = (r: RecordEntry) => r.status === 'pending' ? r.event.eventId : r.eventId;

/** Single local spool. No network. All limits include acknowledged deduplication records.
 * Capacity never evicts telemetry. Callers must surface CAPACITY errors and apply backpressure.
 * A crashed process may leave .operation-lock: fail closed; verify process exit before removing it.
 */
export class TelemetrySpool {
  private options: SpoolOptions;
  private ready = false;
  private tail: Promise<unknown> = Promise.resolve();
  constructor(options: SpoolOptions) {
    for (const name of ['maxBytes', 'maxEventBytes', 'maxEvents'] as const) if (!Number.isSafeInteger(options[name]) || options[name] < 1) fail('INVALID_OPTIONS', 'Limits must be positive integers.');
    if (!options.directory || options.maxBytes < 1024 || options.maxEventBytes > options.maxBytes) fail('INVALID_OPTIONS', 'Invalid directory or byte budget.');
    this.options = { ...options, directory: resolve(options.directory) };
  }
  private async directoryCheck() {
    const info = await fs.lstat(this.options.directory);
    if (!info.isDirectory() || info.isSymbolicLink() || await fs.realpath(this.options.directory) !== this.options.directory) fail('UNSAFE_PATH', 'Spool directory must not use symlinks.');
    if (process.platform !== 'win32' && (info.mode & 0o077) !== 0) fail('UNSAFE_PATH', 'Spool directory must be private to the current user.');
  }
  private serialize<T>(fn: () => Promise<T>, initializing = false): Promise<T> {
    const run = this.tail.then(async () => {
      if (!initializing && !this.ready) fail('NOT_INITIALIZED', 'Initialize the spool first.');
      await this.directoryCheck();
      const lock = join(this.options.directory, '.operation-lock');
      try { await fs.mkdir(lock, { mode: 0o700 }); } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') fail('BUSY', 'Spool is locked; verify the owner has exited before crash recovery.');
        throw error;
      }
      try { return await fn(); } finally { await fs.rmdir(lock); }
    });
    this.tail = run.catch(() => undefined);
    return run;
  }
  private async syncDirectory() { const f = await fs.open(this.options.directory, constants.O_RDONLY); try { await f.sync(); } finally { await f.close(); } }
  private async inventory(): Promise<{ names: string[]; bytes: number }> {
    const names = await fs.readdir(this.options.directory); let bytes = 0;
    for (const name of names) {
      if (name === '.operation-lock') continue;
      if (name !== 'state.json' && !RECORD.test(name) && !TEMP.test(name)) fail('CORRUPT', 'Unexpected spool entry.');
      const info = await fs.lstat(join(this.options.directory, name));
      if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1) fail('UNSAFE_PATH', 'Spool entries must be ordinary unlinked files.');
      bytes += info.size;
    }
    if (bytes > this.options.maxBytes) fail('CAPACITY', 'Existing spool exceeds configured disk budget.');
    return { names: names.filter(n => n !== '.operation-lock'), bytes };
  }
  private async read(name: string): Promise<unknown> {
    const f = await fs.open(join(this.options.directory, name), constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const s = await f.stat();
      if (!s.isFile() || s.nlink !== 1 || s.size > this.options.maxBytes) fail('CORRUPT', 'Invalid spool record size or type.');
      try { return JSON.parse(await f.readFile('utf8')); } catch { fail('CORRUPT', 'Unreadable spool JSON; no telemetry will be returned.'); }
    } finally { await f.close(); }
  }
  private async atomicWrite(name: string, data: unknown) {
    const body = JSON.stringify(data);
    const current = await this.inventory();
    // Reserve state-replacement space so revocation remains possible even at capacity.
    const reserve = name === 'state.json' ? 0 : (data as RecordEntry).status === 'pending' ? 768 : 256;
    if (current.bytes + Buffer.byteLength(body) + reserve > this.options.maxBytes) fail('CAPACITY', 'Disk budget includes atomic-write space; enqueue rejected.');
    const temp = `write-${randomUUID()}.tmp`;
    const f = await fs.open(join(this.options.directory, temp), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try { await f.writeFile(body); await f.sync(); } catch (error) { await f.close(); await fs.unlink(join(this.options.directory, temp)).catch(() => undefined); throw error; }
    await f.close();
    try { await fs.rename(join(this.options.directory, temp), join(this.options.directory, name)); await this.syncDirectory(); }
    catch (error) { await fs.unlink(join(this.options.directory, temp)).catch(() => undefined); throw error; }
  }
  private async atomicWriteState(state: State) {
    const body = JSON.stringify(state);
    const temp = `write-${randomUUID()}.tmp`;
    const f = await fs.open(join(this.options.directory, temp), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try { await f.writeFile(body); await f.sync(); } catch (error) { await f.close(); await fs.unlink(join(this.options.directory, temp)).catch(() => undefined); throw error; }
    await f.close();
    try { await fs.rename(join(this.options.directory, temp), join(this.options.directory, 'state.json')); await this.syncDirectory(); }
    catch (error) { await fs.unlink(join(this.options.directory, temp)).catch(() => undefined); throw error; }
  }
  private async state(): Promise<State> {
    try { const raw = await this.read('state.json'); exact(raw, ['version', 'consent']); if (raw.version !== 1) fail('CORRUPT', 'Unsupported state.'); return { version: 1, consent: consent(raw.consent) }; }
    catch (error) { if (error instanceof TelemetrySpoolError && error.code === 'UNSAFE_PATH') throw error; fail('CORRUPT', 'Consent state is missing or corrupt; no telemetry will be returned.'); }
  }
  private async records(): Promise<Map<string, RecordEntry>> {
    const { names } = await this.inventory(); const result = new Map<string, RecordEntry>();
    if (names.some(n => TEMP.test(n))) fail('CORRUPT', 'Interrupted write requires initialize recovery.');
    for (const name of names.filter(n => RECORD.test(n))) {
      try {
        const raw = await this.read(name); object(raw);
        let record: RecordEntry;
        if (raw.status === 'pending') {
          exact(raw, ['version', 'status', 'digest', 'event']);
          const event = normalize(raw.event);
          if (Buffer.byteLength(JSON.stringify(event)) > this.options.maxEventBytes || hash(JSON.stringify(event)) !== raw.digest) fail('CORRUPT', 'Event digest mismatch.');
          record = { version: 1, status: 'pending', digest: raw.digest as string, event };
        } else {
          exact(raw, ['version', 'status', 'digest', 'eventId', 'purpose']); id(raw.eventId);
          if (raw.status !== 'acknowledged' || !PURPOSES.includes(raw.purpose as Purpose)) fail('CORRUPT', 'Invalid acknowledgment.');
          record = raw as unknown as RecordEntry;
        }
        if (raw.version !== 1 || typeof raw.digest !== 'string' || !/^[a-f0-9]{64}$/.test(raw.digest) || filename(idOf(record)) !== name) fail('CORRUPT', 'Invalid spool identity.');
        result.set(name, record);
      } catch { fail('CORRUPT', 'Corrupt spool record; no telemetry will be returned.'); }
    }
    if (result.size > this.options.maxEvents) fail('CAPACITY', 'Existing spool exceeds event budget.');
    return result;
  }
  private async purgeDisallowed(records: Map<string, RecordEntry>, c: Consent) {
    const purgedEventIds: string[] = [];
    for (const [name, record] of records) if (!allowed(purposeOf(record), c)) { await fs.unlink(join(this.options.directory, name)); records.delete(name); purgedEventIds.push(idOf(record)); }
    if (purgedEventIds.length) await this.syncDirectory();
    return purgedEventIds;
  }
  async initialize(): Promise<{ recoveredTemporaryFiles: number; purgedEventIds: string[] }> {
    await fs.mkdir(this.options.directory, { recursive: true, mode: 0o700 });
    return this.serialize(async () => {
      this.ready = false;
      const { names } = await this.inventory();
      const temporary = names.filter(n => TEMP.test(n));
      for (const name of temporary) await fs.unlink(join(this.options.directory, name));
      if (temporary.length) await this.syncDirectory();
      if (!names.includes('state.json')) {
        if (names.some(n => RECORD.test(n))) fail('CORRUPT', 'Records exist without consent state.');
        await this.atomicWrite('state.json', { version: 1, consent: NONE });
      }
      const s = await this.state(); const r = await this.records();
      const purgedEventIds = await this.purgeDisallowed(r, s.consent); this.ready = true;
      return { recoveredTemporaryFiles: temporary.length, purgedEventIds };
    }, true);
  }
  /** Only an explicit consent-setting action may grant collection permission. */
  async setConsent(input: Consent): Promise<{ purgedEventIds: string[] }> {
    const requested = consent(input);
    return this.serialize(async () => {
      const current = await this.state();
      const restrictive: Consent = {
        globalTraining: current.consent.globalTraining && requested.globalTraining,
        personalTraining: current.consent.personalTraining && requested.personalTraining,
        diagnostics: current.consent.diagnostics && requested.diagnostics,
      };
      // Persist withdrawals before inspecting records, even if a corrupt record prevents purge.
      if (JSON.stringify(restrictive) !== JSON.stringify(current.consent)) {
        await this.atomicWriteState({ version: 1, consent: restrictive });
      }
      const records = await this.records();
      // Complete any interrupted withdrawal before granting purposes again.
      const purgedEventIds = await this.purgeDisallowed(records, restrictive);
      if (JSON.stringify(requested) !== JSON.stringify(restrictive)) {
        await this.atomicWrite('state.json', { version: 1, consent: requested });
      }
      return { purgedEventIds };
    });
  }
  async enqueue(input: TelemetryEvent): Promise<{ status: 'accepted' | 'duplicate' | 'acknowledged'; purgedEventIds: string[] }> {
    if (arguments.length !== 1) fail('INVALID_ARGUMENTS', 'enqueue accepts only an event; change consent explicitly with setConsent.');
    // Clone and validate before queuing to prevent callers mutating content during awaits.
    const event = normalize(input);
    if (Buffer.byteLength(JSON.stringify(event)) > this.options.maxEventBytes) fail('EVENT_TOO_LARGE', 'Event exceeds configured size.');
    return this.serialize(async () => {
      const s = await this.state(); const records = await this.records();
      const purgedEventIds = await this.purgeDisallowed(records, s.consent);
      if (!allowed(event.purpose, s.consent)) fail('CONSENT_REQUIRED', 'This telemetry purpose is not consented.');
      const name = filename(event.eventId); const digest = hash(JSON.stringify(event)); const existing = records.get(name);
      if (existing) {
        if (existing.digest !== digest) fail('CONFLICT', 'Event identifier already exists with different content.');
        return { status: existing.status === 'pending' ? 'duplicate' : 'acknowledged', purgedEventIds };
      }
      if (records.size >= this.options.maxEvents) fail('CAPACITY', 'Event budget exhausted; acknowledged identifiers count toward retention.');
      await this.atomicWrite(name, { version: 1, status: 'pending', digest, event });
      return { status: 'accepted', purgedEventIds };
    });
  }
  async pending(limit: number): Promise<TelemetryEvent[]> {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > this.options.maxEvents) fail('INVALID_LIMIT', 'Invalid batch limit.');
    return this.serialize(async () => {
      const s = await this.state(); const records = await this.records(); await this.purgeDisallowed(records, s.consent);
      return [...records.values()].flatMap(r => r.status === 'pending' ? [r.event] : []).sort((a, b) => a.capturedAtMs - b.capturedAtMs || a.sequence - b.sequence || a.eventId.localeCompare(b.eventId)).slice(0, limit);
    });
  }
  async acknowledge(ids: string[]): Promise<{ acknowledged: string[] }> {
    if (!Array.isArray(ids) || ids.length > this.options.maxEvents) fail('INVALID_EVENT', 'Invalid acknowledgment batch.');
    const requested = [...new Set(ids)]; requested.forEach(id);
    return this.serialize(async () => {
      const s = await this.state(); const records = await this.records(); await this.purgeDisallowed(records, s.consent); const acknowledged: string[] = [];
      for (const eventId of requested) {
        const r = records.get(filename(eventId)); if (!r) continue;
        if (r.status === 'pending') await this.atomicWrite(filename(eventId), { version: 1, status: 'acknowledged', digest: r.digest, eventId, purpose: r.event.purpose });
        acknowledged.push(eventId);
      }
      return { acknowledged };
    });
  }
  async revokeConsent(): Promise<{ removedRecords: number }> {
    return this.serialize(async () => {
      // Commit denial first, even if records are corrupt. A crash cannot re-enable uploads.
      await this.atomicWriteState({ version: 1, consent: NONE });
      const names = await fs.readdir(this.options.directory);
      const records = names.filter(n => RECORD.test(n) || TEMP.test(n));
      for (const name of records) {
        const info = await fs.lstat(join(this.options.directory, name));
        if (info.isFile() && !info.isSymbolicLink() && info.nlink === 1) await fs.unlink(join(this.options.directory, name));
      }
      if (records.length) await this.syncDirectory();
      return { removedRecords: records.length };
    });
  }
}
