import { CONSENT_PURPOSES, isConsentPurpose, type ConsentPurpose } from '../../consent/src/consent.ts';

const BODY_LIMIT = 64 * 1024;
const DEADLINE_MS = 8000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const VERSION = /^[A-Za-z0-9._-]{1,64}$/u;
const PROFILE_FIELDS = 'id,display_name,region,timezone,onboarding_completed_at,created_at,updated_at';
const CONSENT_FIELDS = 'user_id,purpose,granted,revision,consent_version,recorded_at,revoked_at';

export class AccountError extends Error {
  readonly code: 'unauthorized' | 'account_unavailable';
  readonly status: 401 | 503;
  constructor(status: 401 | 503) {
    super(status === 401 ? 'Authentication required' : 'Account unavailable');
    this.name = 'AccountError';
    this.status = status;
    this.code = status === 401 ? 'unauthorized' : 'account_unavailable';
  }
}

export type AccountSnapshot = {
  schemaVersion: 1;
  userId: string;
  profile: {
    displayName: string | null; region: string | null; timezone: string | null;
    onboardingCompletedAt: string | null; createdAt: string; updatedAt: string;
  };
  consents: {
    purpose: ConsentPurpose; granted: boolean; revision: number; version: string;
    recordedAt: string; revokedAt: string | null;
  }[];
};

const unavailable = () => new AccountError(503);
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw unavailable();
  return value as Record<string, unknown>;
}
function uuid(value: unknown): string {
  if (typeof value !== 'string' || !UUID.test(value)) throw unavailable();
  return value;
}
function textOrNull(value: unknown, maxLength: number): string | null {
  if (value === null) return null;
  if (typeof value !== 'string' || [...value].length < 1 || [...value].length > maxLength) throw unavailable();
  return value;
}
function timestamp(value: unknown): string {
  if (typeof value !== 'string' || value.length > 40) throw unavailable();
  const parts = /^(\d{4})-(\d{2})-(\d{2})T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/u.exec(value);
  if (!parts || !Number.isFinite(Date.parse(value))) throw unavailable();
  const year = Number(parts[1]); const month = Number(parts[2]); const day = Number(parts[3]);
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (month < 1 || month > 12 || day < 1 || day > days[month - 1]) throw unavailable();
  return value;
}
function timestampOrNull(value: unknown): string | null { return value === null ? null : timestamp(value); }

/** A shared cancellation boundary also bounds injected transports which ignore AbortSignal. */
function abortable<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(unavailable());
    if (signal.aborted) { operation.catch(() => {}); reject(unavailable()); return; }
    signal.addEventListener('abort', abort, { once: true });
    operation.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

async function boundedJson(response: Response, signal: AbortSignal): Promise<unknown> {
  const contentType = response.headers.get('content-type');
  const length = response.headers.get('content-length');
  if (!contentType || !/^application\/json(?:\s*;|$)/iu.test(contentType)
    || (length !== null && (!/^\d+$/u.test(length) || Number(length) > BODY_LIMIT))) {
    void response.body?.cancel().catch(() => {});
    throw unavailable();
  }
  if (!response.body) throw unavailable();
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    while (true) {
      const { done, value } = await abortable(reader.read(), signal);
      if (done) break;
      bytes += value.byteLength;
      if (bytes > BODY_LIMIT) throw unavailable();
      chunks.push(value);
    }
    const body = new Uint8Array(bytes);
    let offset = 0;
    for (const chunk of chunks) { body.set(chunk, offset); offset += chunk.byteLength; }
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body));
  } catch {
    void reader.cancel().catch(() => {});
    throw unavailable();
  } finally { reader.releaseLock(); }
}

