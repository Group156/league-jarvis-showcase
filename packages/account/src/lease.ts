import { performance } from 'node:perf_hooks';
import type { AccountSnapshot } from './supabase.ts';

const VERIFY_MS = 8000;
const REFRESH_MS = 30_000;
const LEASE_MS = 60_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
type LeaseCode = 'account_unavailable' | 'account_changed' | 'account_expired' | 'signed_out' | 'closed';
export class AccountLeaseError extends Error {
  readonly code: LeaseCode;
  constructor(code: LeaseCode) { super(code); this.name = 'AccountLeaseError'; this.code = code; }
}

export type AccountLease = { signal: AbortSignal; assertCurrent(): void; close(): void };

/** A short identity lease, NOT a consent, entitlement, or cloud-training grant.
 * The caller separately obtains local processing consent. Auth verification does
 * not promise immediate remote logout/revocation: providers may accept an access
 * token until it expires. Local session cancellation always closes this lease.
 * Only the verified subject is retained, never the profile or optional consents.
 */
export async function startAccountLease(options: {
  readAccount: (token: string, signal?: AbortSignal) => Promise<AccountSnapshot>;
  getAccessToken: (signal: AbortSignal) => Promise<string>;
  sessionSignal: AbortSignal;
  now?: () => number;
}): Promise<AccountLease> {
  const now = options.now ?? (() => performance.now());
  const controller = new AbortController();
  let previous = -Infinity;
  let expiresAt = Infinity;
  let verificationDeadline = Infinity;
  let subject: string | undefined;
  let refreshTimer: ReturnType<typeof setTimeout> | undefined;
  let expiryTimer: ReturnType<typeof setTimeout> | undefined;
  let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
  const signedOut = () => invalidate('signed_out');

  function invalidate(code: LeaseCode): void {
    if (controller.signal.aborted) return;
    clearTimeout(refreshTimer); clearTimeout(expiryTimer); clearTimeout(deadlineTimer);
    options.sessionSignal.removeEventListener('abort', signedOut);
    subject = undefined;
    controller.abort(new AccountLeaseError(code));
  }
  function clock(): number {
    if (controller.signal.aborted) throw controller.signal.reason;
    let value: number;
    try { value = now(); } catch { invalidate('account_expired'); throw controller.signal.reason; }
    if (!Number.isFinite(value) || value < 0 || value < previous) {
      invalidate('account_expired'); throw controller.signal.reason;
    }
    previous = value;
    return value;
  }
  function assertCurrent(): void {
    const time = clock();
    if (time >= expiresAt) invalidate('account_expired');
    else if (time >= verificationDeadline) invalidate('account_unavailable');
    if (controller.signal.aborted) throw controller.signal.reason;
  }
  // The cancellation boundary bounds even injected providers that ignore abort.
  function bounded<T>(operation: Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const abort = () => { cleanup(); reject(controller.signal.reason); };
      const cleanup = () => controller.signal.removeEventListener('abort', abort);
      operation.then(value => { cleanup(); resolve(value); }, error => { cleanup(); reject(error); });
      if (controller.signal.aborted) { abort(); return; }
      controller.signal.addEventListener('abort', abort, { once: true });
    });
  }
  async function verify(): Promise<void> {
    try {
      assertCurrent();
      const startedAt = clock();
      verificationDeadline = startedAt + VERIFY_MS;
      deadlineTimer = setTimeout(() => invalidate('account_unavailable'), VERIFY_MS);
      let token: string | undefined = await bounded(options.getAccessToken(controller.signal));
      assertCurrent();
      if (typeof token !== 'string' || token.length === 0 || token.length > 8192) throw new Error();
      const pending = options.readAccount(token, controller.signal);
      token = undefined;
      const verifiedUserId = (await bounded(pending))?.userId;
      assertCurrent();
      if (typeof verifiedUserId !== 'string' || !UUID.test(verifiedUserId)) throw new Error();
      if (subject !== undefined && subject !== verifiedUserId) {
        invalidate('account_changed'); throw controller.signal.reason;
      }
      subject = verifiedUserId;
      clearTimeout(deadlineTimer);
      verificationDeadline = Infinity;
      expiresAt = startedAt + LEASE_MS;
      clearTimeout(expiryTimer);
      const finishedAt = clock();
      expiryTimer = setTimeout(() => invalidate('account_expired'), expiresAt - finishedAt);
      // Scheduled only after completion; refresh operations can never overlap.
      refreshTimer = setTimeout(() => { void verify().catch(() => {}); }, startedAt + REFRESH_MS - finishedAt);
    } catch {
      invalidate('account_unavailable');
      throw controller.signal.reason;
    }
  }
  if (options.sessionSignal.aborted) invalidate('signed_out');
  else options.sessionSignal.addEventListener('abort', signedOut, { once: true });
  await verify();
  return { signal: controller.signal, assertCurrent, close: () => invalidate('closed') };
}
