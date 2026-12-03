// Explicitly scoped staging verification. Credentials are supplied out of band,
// never printed, and fixture accounts are provisioned/removed by the operator.
import assert from 'node:assert/strict';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';

const STAGING_ORIGIN = process.env.LJ_SUPABASE_URL ?? '';
const MAX_RESPONSE_BYTES = 128 * 1024;
// Remote CI/workspace proxies can spend several seconds establishing TLS.
// This offline integration check has a 30s bound; the product adapter has its own shorter budget.
const REQUEST_TIMEOUT_MS = 30000;
let currentCheck = 'validate credential file';
let passed = 0;
const loggedIn = [];
let config;
let failed = false;
let lastHttpStatus = null;
let httpStage = null;

function safeDiagnostic(error) {
  const names = new Set(['TimeoutError', 'AbortError', 'AssertionError', 'SyntaxError', 'TypeError', 'RangeError', 'Error']);
  return { stage: httpStage, lastHttpStatus, error: names.has(error?.name) ? error.name : 'OtherError' };
}

function requireCondition(condition) {
  // Avoid assert.equal/deepEqual: diagnostic values may contain credentials.
  assert.ok(Boolean(condition), 'hosted verification requirement failed');
}

async function loadCredentials(path) {
  requireCondition(typeof path === 'string' && process.argv.length === 3);
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = await file.stat();
    requireCondition(stat.isFile() && stat.size > 0 && stat.size <= 16384);
    requireCondition((stat.mode & 0o777) === 0o600);
    if (typeof process.getuid === 'function') requireCondition(stat.uid === process.getuid());
    const value = JSON.parse(await file.readFile('utf8'));
    requireCondition(value.url === STAGING_ORIGIN);
    requireCondition(typeof value.publishableKey === 'string' && value.publishableKey.length >= 20 && value.publishableKey.length <= 4096);
    // A privileged service credential would invalidate the authorization checks.
    if (!value.publishableKey.startsWith('sb_publishable_')) {
      const pieces = value.publishableKey.split('.');
      requireCondition(pieces.length === 3);
      const claims = JSON.parse(Buffer.from(pieces[1], 'base64url').toString('utf8'));
      requireCondition(claims.role === 'anon');
    }
    requireCondition(Array.isArray(value.users) && value.users.length === 2);
    for (const user of value.users) {
      requireCondition(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(user.id));
      requireCondition(typeof user.email === 'string' && /^lj-smoke-[a-z0-9-]+@example\.invalid$/.test(user.email));
      requireCondition(typeof user.password === 'string' && user.password.length >= 20 && user.password.length <= 256);
    }
    requireCondition(value.users[0].id !== value.users[1].id && value.users[0].email !== value.users[1].email);
    return value;
  } finally {
    await file.close();
  }
}

