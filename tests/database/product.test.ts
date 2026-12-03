import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';
import { CONSENT_PURPOSES } from '../../packages/consent/src/consent.ts';

// Real Postgres in WebAssembly for local tests. CI also runs this suite on native Postgres.
const nativeUrl = process.env.LJ_TEST_DATABASE_URL;
let db: { exec(sql: string): Promise<any>; query(sql: string, params?: any[]): Promise<any>; close(): Promise<void> };
if (nativeUrl) {
  const url = new URL(nativeUrl);
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) || url.pathname !== '/league_jarvis_test') {
    throw new Error('Database tests require an isolated local league_jarvis_test database');
  }
  const { Client } = await import('pg');
  const client = new Client({ connectionString: nativeUrl });
  await client.connect();
  db = { exec: sql => client.query(sql), query: (sql, params) => client.query(sql, params), close: () => client.end() };
} else {
  db = new PGlite();
}
const alice = '10000000-0000-4000-8000-000000000001';
const bob = '10000000-0000-4000-8000-000000000002';
const tables = ['profiles', 'privacy_consents', 'game_sessions', 'model_registry', 'personal_model_profiles', 'feature_flag_definitions', 'feature_flag_assignments', 'entitlements', 'data_requests'];
const migrationDirectory = new URL('../../supabase/migrations/', import.meta.url);
const migrations = await Promise.all((await readdir(migrationDirectory)).filter(name => /^\d{14}_.+\.sql$/.test(name)).sort()
  .map(name => readFile(new URL(name, migrationDirectory), 'utf8')));

test.before(async () => {
  // Emulate the Supabase Auth SQL boundary only; no GoTrue/PostgREST service is simulated.
  await db.exec(`
    create role anon nologin;
    create role authenticated nologin;
    create role service_role nologin bypassrls;
    create schema auth;
    create table auth.users (id uuid primary key);
    create function auth.uid() returns uuid language sql stable as
      $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
    grant usage on schema auth to authenticated, anon, service_role;
    grant execute on function auth.uid() to authenticated, anon, service_role;
    -- Older projects give broad defaults: verify the migration removes dangerous grants.
    alter default privileges in schema public grant all on tables to anon, authenticated;
    alter default privileges in schema public grant all on functions to anon, authenticated, service_role;
    alter default privileges in schema public grant all on sequences to anon, authenticated, service_role;
    alter default privileges in schema public grant all on tables to service_role;
  `);
  for (const migration of migrations) await db.exec(migration);
  await db.query('insert into auth.users(id) values ($1),($2)', [alice, bob]);
});
test.after(async () => { await db.close(); });

async function asUser<T>(user: string | null, operation: () => Promise<T>): Promise<T> {
  await db.exec(`set role ${user ? 'authenticated' : 'anon'}`);
  await db.query("select set_config('request.jwt.claim.sub', $1, false)", [user ?? '']);
  try { return await operation(); } finally { await db.exec('reset role'); }
}
const denied = async (operation: () => Promise<unknown>) => assert.rejects(operation, (error: any) => error.code === '42501');
const scalar = async (sql: string, params: any[] = []) => (await db.query(sql, params)).rows[0];
async function grant(purpose: string, granted = true, version = '2026.1') {
  const row = await scalar('select revision from public.privacy_consents where purpose=$1', [purpose]);
  return db.query('select * from public.set_consent($1,$2,$3,$4)', [purpose, granted, version, row?.revision ?? 0]);
}
const session = (user: string, personal = true, global = false, analytics = false) => db.query(`
  insert into public.game_sessions(user_id,client_session_id,patch,started_at,
  product_analytics_consent,personal_training_consent,global_training_consent)
  values ($1,gen_random_uuid(),'26.18',now(),$4,$2,$3) returning *`, [user, personal, global, analytics]);

