import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BridgeError, runNativeCoach } from './bridge.ts';

const USAGE = 'Use replay <fixture> [--host <native-executable>] or observe --consent-local-processing [--samples 600] [--host <native-executable>]';
const nativeDefault = fileURLToPath(new URL(`../../windows-host/target/release/league-jarvis-host${process.platform === 'win32' ? '.exe' : ''}`, import.meta.url));
const args = process.argv.slice(2); const command = args.shift();
const controller = new AbortController();
const stop = () => controller.abort();
process.once('SIGINT', stop); process.once('SIGTERM', stop);
process.stdout.on('error', stop);
try {
  let fixture: string | undefined;
  if (command === 'replay') fixture = args.shift();
  if (!['replay', 'observe'].includes(command ?? '') || (command === 'replay' && (!fixture || fixture.startsWith('--')))) throw new BridgeError(USAGE);
  let executable = nativeDefault; let samples: number | undefined; let consent = false;
  const seen = new Set<string>();
  while (args.length) {
    const option = args.shift()!;
    if (seen.has(option)) throw new BridgeError(USAGE); seen.add(option);
    if (option === '--host') {
      const value = args.shift(); if (!value || value.startsWith('--')) throw new BridgeError(USAGE); executable = resolve(value);
    } else if (option === '--samples' && command === 'observe') {
      const value = args.shift(); if (!value || !/^\d{1,4}$/u.test(value)) throw new BridgeError(USAGE); samples = Number(value);
    } else if (option === '--consent-local-processing' && command === 'observe') consent = true;
    else throw new BridgeError(USAGE);
  }
  const report = await runNativeCoach({ executable, origin: command === 'replay' ? 'replay' : 'live',
    replayFile: fixture ? resolve(fixture) : undefined, consentLocalProcessing: consent, samples,
    signal: controller.signal, onFrame: frame => {
      // Stdout contains bounded diagnostic summaries, not normalized gameplay or identities.
      if (process.stdout.writableLength > 65536 || process.stdout.destroyed) throw new BridgeError('output_unavailable');
      process.stdout.write(JSON.stringify({ kind: 'shadow_decision', ...frame }) + '\n');
    } });
  process.stdout.write(JSON.stringify({ kind: 'session_complete', ...report }) + '\n');
} catch (error) {
  process.stderr.write(JSON.stringify({ status: 'stopped', error: error instanceof BridgeError ? error.code : 'coach_failed', speak: false, cloudUpload: false }) + '\n');
  process.exitCode = 1;
} finally { process.removeListener('SIGINT', stop); process.removeListener('SIGTERM', stop); }
