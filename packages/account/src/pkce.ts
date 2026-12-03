const BODY_LIMIT = 64 * 1024;
const DEADLINE_MS = 8000;
const TOKEN = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/u;

/** Provider messages and credentials must never escape through error text or causes. */
export class PkceError extends Error {
  readonly code = 'auth_unavailable';
  constructor() { super('Authentication unavailable'); this.name = 'PkceError'; }
}
const unavailable = () => new PkceError();
function validToken(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 8192 && TOKEN.test(value);
}
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw unavailable();
  return value as Record<string, unknown>;
}
function abortable<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(unavailable());
    if (signal.aborted) { void operation.catch(() => {}); reject(unavailable()); return; }
    signal.addEventListener('abort', abort, { once: true });
    operation.then(value => {
      signal.removeEventListener('abort', abort); resolve(value);
    }, error => { signal.removeEventListener('abort', abort); reject(error); });
  });
}
function discard(response: Response): void { void response.body?.cancel().catch(() => {}); }
async function boundedJson(response: Response, signal: AbortSignal): Promise<Record<string, unknown>> {
  const contentType = response.headers.get('content-type');
  const length = response.headers.get('content-length');
  if (!contentType || !/^application\/json(?:\s*;|$)/iu.test(contentType)
    || (length !== null && (!/^\d+$/u.test(length) || Number(length) > BODY_LIMIT)) || !response.body) {
    discard(response); throw unavailable();
  }
  const reader = response.body.getReader();
  // A single allocation bounds overhead even for adversarial one-byte chunks.
  const bytes = new Uint8Array(BODY_LIMIT);
  let used = 0;
  try {
    while (true) {
      const result = await abortable(reader.read(), signal);
      if (result.done) break;
      if (result.value.byteLength === 0 || result.value.byteLength > BODY_LIMIT - used) throw unavailable();
      bytes.set(result.value, used); used += result.value.byteLength;
    }
    return object(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, used))));
  } catch {
    void reader.cancel().catch(() => {});
    throw unavailable();
  } finally { reader.releaseLock(); }
}
function validateRedirect(value: unknown): asserts value is string {
  if (typeof value !== 'string') throw unavailable();
  const match = /^http:\/\/127\.0\.0\.1:([1-9][0-9]{0,4})\/auth\/callback\?state=[A-Za-z0-9_-]{43}$/u.exec(value);
  if (!match || Number(match[1]) > 65535) throw unavailable();
}

/** Fixed-origin, public-key-only PKCE transport. No retries, refresh-token retention or storage.
 * Token syntax is not authorization: the account reader verifies Auth before capture starts.
 */
export function createPkceAuth(config: { url: string; publishableKey: string; fetchImpl?: typeof fetch }) {
  if (typeof config.url !== 'string' || !/^https:\/\/[a-z0-9]{20}\.supabase\.co\/?$/u.test(config.url)
    || typeof config.publishableKey !== 'string' || !/^sb_publishable_[A-Za-z0-9_-]{16,256}$/u.test(config.publishableKey)) throw unavailable();
  const origin = new URL(config.url).origin;
  const publishableKey = config.publishableKey;
  const fetchImpl = config.fetchImpl ?? fetch;
  async function post(path: string, body: unknown, token: string | undefined, signal?: AbortSignal): Promise<Record<string, unknown> | undefined> {
    if (signal?.aborted) throw unavailable();
    const controller = new AbortController();
    const abort = () => controller.abort();
    signal?.addEventListener('abort', abort, { once: true });
    const timer = setTimeout(abort, DEADLINE_MS);
    try {
      const headers: Record<string, string> = { apikey: publishableKey, Accept: 'application/json' };
      if (body !== undefined) headers['Content-Type'] = 'application/json';
      if (token !== undefined) headers.Authorization = `Bearer ${token}`;
      const pending = fetchImpl(`${origin}${path}`, {
        method: 'POST', headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        redirect: 'error', credentials: 'omit', cache: 'no-store', signal: controller.signal,
      });
      // A transport ignoring abort may eventually return: cancel its body as well.
      void pending.then(response => { if (controller.signal.aborted) discard(response); }, () => {});
      const response = await abortable(pending, controller.signal);
      if (response.redirected || response.status !== (token === undefined ? 200 : 204)) {
        discard(response); throw unavailable();
      }
      if (token !== undefined) { discard(response); return; }
      const result = await boundedJson(response, controller.signal);
      if (controller.signal.aborted) throw unavailable();
      return result;
    } catch { throw unavailable(); }
    finally { clearTimeout(timer); signal?.removeEventListener('abort', abort); controller.abort(); }
  }
  return {
    async requestEmail(input: { email: string; redirectTo: string; challenge: string }, signal?: AbortSignal): Promise<void> {
      if (!input || typeof input.email !== 'string' || input.email.length > 256
        || !/^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?\.[A-Za-z]{2,63}$/u.test(input.email)
        || typeof input.challenge !== 'string' || !/^[A-Za-z0-9_-]{43}$/u.test(input.challenge)) throw unavailable();
      validateRedirect(input.redirectTo);
      await post(`/auth/v1/otp?redirect_to=${encodeURIComponent(input.redirectTo)}`, {
        email: input.email, create_user: false, code_challenge: input.challenge, code_challenge_method: 's256',
      }, undefined, signal);
    },
    async exchange(input: { authCode: string; verifier: string }, signal?: AbortSignal): Promise<{ accessToken: string; expiresInSeconds: number }> {
      if (!input || typeof input.authCode !== 'string' || !/^[A-Za-z0-9_-]{1,2048}$/u.test(input.authCode)
        || typeof input.verifier !== 'string' || !/^[A-Za-z0-9._~-]{43,128}$/u.test(input.verifier)) throw unavailable();
      const result = object(await post('/auth/v1/token?grant_type=pkce', {
        auth_code: input.authCode, code_verifier: input.verifier,
      }, undefined, signal));
      if (!validToken(result.access_token) || result.token_type !== 'bearer'
        || typeof result.expires_in !== 'number' || !Number.isSafeInteger(result.expires_in)
        || result.expires_in < 1 || result.expires_in > 86400) throw unavailable();
      return { accessToken: result.access_token, expiresInSeconds: result.expires_in };
    },
    async signOut(accessToken: string, signal?: AbortSignal): Promise<void> {
      if (!validToken(accessToken)) throw unavailable();
      await post('/auth/v1/logout?scope=local', undefined, accessToken, signal);
    },
  };
}