test('migration executes, enables forced RLS everywhere and matches canonical purpose IDs', async () => {
  const rows = (await db.query(`select relname,relrowsecurity,relforcerowsecurity from pg_class
    join pg_namespace n on n.oid=relnamespace where n.nspname='public' and relkind='r' order by relname`)).rows;
  assert.deepEqual(rows.map((r: any) => r.relname).sort(), [...tables].sort());
  for (const row of rows) assert.ok(row.relrowsecurity && row.relforcerowsecurity);
  const purposes = (await db.query("select unnest(enum_range(null::public.consent_purpose))::text as purpose")).rows;
  assert.deepEqual(purposes.map((r: any) => r.purpose).sort(), [...CONSENT_PURPOSES].sort());
});

test('anonymous users have no data privileges; authenticated cannot bypass RLS with truncate', async () => {
  await asUser(null, async () => {
    for (const table of tables) await denied(() => db.query(`select * from public.${table}`));
    await denied(() => db.query("select public.has_consent($1,'global_training')", [alice]));
    await denied(() => db.query("select * from public.set_consent('global_training',true,'2026.1',0)"));
  });
  await asUser(alice, async () => {
    for (const table of tables) await denied(() => db.exec(`truncate public.${table} cascade`));
    for (const table of ['model_registry', 'feature_flag_definitions']) await denied(() => db.query(`select * from public.${table}`));
    await denied(() => db.exec('select jarvis_private.handle_new_user()'));
  });
});

test('hosted direct function grants are removed from trigger helpers and anonymous consent APIs', async () => {
  for (const role of ['anon', 'authenticated']) {
    for (const signature of [
      'public.set_updated_at()', 'public.prevent_session_mutation()',
      'jarvis_private.handle_new_user()', 'jarvis_private.stamp_consent()',
      'jarvis_private.stamp_session_consent()',
    ]) {
      assert.equal((await scalar('select has_function_privilege($1,$2,\'EXECUTE\') as allowed', [role, signature])).allowed, false, `${role}: ${signature}`);
    }
    for (const signature of [
      'public.has_consent(uuid,public.consent_purpose)',
      'public.set_consent(public.consent_purpose,boolean,text,bigint,text)',
    ]) {
      assert.equal((await scalar('select has_function_privilege($1,$2,\'EXECUTE\') as allowed', [role, signature])).allowed, role === 'authenticated', `${role}: ${signature}`);
    }
  }
  for (const user of [null, alice]) {
    await asUser(user, async () => {
      await denied(() => db.query('select public.set_updated_at()'));
      await denied(() => db.query('select public.prevent_session_mutation()'));
    });
  }
});

test('new public objects deny client access by default and preserve service grants', async () => {
  await db.exec(`begin;
    create table public.jarvis_acl_probe (id integer);
    create sequence public.jarvis_acl_probe_seq;
    create function public.jarvis_acl_probe_fn() returns integer language sql as $$ select 1 $$;
  `);
  try {
    for (const role of ['anon', 'authenticated', 'service_role']) {
      const row = await scalar(`select
        has_table_privilege($1,'public.jarvis_acl_probe','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') as table_access,
        has_sequence_privilege($1,'public.jarvis_acl_probe_seq','USAGE,SELECT,UPDATE') as sequence_access,
        has_function_privilege($1,'public.jarvis_acl_probe_fn()','EXECUTE') as function_access`, [role]);
      const expected = role === 'service_role';
      assert.deepEqual(row, { table_access: expected, sequence_access: expected, function_access: expected }, role);
    }
  } finally { await db.exec('rollback'); }
});

test('auth trigger creates profiles; users read/update only their own permitted fields', async () => {
  await asUser(alice, async () => {
    assert.deepEqual((await db.query('select id from public.profiles')).rows, [{ id: alice }]);
    assert.equal((await db.query('update public.profiles set display_name=$1 where id=$2 returning id', ['A', bob])).rows.length, 0);
    assert.equal((await db.query('update public.profiles set display_name=$1 where id=$2 returning id', ['A', alice])).rows.length, 1);
    await denied(() => db.query('update public.profiles set id=$1 where id=$2', [bob, alice]));
    await denied(() => db.query("update public.profiles set created_at='2000-01-01' where id=$1", [alice]));
    await denied(() => db.query('delete from public.profiles where id=$1', [alice]));
  });
});

