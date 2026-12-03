import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { resolve } from 'node:path';
import { createAccountReader } from '../packages/account/src/supabase.ts';
import { openAccountControl } from '../apps/coach/src/account-control.ts';
import { runAccountCoach } from '../apps/coach/src/account-session.ts';

// Actual pipe, account reader and native executable. Only the hosted HTTP transport
// is a deterministic fixture; this does NOT establish hosted Auth or game-PC behavior.
const executable = resolve(process.argv[2]); const replayFile = resolve('fixtures/synthetic-session.json');
const subject = '10000000-0000-4000-8000-000000000001';
const token = 'synthetic.private.token';
const time = '2026-09-22T00:00:00Z';
for (const scenario of ['verified', 'rejected', 'local_stop']) {
  const source = new PassThrough(); const external = new AbortController();
  const opening = openAccountControl(source, external.signal);
  source.write(JSON.stringify({ schemaVersion: 1, kind: 'credentials', accessToken: token }) + '\n');
  const control = await opening;
  let calls = 0; let frames = 0;
  const readAccount = createAccountReader({ url: 'https://abcdefghijklmnopqrst.supabase.co',
    publishableKey: 'sb_publishable_abcdefghijklmnopqrstuvwx', fetchImpl: async (input, options) => {
      calls++;
      assert.equal(options.headers.Authorization, `Bearer ${token}`);
      const path = new URL(input).pathname;
      const body = path === '/auth/v1/user' ? { id: subject } : path === '/rest/v1/profiles'
        ? [{ id: subject, display_name: 'PRIVATE FIXTURE NAME', region: null, timezone: null,
          onboarding_completed_at: null, created_at: time, updated_at: time }] : [];
      return new Response(JSON.stringify(body), { status: scenario === 'rejected' ? 401 : 200,
        headers: { 'content-type': 'application/json' } });
    } });
  try {
    const operation = runAccountCoach({ executable, replayFile, origin: 'replay', readAccount,
      getAccessToken: control.getAccessToken, sessionSignal: control.sessionSignal,
      localConsentSignal: control.localConsentSignal, localProcessingGranted: true,
      onFrame: () => { frames++; if (scenario === 'local_stop') control.close(); } });
    if (scenario === 'rejected') {
      await assert.rejects(operation, { code: 'account_unavailable' });
      assert.equal(calls, 1); assert.equal(frames, 0);
    } else if (scenario === 'local_stop') {
      await assert.rejects(operation, { code: 'signed_out' }); assert.equal(frames, 1);
    } else {
      const report = await operation;
      assert.equal(report.accountVerified, true); assert.equal(report.frames, 4); assert.equal(report.transitions, 4);
      assert.equal(calls, 3); assert.equal(frames, 4); assert.equal(report.speak, false); assert.equal(report.cloudUpload, false);
      assert.equal(JSON.stringify(report).includes('PRIVATE'), false);
      assert.equal(JSON.stringify(report).includes(subject), false);
      assert.equal(JSON.stringify(report).includes(token), false);
    }
  } finally { control.close(); source.destroy(); }
}
console.log('Parent pipe → account Auth/RLS adapter (fixture HTTP) → native replay → silent coach passed; rejection and sign-out stop checked');
