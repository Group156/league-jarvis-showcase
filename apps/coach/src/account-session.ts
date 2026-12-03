import type { AccountSnapshot } from '../../../packages/account/src/supabase.ts';
import { startAccountLease } from '../../../packages/account/src/lease.ts';
import { BridgeError, runNativeCoach, type NativeCoachOptions } from './bridge.ts';

export class AccountCoachError extends Error {
  readonly code: string;
  constructor(code: string) { super(code); this.name = 'AccountCoachError'; this.code = code; }
}
export type AccountCoachOptions = Omit<NativeCoachOptions, 'signal' | 'consentLocalProcessing' | 'assertActive'> & {
  readAccount: (token: string, signal?: AbortSignal) => Promise<AccountSnapshot>;
  getAccessToken: (signal: AbortSignal) => Promise<string>;
  sessionSignal: AbortSignal;
  localProcessingGranted: boolean;
  localConsentSignal: AbortSignal;
  signal?: AbortSignal;
  /** Additional synchronous desktop credential guard, run before capture and every state. */
  assertSessionCurrent?: () => void;
};

/** Identity/local consent gate, not paid entitlement or cloud-purpose authorization.
 * No native process starts until Auth + RLS verification succeeds. Stop is terminal;
 * later token/consent changes require a new launch. The research runner stays silent.
 */
export async function runAccountCoach(options: AccountCoachOptions, dependencies: {
  runNative?: typeof runNativeCoach;
} = {}) {
  const checkLocal = () => {
    if (options.localProcessingGranted !== true) throw new AccountCoachError('local_processing_required');
    if (options.signal?.aborted) throw new AccountCoachError('stopped');
    if (options.sessionSignal.aborted) throw new AccountCoachError('signed_out');
    if (options.localConsentSignal.aborted) throw new AccountCoachError('local_processing_revoked');
    options.assertSessionCurrent?.();
  };
  checkLocal();
  const stopSignals = [options.sessionSignal, options.localConsentSignal];
  if (options.signal) stopSignals.push(options.signal);
  const launchSignal = AbortSignal.any(stopSignals);
  let lease: Awaited<ReturnType<typeof startAccountLease>> | undefined;
  const assertActive = () => { checkLocal(); lease!.assertCurrent(); };
  try {
    lease = await startAccountLease({ readAccount: options.readAccount, getAccessToken: options.getAccessToken,
      sessionSignal: launchSignal });
    assertActive();
    const report = await (dependencies.runNative ?? runNativeCoach)({
      executable: options.executable, origin: options.origin, replayFile: options.replayFile,
      samples: options.samples, consentLocalProcessing: true,
      signal: AbortSignal.any([launchSignal, lease.signal]), assertActive,
      onFrame: frame => { assertActive(); options.onFrame?.(frame); },
    });
    assertActive();
    return { ...report, accountVerified: true };
  } catch (error) {
    // An unconfirmed native stop must remain visible even when sign-out triggered it.
    if (error instanceof BridgeError && error.code === 'host_stop_unconfirmed') throw error;
    checkLocal();
    let failure = error;
    if (lease?.signal.aborted) {
      try { lease.assertCurrent(); } catch (leaseError) { failure = leaseError; }
    }
    if (failure instanceof BridgeError) throw failure;
    const allowed = ['account_unavailable', 'account_changed', 'account_expired', 'signed_out', 'closed'];
    const code = failure && typeof failure === 'object' && 'code' in failure && allowed.includes(String(failure.code))
      ? String(failure.code) : 'account_unavailable';
    throw new AccountCoachError(code);
  } finally { lease?.close(); }
}
