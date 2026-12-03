import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createAccountReader } from '../../../packages/account/src/supabase.ts';
import { runAccountCoach, AccountCoachError } from './account-session.ts';
import { openAccountControl } from './account-control.ts';
import { BridgeError } from './bridge.ts';

// Developer parent-pipe entry point. Credentials never use argv, environment,
// files or output. A future desktop login broker owns this pipe and token storage.
const controller = new AbortController();
const stop = () => controller.abort();
process.once('SIGINT', stop); process.once('SIGTERM', stop); process.stdout.on('error', stop);
let control: Awaited<ReturnType<typeof openAccountControl>> | undefined;
try {
  if (process.stdin.isTTY) throw new Error('parent_pipe_required');
  const args = process.argv.slice(2); const seen = new Set<string>();
  let consent = false; let samples: number | undefined; let replayFile: string | undefined;
  let executable = fileURLToPath(new URL(`../../windows-host/target/release/league-jarvis-host${process.platform === 'win32' ? '.exe' : ''}`, import.meta.url));
  while (args.length) {
    const option = args.shift()!;
    if (seen.has(option)) throw new Error(); seen.add(option);
    if (option === '--consent-local-processing') consent = true;
    else if (['--host', '--replay', '--samples'].includes(option)) {
      const value = args.shift(); if (!value || value.startsWith('--')) throw new Error();
      if (option === '--host') executable = resolve(value);
      else if (option === '--replay') replayFile = resolve(value);
      else { if (!/^\d{1,4}$/u.test(value)) throw new Error(); samples = Number(value); }
    } else throw new Error();
  }
  if (!consent || (samples !== undefined && (samples < 1 || samples > 3600 || replayFile))
    || (!replayFile && process.platform !== 'win32')) throw new Error();
  const readAccount = createAccountReader({ url: process.env.LJ_SUPABASE_URL ?? '',
    publishableKey: process.env.LJ_SUPABASE_PUBLISHABLE_KEY ?? '' });
  control = await openAccountControl(process.stdin, controller.signal);
  const report = await runAccountCoach({ executable, origin: replayFile ? 'replay' : 'live', replayFile, samples,
    readAccount, getAccessToken: control.getAccessToken, sessionSignal: control.sessionSignal,
    localProcessingGranted: consent, localConsentSignal: control.localConsentSignal, signal: controller.signal,
    onFrame: frame => {
      if (process.stdout.writableLength > 65536 || process.stdout.destroyed) throw new BridgeError('output_unavailable');
      process.stdout.write(JSON.stringify({ kind: 'shadow_decision', ...frame }) + '\n');
    } });
  process.stdout.write(JSON.stringify({ kind: 'session_complete', ...report }) + '\n');
} catch (error) {
  // Only errors created by reviewed internal orchestration/native code may be shown.
  const code = error instanceof AccountCoachError || error instanceof BridgeError ? error.code : 'account_coach_failed';
  process.stderr.write(JSON.stringify({ status: 'stopped', error: code, speak: false, cloudUpload: false }) + '\n');
  process.exitCode = 1;
} finally {
  control?.close(); process.stdin.destroy();
  process.removeListener('SIGINT', stop); process.removeListener('SIGTERM', stop);
}
