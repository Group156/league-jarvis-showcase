/** Credentials arrive only on an inherited parent pipe. Nothing is persisted or logged.
 * JWT syntax is checked here; authenticity is checked by the account reader.
 */
const MAX_LINE_BYTES = 9 * 1024;
const MAX_STREAM_BYTES = 16 * 1024;
const FIRST_CREDENTIAL_DEADLINE_MS = 10_000;
const unavailable = () => new Error('account_control_unavailable');

type AccountControl = {
  sessionSignal: AbortSignal;
  localConsentSignal: AbortSignal;
  getAccessToken(signal: AbortSignal): Promise<string>;
  close(): void;
};

/** This is a single-credential launch. Rotation requires a new channel/session.
 * Clearing our token reference cannot erase immutable strings held by callers.
 * Callers must check both signals before launch and bind their work to them.
 */
export async function openAccountControl(source: AsyncIterable<Uint8Array>, externalSignal: AbortSignal): Promise<AccountControl> {
  const session = new AbortController();
  const localConsent = new AbortController();
  const channel = new AbortController();
  let token: string | null = null;
  let closed = false;
  let bytes = 0;
  let messages = 0;
  let lineBytes = 0;
  const buffer = Buffer.alloc(MAX_LINE_BYTES - 1);
  let iterator: AsyncIterator<Uint8Array> | undefined;
  let firstTimer: ReturnType<typeof setTimeout> | undefined;
  let resolveReady!: (control: AccountControl) => void;
  let rejectReady!: (error: Error) => void;
  const ready = new Promise<AccountControl>((resolve, reject) => { resolveReady = resolve; rejectReady = reject; });

  function invalidate(localOnly = false) {
    if (closed) return;
    closed = true;
    token = null;
    buffer.fill(0);
    clearTimeout(firstTimer);
    externalSignal.removeEventListener('abort', externalAbort);
    // Publish revocation synchronously, before any queued frame callback can run.
    localConsent.abort();
    if (!localOnly) session.abort();
    channel.abort();
    rejectReady(unavailable());
    // An iterator may ignore cancellation/return; cleanup cannot block revocation.
    try { void Promise.resolve(iterator?.return?.()).catch(() => {}); } catch { /* fixed public error only */ }
  }
  function externalAbort() { invalidate(); }
  const control: AccountControl = {
    sessionSignal: session.signal,
    localConsentSignal: localConsent.signal,
    async getAccessToken(signal) {
      // Recheck after yielding so queued revocation wins over token delivery.
      await Promise.resolve();
      if (closed || signal.aborted || externalSignal.aborted || token === null) throw unavailable();
      return token;
    },
    close() { invalidate(); },
  };

  function parseLine() {
    if (closed || lineBytes === 0 || messages >= 2) throw unavailable();
    let value: unknown;
    try { value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, lineBytes))); }
    catch { throw unavailable(); }
    buffer.fill(0, 0, lineBytes);
    lineBytes = 0;
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw unavailable();
    const message = value as Record<string, unknown>;
    if (!Object.hasOwn(message, 'schemaVersion') || message.schemaVersion !== 1) throw unavailable();
    const keys = Object.keys(message);
    if (messages === 0) {
      if (keys.length !== 3 || !Object.hasOwn(message, 'kind') || !Object.hasOwn(message, 'accessToken')
        || message.kind !== 'credentials' || typeof message.accessToken !== 'string'
        || message.accessToken.length > 8192
        || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/u.test(message.accessToken)) throw unavailable();
      token = message.accessToken;
      messages += 1;
      clearTimeout(firstTimer);
      resolveReady(control);
      return;
    }
    if (keys.length !== 2 || !Object.hasOwn(message, 'kind')) throw unavailable();
    messages += 1;
    if (message.kind === 'sign_out') invalidate();
    else if (message.kind === 'revoke_local_processing') invalidate(true);
    else throw unavailable();
  }

  function next(): Promise<IteratorResult<Uint8Array>> {
    return new Promise((resolve, reject) => {
      const stop = () => reject(unavailable());
      if (channel.signal.aborted) { stop(); return; }
      channel.signal.addEventListener('abort', stop, { once: true });
      // A custom iterator may throw synchronously or reject with secret-bearing text.
      const operation = Promise.resolve().then(() => {
        if (channel.signal.aborted) throw unavailable();
        return iterator!.next();
      });
      void operation.then(result => {
        channel.signal.removeEventListener('abort', stop);
        resolve(result);
      }, () => {
        channel.signal.removeEventListener('abort', stop);
        reject(unavailable());
      });
    });
  }

  async function consume() {
    try {
      if (externalSignal.aborted) { invalidate(); return; }
      iterator = source[Symbol.asyncIterator]();
      while (!closed) {
        const result = await next();
        if (closed) break;
        if (result.done) { invalidate(); break; }
        if (!(result.value instanceof Uint8Array)) throw unavailable();
        const chunk = result.value;
        bytes += chunk.length;
        if (bytes > MAX_STREAM_BYTES || chunk.length === 0) throw unavailable();
        let start = 0;
        for (let index = 0; index <= chunk.length && !closed; index += 1) {
          if (index < chunk.length && chunk[index] !== 10) continue;
          const length = index - start;
          if (lineBytes + length >= MAX_LINE_BYTES) throw unavailable();
          buffer.set(chunk.subarray(start, index), lineBytes);
          lineBytes += length;
          if (index < chunk.length) parseLine();
          start = index + 1;
        }
      }
    } catch { invalidate(); }
  }

  externalSignal.addEventListener('abort', externalAbort, { once: true });
  firstTimer = setTimeout(() => invalidate(), FIRST_CREDENTIAL_DEADLINE_MS);
  // consume catches every source/parser error, including errors after ready resolves.
  void consume();
  return await ready;
}