test('consent defaults deny, is tenant-scoped and timestamps/revisions are server-owned', async () => {
  await asUser(alice, async () => {
    assert.equal((await scalar("select public.has_consent($1,'personal_training') as allowed", [alice]))?.allowed, false);
    await denied(() => db.query("insert into public.privacy_consents(user_id,purpose,granted,consent_version) values($1,'personal_training',true,'2026.1')", [bob]));
    const row: any = (await grant('personal_training')).rows[0];
    assert.equal(row.granted, true); assert.equal(Number(row.revision), 1); assert.equal(row.revoked_at, null);
    await denied(() => db.query("update public.privacy_consents set recorded_at='2000-01-01' where user_id=$1", [alice]));
    await denied(() => db.query('update public.privacy_consents set revision=0 where user_id=$1', [alice]));
    await denied(() => db.query("update public.privacy_consents set source='system' where user_id=$1", [alice]));
    await assert.rejects(() => db.query("select * from public.set_consent('personal_training',true,'2026.1',1,'system')"), (e: any) => e.code === '22023');
    const revoked: any = (await grant('personal_training', false)).rows[0];
    assert.equal(Number(revoked.revision), 2); assert.ok(revoked.revoked_at);
    assert.equal((await scalar("select public.has_consent($1,'personal_training') as allowed", [alice]))?.allowed, false);
  });
  await asUser(bob, async () => {
    assert.equal((await db.query('select * from public.privacy_consents')).rows.length, 0);
    assert.equal((await scalar("select public.has_consent($1,'personal_training') as allowed", [alice]))?.allowed, false);
  });
});

test('stale consent writes cannot undo revocation and clients cannot delete revision tombstones', async () => {
  await asUser(alice, async () => {
    const before = await scalar("select * from public.privacy_consents where purpose='personal_training'");
    assert.equal(before.granted, false);
    await assert.rejects(() => db.query("select * from public.set_consent('personal_training',true,'2026.1',$1)", [Number(before.revision) - 1]), (e: any) => e.code === 'PT409');
    await denied(() => db.query("update public.privacy_consents set granted=true where purpose='personal_training'"));
    await denied(() => db.query("delete from public.privacy_consents where purpose='personal_training'"));
    await denied(() => db.query("insert into public.privacy_consents(user_id,purpose,granted,consent_version) values($1,'personal_training',true,'2026.1')", [alice]));
    await assert.rejects(() => db.query("select * from public.set_consent('personal_training',true,'2026.1',0)"), (e: any) => e.code === 'PT409');
    const after = await scalar("select * from public.privacy_consents where purpose='personal_training'");
    assert.equal(after.granted, false); assert.equal(Number(after.revision), Number(before.revision));
  });
  await asUser(bob, async () => {
    const own = (await grant('marketing', false)).rows[0];
    assert.equal(own.user_id, bob); assert.equal(own.granted, false);
    assert.deepEqual((await db.query('select user_id from public.privacy_consents')).rows, [{ user_id: bob }]);
  });
});

test('session insertion requires current independent consent and clients cannot self-verify', async () => {
  await asUser(alice, async () => {
    await denied(() => session(alice));
    await grant('personal_training');
    const row: any = (await session(alice)).rows[0];
    assert.equal(row.ingestion_trust, 'unverified');
    assert.equal(row.product_analytics_consent, false);
    await denied(() => session(bob));
    await denied(() => session(alice, true, true));
    await denied(() => db.query("update public.game_sessions set ingestion_trust='verified' where id=$1", [row.id]));
    await grant('personal_training', false);
    await denied(() => session(alice));
    await grant('global_training');
    assert.equal((await session(alice, false, true)).rows.length, 1);
  });
  await asUser(bob, async () => {
    assert.equal((await db.query('select * from public.game_sessions')).rows.length, 0);
    assert.equal((await db.query('delete from public.game_sessions returning id')).rows.length, 0);
  });
});

