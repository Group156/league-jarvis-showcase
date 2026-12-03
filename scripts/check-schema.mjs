import { readFile } from 'node:fs/promises';

const root = new URL('..', import.meta.url);
const migration = await readFile(new URL('supabase/migrations/20260922045145_product_core.sql', root), 'utf8');

const tables = [
  'profiles',
  'privacy_consents',
  'game_sessions',
  'model_registry',
  'personal_model_profiles',
  'feature_flag_definitions',
  'feature_flag_assignments',
  'entitlements',
  'data_requests',
];

for (const table of tables) {
  if (!new RegExp(`create table public\\.${table}\\b`).test(migration)) {
    throw new Error(`missing table: ${table}`);
  }
  if (!new RegExp(`alter table public\\.${table} enable row level security`).test(migration)) {
    throw new Error(`RLS is not enabled: ${table}`);
  }
  if (!new RegExp(`alter table public\\.${table} force row level security`).test(migration)) {
    throw new Error(`RLS is not forced: ${table}`);
  }
}

for (const marker of [
  'auth.uid()',
  'public.has_consent',
  'security definer',
  'security invoker',
  'revoke all on function public.has_consent(uuid, public.consent_purpose) from public',
  "set search_path = ''",
  'product_analytics_consent boolean not null',
]) {
  if (!migration.toLowerCase().includes(marker.toLowerCase())) {
    throw new Error(`missing security/consent marker: ${marker}`);
  }
}

for (const forbidden of [
  'create table public.telemetry',
  'create table public.raw_events',
  'create table public.game_events',
  'service_role key',
]) {
  if (migration.toLowerCase().includes(forbidden)) {
    throw new Error(`forbidden firehose or credential content: ${forbidden}`);
  }
}

if (/metrics\s+jsonb|events\s+jsonb|trajectory\s+jsonb/i.test(migration)) {
  throw new Error('unbounded JSON telemetry field detected');
}

console.log(`schema policy check passed (${tables.length} public tables; RLS statements present; runtime tests required)`);
