import { resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { createAccountReader } from '../../../packages/account/src/supabase.ts';
import { createPkceAuth } from '../../../packages/account/src/pkce.ts';
import { runDesktopSession } from './session.ts';
import { AccountCoachError } from '../../coach/src/account-session.ts';
import { BridgeError } from '../../coach/src/bridge.ts';

const controller = new AbortController(); const stop = () => controller.abort();
process.once('SIGINT', stop); process.once('SIGTERM', stop); process.stdout.on('error', stop);
try {
  const args = process.argv.slice(2); const seen = new Set<string>();
  let consent = false; let noOpen = false; let samples: number | undefined; let replayFile: string | undefined;
  let executable = fileURLToPath(new URL(`../../windows-host/target/release/league-jarvis-host${process.platform === 'win32' ? '.exe' : ''}`, import.meta.url));
  while (args.length) {
    const option = args.shift()!; if (seen.has(option)) throw new Error(); seen.add(option);
    if (option === '--consent-local-processing') consent = true;
    else if (option === '--no-open') noOpen = true;
    else if (['--host', '--replay', '--samples'].includes(option)) {
      const value = args.shift(); if (!value || value.startsWith('--')) throw new Error();
      if (option === '--host') executable = resolve(value);
      else if (option === '--replay') replayFile = resolve(value);
      else { if (!/^\d{1,4}$/u.test(value)) throw new Error(); samples = Number(value); }
    } else throw new Error();
  }
  if (!consent || (samples !== undefined && (samples < 1 || samples > 3600 || replayFile))
    || (!replayFile && process.platform !== 'win32') || (!noOpen && process.platform !== 'win32')) throw new Error();
  const config = { url: process.env.LJ_SUPABASE_URL ?? '', publishableKey: process.env.LJ_SUPABASE_PUBLISHABLE_KEY ?? '' };
  const report = await runDesktopSession({ executable, replayFile, origin: replayFile ? 'replay' : 'live', samples,
    auth: createPkceAuth(config), readAccount: createAccountReader(config), signal: controller.signal,
    localProcessingGranted: consent, localConsentSignal: controller.signal,
    onLoginUrl: url => {
      if (noOpen) {
        // Explicit interactive development mode. This is a short-lived launch capability,
        // not an access token; never redirect this terminal output into persistent logs.
        if (!process.stdout.isTTY) throw new Error();
        process.stdout.write(`Open this local sign-in page: ${url}\n`);
      } else {
        const systemRoot = process.env.SystemRoot;
        if (!systemRoot || !/^[A-Za-z]:\\/u.test(systemRoot)) throw new Error();
        const browser = spawn(join(systemRoot, 'explorer.exe'), [url], { shell: false, windowsHide: true,
          stdio: 'ignore', env: { SystemRoot: systemRoot, WINDIR: systemRoot } });
        browser.once('error', stop); browser.unref();
      }
    },
    onFrame: frame => {
      if (process.stdout.destroyed || process.stdout.writableLength > 65536) throw new BridgeError('output_unavailable');
      process.stdout.write(JSON.stringify({ kind: 'shadow_decision', ...frame }) + '\n');
    } });
  process.stdout.write(JSON.stringify({ kind: 'session_complete', ...report }) + '\n');
} catch (error) {
  const code = error instanceof AccountCoachError || error instanceof BridgeError ? error.code : 'desktop_session_unavailable';
  process.stderr.write(JSON.stringify({ status: 'stopped', error: code, speak: false, cloudUpload: false }) + '\n');
  process.exitCode = 1;
} finally {
  controller.abort(); process.removeListener('SIGINT', stop); process.removeListener('SIGTERM', stop);
}