test('session consent snapshots derive each purpose version independently and reject forged columns', async () => {
  await asUser(alice, async () => {
    const personal = (await grant('personal_training', true, 'personal.2')).rows[0];
    const global = (await grant('global_training', true, 'global.3')).rows[0];
    const row = (await session(alice, true, true)).rows[0];
    assert.equal(row.personal_training_consent_version, 'personal.2');
    assert.equal(Number(row.personal_training_consent_revision), Number(personal.revision));
    assert.equal(row.global_training_consent_version, 'global.3');
    assert.equal(Number(row.global_training_consent_revision), Number(global.revision));
    assert.equal(row.product_analytics_consent_version, null);
    assert.equal(row.product_analytics_consent_revision, null);
    assert.equal(row.ingestion_trust, 'unverified');
    for (const [column, value] of [
      ['personal_training_consent_version', "'never-accepted-policy'"],
      ['personal_training_consent_revision', '1'],
      ['product_analytics_consent_version', "'forged'"],
      ['global_training_consent_revision', '1'],
      ['ingestion_trust', "'verified'"],
      ['created_at', "'2000-01-01'"],
    ]) {
      await denied(() => db.query(`insert into public.game_sessions(user_id,client_session_id,patch,started_at,product_analytics_consent,personal_training_consent,${column}) values($1,gen_random_uuid(),'26.18',now(),false,true,${value})`, [alice]));
    }
    await assert.rejects(() => db.query("insert into public.game_sessions(user_id,client_session_id,patch,started_at,product_analytics_consent,consent_version) values($1,gen_random_uuid(),'26.18',now(),true,'forged')", [alice]), (e: any) => e.code === '42703');
    await grant('personal_training', false);
    await grant('global_training', false);
    await denied(() => session(alice, false, false, true));
    const analytics = (await grant('product_analytics', true, 'analytics.4')).rows[0];
    const analyticsOnly = (await session(alice, false, false, true)).rows[0];
    assert.equal(analyticsOnly.product_analytics_consent_version, 'analytics.4');
    assert.equal(Number(analyticsOnly.product_analytics_consent_revision), Number(analytics.revision));
    assert.equal(analyticsOnly.personal_training_consent_version, null);
    assert.equal(analyticsOnly.global_training_consent_version, null);
    await denied(() => session(alice, true, false, true));
    await grant('product_analytics', false);
    await denied(() => session(alice, false, false, true));
  });
});

test('privacy requests cannot forge completion or timestamps and isolate owners', async () => {
  await asUser(alice, async () => {
    const result = await db.query("insert into public.data_requests(user_id,request_type) values($1,'export') returning *", [alice]);
    assert.equal(result.rows[0].status, 'requested'); assert.equal(result.rows[0].completed_at, null);
    await denied(() => db.query("insert into public.data_requests(user_id,request_type,status) values($1,'export','completed')", [alice]));
    await denied(() => db.query("insert into public.data_requests(user_id,request_type,requested_at) values($1,'export','2000-01-01')", [alice]));
    await denied(() => db.query("insert into public.data_requests(user_id,request_type,completed_at) values($1,'export',now())", [alice]));
    await denied(() => db.query("insert into public.data_requests(user_id,request_type) values($1,'export')", [bob]));
    await denied(() => db.query("update public.data_requests set status='completed' where user_id=$1", [alice]));
  });
  await asUser(bob, async () => assert.equal((await db.query('select * from public.data_requests')).rows.length, 0));
});

