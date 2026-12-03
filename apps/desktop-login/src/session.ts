import { performance } from 'node:perf_hooks';
import type { createPkceAuth } from '../../../packages/account/src/pkce.ts';
import { runAccountCoach, type AccountCoachOptions } from '../../coach/src/account-session.ts';
import { startDesktopLogin, DesktopLoginError } from './server.ts';

type Options = Omit<AccountCoachOptions, 'getAccessToken' | 'sessionSignal' | 'signal'> & {
  auth: ReturnType<typeof createPkceAuth>;
  signal: AbortSignal;
  onLoginUrl: (url: string) => void;
};
/** Memory-only development login. No refresh, credential persistence or entitlement claim. */
export async function runDesktopSession(options: Options) {
  if (!options.localProcessingGranted || options.localConsentSignal.aborted || options.signal.aborted) throw new DesktopLoginError();
  const session = new AbortController();
  const signal = AbortSignal.any([options.signal, options.localConsentSignal, session.signal]);
  let token = ''; let expires = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let broker: Awaited<ReturnType<typeof startDesktopLogin>> | undefined;
  const clear = () => { token = ''; session.abort(); };
  signal.addEventListener('abort', clear, { once: true });
  try {
    broker = await startDesktopLogin({ auth: options.auth, signal });
    broker.signal.addEventListener('abort', clear, { once: true });
    options.onLoginUrl(broker.url);
    const credentials = await broker.result;
    if (signal.aborted) throw new DesktopLoginError();
    token = credentials.accessToken; expires = credentials.expiresAtMonotonicMs;
    const remaining = expires - performance.now();
    if (remaining <= 0) throw new DesktopLoginError();
    timer = setTimeout(clear, remaining);
    const assertCurrent = () => {
      if (signal.aborted || performance.now() >= expires || !token) { clear(); throw new DesktopLoginError(); }
    };
    return await runAccountCoach({ executable: options.executable, origin: options.origin,
      replayFile: options.replayFile, samples: options.samples, readAccount: options.readAccount,
      localProcessingGranted: true, localConsentSignal: options.localConsentSignal, signal,
      sessionSignal: session.signal, assertSessionCurrent: assertCurrent, getAccessToken: async () => {
        assertCurrent(); return token;
      }, onFrame: frame => {
        // Check monotonic expiry synchronously as well as via the timer.
        assertCurrent(); options.onFrame?.(frame);
      } });
  } finally {
    // Native supervision has completed before this scope releases the credential.
    token = ''; session.abort(); broker?.close(); clearTimeout(timer);
    signal.removeEventListener('abort', clear);
  }
}