function snapshot(userId: string, rawProfiles: unknown, rawConsents: unknown): AccountSnapshot {
  if (!Array.isArray(rawProfiles) || rawProfiles.length !== 1 || !Array.isArray(rawConsents)
    || rawConsents.length > CONSENT_PURPOSES.length) throw unavailable();
  const profile = object(rawProfiles[0]);
  if (uuid(profile.id) !== userId) throw unavailable();
  const displayName = textOrNull(profile.display_name, 64);
  const region = textOrNull(profile.region, 32);
  if (region !== null && !/^[a-zA-Z0-9_-]{1,32}$/u.test(region)) throw unavailable();
  const timezone = textOrNull(profile.timezone, 64);
  const onboardingCompletedAt = timestampOrNull(profile.onboarding_completed_at);
  const createdAt = timestamp(profile.created_at);
  const updatedAt = timestamp(profile.updated_at);
  if (Date.parse(updatedAt) < Date.parse(createdAt)) throw unavailable();
  const seen = new Set<ConsentPurpose>();
  const consents = rawConsents.map(raw => {
    const row = object(raw);
    if (uuid(row.user_id) !== userId || !isConsentPurpose(row.purpose) || seen.has(row.purpose)
      || typeof row.granted !== 'boolean' || typeof row.revision !== 'number'
      || !Number.isSafeInteger(row.revision) || row.revision < 1
      || typeof row.consent_version !== 'string' || !VERSION.test(row.consent_version)) throw unavailable();
    seen.add(row.purpose);
    const recordedAt = timestamp(row.recorded_at);
    const revokedAt = timestampOrNull(row.revoked_at);
    if (row.granted !== (revokedAt === null)
      || (revokedAt !== null && Date.parse(revokedAt) < Date.parse(recordedAt))) throw unavailable();
    return {
      purpose: row.purpose, granted: row.granted, revision: row.revision,
      version: row.consent_version, recordedAt, revokedAt,
    };
  });
  consents.sort((a, b) => CONSENT_PURPOSES.indexOf(a.purpose) - CONSENT_PURPOSES.indexOf(b.purpose));
  return { schemaVersion: 1, userId, profile: { displayName, region, timezone, onboardingCompletedAt, createdAt, updatedAt }, consents };
}

/** Read-only, per-request Auth verification followed by user-token RLS reads.
 * No decoded claims, user_metadata, elevated credential, retry, or result cache.
 */
export function createAccountReader(config: { url: string; publishableKey: string; fetchImpl?: typeof fetch }) {
  if (typeof config.url !== 'string' || !/^https:\/\/[a-z0-9]{20}\.supabase\.co\/?$/u.test(config.url)
    || typeof config.publishableKey !== 'string' || !/^sb_publishable_[A-Za-z0-9_-]{16,256}$/u.test(config.publishableKey)) throw unavailable();
  const origin = new URL(config.url).origin;
  const publishableKey = config.publishableKey;
  const fetchImpl = config.fetchImpl ?? fetch;
  return async function readAccount(bearerToken: string, signal?: AbortSignal): Promise<AccountSnapshot> {
    if (typeof bearerToken !== 'string' || bearerToken.length > 8192
      || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/u.test(bearerToken)) throw new AccountError(401);
    const controller = new AbortController();
    const abort = () => controller.abort();
    if (signal?.aborted) throw unavailable();
    signal?.addEventListener('abort', abort, { once: true });
    const timer = setTimeout(abort, DEADLINE_MS);
    async function get(path: string): Promise<unknown> {
      if (controller.signal.aborted) throw unavailable();
      const response = await abortable(fetchImpl(`${origin}${path}`, {
        method: 'GET', headers: { apikey: publishableKey, Authorization: `Bearer ${bearerToken}`, Accept: 'application/json' },
        redirect: 'error', cache: 'no-store', credentials: 'omit', signal: controller.signal,
      }), controller.signal);
      if (response.redirected || response.status !== 200) {
        void response.body?.cancel().catch(() => {});
        throw new AccountError(response.status === 401 || response.status === 403 ? 401 : 503);
      }
      return boundedJson(response, controller.signal);
    }
    try {
      const user = object(await get('/auth/v1/user'));
      const userId = uuid(user.id);
      const [profiles, consents] = await Promise.all([
        get(`/rest/v1/profiles?select=${PROFILE_FIELDS}&id=eq.${userId}&limit=1`),
        get(`/rest/v1/privacy_consents?select=${CONSENT_FIELDS}&user_id=eq.${userId}&limit=8`),
      ]);
      if (controller.signal.aborted) throw unavailable();
      return snapshot(userId, profiles, consents);
    } catch (error) {
      if (error instanceof AccountError) throw error;
      throw unavailable();
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      controller.abort();
    }
  };
}