async function request(path, { method = 'GET', token, body, representation = false } = {}) {
  requireCondition(path.startsWith('/auth/v1/') || path.startsWith('/rest/v1/'));
  const target = new URL(path, STAGING_ORIGIN);
  requireCondition(target.origin === STAGING_ORIGIN);
  const headers = { apikey: config.publishableKey, Accept: 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (representation) headers.Prefer = 'return=representation';
  lastHttpStatus = null;
  httpStage = 'request';
  const response = await fetch(target, {
    method, headers, body: body === undefined ? undefined : JSON.stringify(body),
    redirect: 'error', signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  lastHttpStatus = response.status;
  httpStage = 'reading';
  const chunks = [];
  let bytes = 0;
  if (response.body) {
    for await (const chunk of response.body) {
      bytes += chunk.length;
      requireCondition(bytes <= MAX_RESPONSE_BYTES);
      chunks.push(chunk);
    }
  }
  httpStage = 'parsing';
  const text = Buffer.concat(chunks).toString('utf8');
  return { status: response.status, data: text.length ? JSON.parse(text) : null };
}

async function check(label, operation) {
  currentCheck = label;
  await operation();
  passed += 1;
}

function ok(response, status = 200) { requireCondition(response.status === status); }
function denied(response) { requireCondition(response.status === 401 || response.status === 403); }
function rows(response, count) { ok(response); requireCondition(Array.isArray(response.data) && response.data.length === count); }
const consentPath = '/rest/v1/rpc/set_consent';

async function consent(token, purpose, granted, revision, version) {
  return request(consentPath, {
    method: 'POST', token,
    body: { requested_purpose: purpose, requested_granted: granted, requested_version: version, expected_revision: revision, requested_source: 'settings' },
  });
}

function consentRow(response) {
  ok(response);
  // PostgREST may encode a composite RPC return as one object or one row.
  const value = Array.isArray(response.data) ? response.data[0] : response.data;
  requireCondition(value && (!Array.isArray(response.data) || response.data.length === 1));
  return value;
}

function session(userId, purposes = {}) {
  return {
    user_id: userId, client_session_id: randomUUID(), patch: '26.18',
    started_at: new Date().toISOString(), product_analytics_consent: false,
    personal_training_consent: false, global_training_consent: false, ...purposes,
  };
}

try {
  config = await loadCredentials(process.argv[2]);
  for (let index = 0; index < config.users.length; index += 1) {
    const user = config.users[index];
    await check(`account ${index + 1}: password login and live identity`, async () => {
      const response = await request('/auth/v1/token?grant_type=password', {
        method: 'POST', body: { email: user.email, password: user.password },
      });
      ok(response);
      requireCondition(typeof response.data?.access_token === 'string' && response.data.access_token.length > 20);
      const token = response.data.access_token;
      loggedIn.push({ token, user });
      requireCondition(response.data.user?.id === user.id);
      const identity = await request('/auth/v1/user', { token });
      ok(identity);
      requireCondition(identity.data?.id === user.id && identity.data?.email === user.email);
    });
  }
  const [a, b] = loggedIn;
  await check('anonymous profile access denied', async () => denied(await request('/rest/v1/profiles?select=id')));
  await check('invalid JWT profile access denied', async () => denied(await request('/rest/v1/profiles?select=id', { token: 'deliberately-invalid-jwt' })));
  await check('anonymous consent RPC denied', async () => denied(await consent(undefined, 'personal_training', true, 0, 'smoke-v1')));
  await check('profile creation trigger and owner visibility', async () => {
    for (const account of loggedIn) {
      const response = await request('/rest/v1/profiles?select=id,created_at,display_name', { token: account.token });
      rows(response, 1);
      requireCondition(response.data[0].id === account.user.id && typeof response.data[0].created_at === 'string');
    }
  });
  await check('owner can update profile', async () => {
    const response = await request(`/rest/v1/profiles?id=eq.${a.user.id}`, { method: 'PATCH', token: a.token, body: { display_name: 'Staging smoke A', region: 'EUW', timezone: 'Europe/Copenhagen' }, representation: true });
    rows(response, 1);
    requireCondition(response.data[0].display_name === 'Staging smoke A');
  });
  await check('foreign profile read and update filtered', async () => {
    rows(await request(`/rest/v1/profiles?id=eq.${b.user.id}&select=id`, { token: a.token }), 0);
    rows(await request(`/rest/v1/profiles?id=eq.${b.user.id}`, { method: 'PATCH', token: a.token, body: { display_name: 'Forbidden' }, representation: true }), 0);
    const response = await request(`/rest/v1/profiles?id=eq.${b.user.id}&select=display_name`, { token: b.token });
    rows(response, 1);
    requireCondition(response.data[0].display_name === null);
  });
  await check('profile identity and creation time writes denied', async () => {
    for (const body of [{ id: randomUUID() }, { created_at: '2000-01-01T00:00:00Z' }]) {
      denied(await request(`/rest/v1/profiles?id=eq.${a.user.id}`, { method: 'PATCH', token: a.token, body }));
    }
  });
  await check('initial consents are denied by absence', async () => {
    for (const account of loggedIn) {
      rows(await request('/rest/v1/privacy_consents?select=purpose,granted', { token: account.token }), 0);
      const response = await request('/rest/v1/rpc/has_consent', { method: 'POST', token: account.token, body: { subject: account.user.id, requested_purpose: 'personal_training' } });
      ok(response); requireCondition(response.data === false);
    }
  });
  await check('session ingestion before purpose consent denied', async () => denied(await request('/rest/v1/game_sessions', { method: 'POST', token: a.token, body: session(a.user.id, { personal_training_consent: true }) })));
  await check('consent grant revision zero', async () => {
    const value = consentRow(await consent(a.token, 'personal_training', true, 0, 'personal-smoke-v1'));
    requireCondition(value.user_id === a.user.id && value.granted === true && value.revision === 1 && value.revoked_at === null);
  });
  await check('consent revoke retains revision tombstone', async () => {
    const value = consentRow(await consent(a.token, 'personal_training', false, 1, 'personal-smoke-v1'));
    requireCondition(value.granted === false && value.revision === 2 && typeof value.revoked_at === 'string');
  });
  await check('stale grant rejected with revision conflict', async () => {
    const response = await consent(a.token, 'personal_training', true, 1, 'personal-smoke-v1');
    requireCondition(response.status === 409 && response.data?.code === 'PT409');
    const read = await request('/rest/v1/privacy_consents?purpose=eq.personal_training&select=granted,revision', { token: a.token });
    rows(read, 1); requireCondition(read.data[0].granted === false && read.data[0].revision === 2);
  });
  await check('consent tenant isolation and helper filtering', async () => {
    rows(await request(`/rest/v1/privacy_consents?user_id=eq.${a.user.id}&select=purpose`, { token: b.token }), 0);
    const response = await request('/rest/v1/rpc/has_consent', { method: 'POST', token: b.token, body: { subject: a.user.id, requested_purpose: 'personal_training' } });
    ok(response); requireCondition(response.data === false);
  });
  await check('direct consent insert update and delete denied', async () => {
    denied(await request('/rest/v1/privacy_consents', { method: 'POST', token: a.token, body: { user_id: a.user.id, purpose: 'global_training', granted: true, consent_version: 'forged' } }));
    denied(await request(`/rest/v1/privacy_consents?user_id=eq.${a.user.id}`, { method: 'PATCH', token: a.token, body: { granted: true } }));
    denied(await request(`/rest/v1/privacy_consents?user_id=eq.${a.user.id}`, { method: 'DELETE', token: a.token }));
  });
  await check('personal regrant and separate global grant', async () => {
    const personal = consentRow(await consent(a.token, 'personal_training', true, 2, 'personal-smoke-v2'));
    const global = consentRow(await consent(a.token, 'global_training', true, 0, 'global-smoke-v3'));
    requireCondition(personal.revision === 3 && global.revision === 1 && personal.granted && global.granted);
    // A foreign helper query must remain false even while the actual grant is true.
    const response = await request('/rest/v1/rpc/has_consent', { method: 'POST', token: b.token, body: { subject: a.user.id, requested_purpose: 'personal_training' } });
    ok(response); requireCondition(response.data === false);
  });
  await check('session snapshots server purpose versions and unverified trust', async () => {
    const response = await request('/rest/v1/game_sessions', { method: 'POST', token: a.token, body: session(a.user.id, { personal_training_consent: true, global_training_consent: true }), representation: true });
    ok(response, 201); requireCondition(Array.isArray(response.data) && response.data.length === 1);
    const row = response.data[0];
    requireCondition(row.user_id === a.user.id && row.ingestion_trust === 'unverified');
    requireCondition(row.personal_training_consent_version === 'personal-smoke-v2' && row.personal_training_consent_revision === 3);
    requireCondition(row.global_training_consent_version === 'global-smoke-v3' && row.global_training_consent_revision === 1);
    requireCondition(row.product_analytics_consent === false && row.product_analytics_consent_version === null && row.product_analytics_consent_revision === null);
  });
  await check('unrequested purposes are not snapshotted', async () => {
    const response = await request('/rest/v1/game_sessions', { method: 'POST', token: a.token, body: session(a.user.id, { personal_training_consent: true }), representation: true });
    ok(response, 201); requireCondition(Array.isArray(response.data) && response.data.length === 1);
    requireCondition(response.data[0].global_training_consent === false && response.data[0].global_training_consent_version === null && response.data[0].global_training_consent_revision === null);
  });
  await check('foreign sessions invisible and foreign inserts denied', async () => {
    rows(await request(`/rest/v1/game_sessions?user_id=eq.${a.user.id}&select=id`, { token: b.token }), 0);
    denied(await request('/rest/v1/game_sessions', { method: 'POST', token: b.token, body: session(a.user.id, { personal_training_consent: true }) }));
  });
  await check('forged trust and consent snapshot writes denied', async () => {
    for (const forged of [{ ingestion_trust: 'verified' }, { personal_training_consent_revision: 999, personal_training_consent_version: 'forged' }]) {
      denied(await request('/rest/v1/game_sessions', { method: 'POST', token: a.token, body: { ...session(a.user.id, { personal_training_consent: true }), ...forged } }));
    }
  });
  await check('revocation blocks subsequent session ingestion', async () => {
    requireCondition(consentRow(await consent(a.token, 'personal_training', false, 3, 'personal-smoke-v2')).revision === 4);
    requireCondition(consentRow(await consent(a.token, 'global_training', false, 1, 'global-smoke-v3')).revision === 2);
    for (const purposes of [{ personal_training_consent: true }, { global_training_consent: true }, {}]) {
      const response = await request('/rest/v1/game_sessions', { method: 'POST', token: a.token, body: session(a.user.id, purposes) });
      // With no requested purpose the check constraint rejects the row (23514).
      if (Object.keys(purposes).length) denied(response);
      else requireCondition(response.status >= 400 && response.status < 500 && response.data?.code === '23514');
    }
  });
  await check('model registry and personal model writes denied', async () => {
    denied(await request('/rest/v1/model_registry', { method: 'POST', token: a.token, body: { scope: 'global', model_key: 'smoke', version: 'v1', artifact_ref: 'forged', feature_schema_version: 'v1', calibration_version: 'v1' } }));
    denied(await request('/rest/v1/personal_model_profiles', { method: 'POST', token: a.token, body: { user_id: a.user.id, champion_key: 'Annie', model_id: randomUUID(), calibration_version: 'v1' } }));
  });
  await check('entitlement creation and escalation denied', async () => {
    denied(await request('/rest/v1/entitlements', { method: 'POST', token: a.token, body: { user_id: a.user.id, plan_key: 'premium', status: 'active', source: 'grant' } }));
    denied(await request(`/rest/v1/entitlements?user_id=eq.${a.user.id}`, { method: 'PATCH', token: a.token, body: { status: 'active' } }));
  });
  await check('privacy request creation and cross-tenant isolation', async () => {
    const response = await request('/rest/v1/data_requests', { method: 'POST', token: a.token, body: { user_id: a.user.id, request_type: 'export' }, representation: true });
    ok(response, 201); requireCondition(Array.isArray(response.data) && response.data.length === 1);
    requireCondition(response.data[0].status === 'requested' && response.data[0].completed_at === null);
    rows(await request(`/rest/v1/data_requests?user_id=eq.${a.user.id}&select=id`, { token: b.token }), 0);
    denied(await request('/rest/v1/data_requests', { method: 'POST', token: b.token, body: { user_id: a.user.id, request_type: 'export' } }));
  });
  await check('forged privacy request status denied', async () => {
    denied(await request('/rest/v1/data_requests', { method: 'POST', token: a.token, body: { user_id: a.user.id, request_type: 'export', status: 'completed', completed_at: new Date().toISOString() } }));
    denied(await request(`/rest/v1/data_requests?user_id=eq.${a.user.id}`, { method: 'PATCH', token: a.token, body: { status: 'completed', completed_at: new Date().toISOString() } }));
  });
} catch (error) {
  failed = true;
  // Only static labels are emitted. Never print thrown messages, response bodies,
  // request objects, tokens, passwords, or assertion diagnostic values.
  process.stderr.write(`Hosted verification failed: ${currentCheck} ${JSON.stringify(safeDiagnostic(error))}\n`);
} finally {
  for (let index = 0; index < loggedIn.length; index += 1) {
    try {
      const response = await request('/auth/v1/logout?scope=global', { method: 'POST', token: loggedIn[index].token });
      requireCondition(response.status === 204 || response.status === 200);
    } catch (error) {
      failed = true;
      process.stderr.write(`Hosted verification cleanup failed: account ${index + 1} logout ${JSON.stringify(safeDiagnostic(error))}\n`);
    }
  }
}
process.stdout.write(JSON.stringify({
  result: failed ? 'failed' : 'passed', checksPassed: passed,
  accountsLoggedOutAttempted: loggedIn.length,
  notTested: ['public signup', 'email delivery', 'genuinely expired signed JWT', 'session revocation propagation'],
  cleanupRequired: 'Delete only the recorded synthetic fixture user IDs through the operator SQL cleanup.',
}) + '\n');
process.exitCode = failed ? 1 : 0;