test('entitlements and model decisions are service-owned; clients cannot grant themselves a plan', async () => {
  await db.exec('set role service_role');
  try { await db.query("insert into public.entitlements(user_id,plan_key,status,source) values($1,'pro','active','internal')", [alice]); }
  finally { await db.exec('reset role'); }
  await asUser(alice, async () => {
    assert.equal((await db.query('select * from public.entitlements')).rows.length, 1);
    await denied(() => db.query("update public.entitlements set plan_key='creator' where user_id=$1", [alice]));
    await denied(() => db.query("insert into public.entitlements(user_id,plan_key,status,source) values($1,'pro','active','internal')", [bob]));
  });
  await asUser(bob, async () => assert.equal((await db.query('select * from public.entitlements')).rows.length, 0));
});

test('native connections serialize intake and revocation in both commit orders', {
  skip: nativeUrl ? false : 'PGlite has one backend; native Postgres CI exercises concurrent locks',
  timeout: 20000,
}, async () => {
  const { Client } = await import('pg');
  const first = new Client({ connectionString: nativeUrl });
  const second = new Client({ connectionString: nativeUrl });
  await first.connect(); await second.connect();
  const insert = `insert into public.game_sessions(user_id,client_session_id,patch,started_at,
    product_analytics_consent,personal_training_consent) values($1,gen_random_uuid(),'26.18',now(),false,true) returning *`;
  const observe = (promise: Promise<any>) => promise.then(value => ({ ok: true as const, value }), error => ({ ok: false as const, error }));
  async function waitForLock(pid: number) {
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline) {
      const state = await db.query('select wait_event_type from pg_stat_activity where pid=$1', [pid]);
      if (state.rows[0]?.wait_event_type === 'Lock') return;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.fail('second backend did not block on the consent/intake lock');
  }
  try {
    for (const client of [first, second]) {
      await client.query("set lock_timeout='5s'; set statement_timeout='8s'; set role authenticated");
      await client.query("select set_config('request.jwt.claim.sub',$1,false)", [alice]);
    }
    const pid = (await second.query('select pg_backend_pid() as pid')).rows[0].pid;
    const grantBeforeRevoke = await asUser(alice, async () => (await grant('personal_training')).rows[0]);
    await first.query('begin');
    await first.query("select * from public.set_consent('personal_training',false,'2026.1',$1)", [grantBeforeRevoke.revision]);
    const pendingIntake = observe(second.query(insert, [alice]));
    await waitForLock(pid);
    await first.query('commit');
    const intake = await pendingIntake;
    assert.equal(intake.ok, false);
    if (!intake.ok) assert.equal(intake.error.code, '42501');

    const grantBeforeIntake = await asUser(alice, async () => (await grant('personal_training')).rows[0]);
    await first.query('begin');
    const accepted = (await first.query(insert, [alice])).rows[0];
    const pendingRevoke = observe(second.query("select * from public.set_consent('personal_training',false,'2026.1',$1)", [grantBeforeIntake.revision]));
    await waitForLock(pid);
    await first.query('commit');
    const revoked = await pendingRevoke;
    assert.equal(revoked.ok, true);
    if (revoked.ok) {
      assert.equal(revoked.value.rows[0].granted, false);
      assert.equal(Number(revoked.value.rows[0].revision), Number(accepted.personal_training_consent_revision) + 1);
    }
    assert.equal(accepted.ingestion_trust, 'unverified');
    await assert.rejects(() => second.query(insert, [alice]), (error: any) => error.code === '42501');
  } finally {
    // Roll back the lock holder first so any queued second statement can finish.
    await first.query('rollback');
    await second.query('rollback');
    await first.end(); await second.end();
  }
});

test('account deletion cascades user-owned product rows', async () => {
  await db.query('delete from auth.users where id=$1', [alice]);
  for (const table of tables.filter(t => !['model_registry','feature_flag_definitions'].includes(t))) {
    assert.equal((await db.query(`select * from public.${table} where ${table === 'profiles' ? 'id' : 'user_id'}=$1`, [alice])).rows.length, 0, table);
  }
});
