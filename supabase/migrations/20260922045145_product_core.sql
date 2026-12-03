-- League Jarvis product core (metadata only).
--
-- This migration intentionally does not create a gameplay telemetry/event table.
-- High-volume observations and model-training artifacts belong in a separately
-- governed analytical/object store. Postgres stores account, consent, bounded
-- session summaries, model lineage, flags, and entitlements only.

begin;

-- gen_random_uuid is built into supported Postgres; no extension needed.
create schema if not exists jarvis_private;
revoke all on schema jarvis_private from public, anon, authenticated;

create type public.consent_purpose as enum (
  'local_recording', 'personal_training', 'global_training', 'diagnostics',
  'product_analytics', 'selective_clips', 'marketing'
);

create type public.model_scope as enum ('global', 'personal');
create type public.model_status as enum ('candidate', 'shadow', 'canary', 'active', 'retired');
create type public.entitlement_status as enum ('trialing', 'active', 'past_due', 'canceled', 'expired');

create or replace function public.set_updated_at()
returns trigger
language plpgsql
security invoker
set search_path = ''
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

create table public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  display_name text check (display_name is null or char_length(display_name) between 1 and 64),
  region text check (region is null or region ~ '^[a-zA-Z0-9_-]{1,32}$'),
  timezone text check (timezone is null or char_length(timezone) between 1 and 64),
  onboarding_completed_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create or replace function jarvis_private.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.profiles (id)
  values (new.id)
  on conflict (id) do nothing;
  return new;
end;
$$;

-- Trigger functions are not an API. Do not leave their default PUBLIC execute
-- privilege enabled; the auth trigger still invokes this as its owner.
revoke all on function jarvis_private.handle_new_user() from public;

create trigger jarvis_on_auth_user_created
  after insert on auth.users
  for each row execute function jarvis_private.handle_new_user();

create trigger profiles_set_updated_at
  before update on public.profiles
  for each row execute function public.set_updated_at();

create table public.privacy_consents (
  user_id uuid not null references public.profiles(id) on delete cascade,
  purpose public.consent_purpose not null,
  granted boolean not null,
  consent_version text not null check (consent_version ~ '^[A-Za-z0-9._-]{1,64}$'),
  source text not null default 'settings' check (source in ('onboarding', 'settings', 'support', 'system')),
  revision bigint not null default 1 check (revision > 0),
  recorded_at timestamptz not null default now(),
  revoked_at timestamptz,
  primary key (user_id, purpose),
  check ((granted and revoked_at is null) or (not granted and revoked_at is not null))
);

create or replace function jarvis_private.stamp_consent()
returns trigger language plpgsql security invoker set search_path = '' as $$
begin
  new.recorded_at = clock_timestamp();
  new.revoked_at = case when new.granted then null else new.recorded_at end;
  new.revision = case when tg_op = 'INSERT' then 1 else old.revision + 1 end;
  return new;
end;
$$;
revoke all on function jarvis_private.stamp_consent() from public, anon, authenticated;
create trigger consents_stamp before insert or update on public.privacy_consents
  for each row execute function jarvis_private.stamp_consent();

-- One authenticated write boundary. Revision 0 means the purpose has never
-- been recorded. Revocations remain as tombstones; stale clients must reload
-- rather than silently replaying grants after a revocation.
create or replace function public.set_consent(
  requested_purpose public.consent_purpose,
  requested_granted boolean,
  requested_version text,
  expected_revision bigint,
  requested_source text default 'settings'
)
returns public.privacy_consents
language plpgsql security definer set search_path = '' as $$
declare
  subject uuid := auth.uid();
  current_row public.privacy_consents;
begin
  if subject is null then
    raise exception 'authentication required' using errcode = '42501';
  end if;
  if requested_purpose is null or requested_granted is null
     or requested_version is null or requested_version !~ '^[A-Za-z0-9._-]{1,64}$'
     or expected_revision is null or expected_revision < 0
     or requested_source is null or requested_source not in ('onboarding', 'settings') then
    raise exception 'invalid consent request' using errcode = '22023';
  end if;
  -- Shared per-user lock order with intake; also serializes first-row creation.
  perform 1 from public.profiles where id = subject for update;
  if not found then
    raise exception 'profile unavailable' using errcode = '42501';
  end if;
  select * into current_row from public.privacy_consents
    where user_id = subject and purpose = requested_purpose for update;
  if coalesce(current_row.revision, 0) <> expected_revision then
    raise exception 'consent revision conflict; reload current consent' using errcode = '40001';
  end if;
  insert into public.privacy_consents(user_id, purpose, granted, consent_version, source)
    values(subject, requested_purpose, requested_granted, requested_version, requested_source)
    on conflict(user_id, purpose) do update set
      granted = excluded.granted, consent_version = excluded.consent_version, source = excluded.source
    returning * into current_row;
  return current_row;
end;
$$;
revoke all on function public.set_consent(public.consent_purpose, boolean, text, bigint, text)
  from public, anon, authenticated;
grant execute on function public.set_consent(public.consent_purpose, boolean, text, bigint, text)
  to authenticated;

create or replace function public.has_consent(
  subject uuid,
  requested_purpose public.consent_purpose
)
returns boolean
language sql
stable
security invoker
set search_path = ''
as $$
  select exists (
    select 1
    from public.privacy_consents
    where user_id = subject
      and purpose = requested_purpose
      and granted = true
      and revoked_at is null
  );
$$;

-- The helper is used by RLS below, but must not become a cross-user consent
-- oracle for unauthenticated callers. Invoker RLS limits reads to auth.uid().
revoke all on function public.has_consent(uuid, public.consent_purpose) from public;
grant execute on function public.has_consent(uuid, public.consent_purpose) to authenticated;

create table public.game_sessions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.profiles(id) on delete cascade,
  client_session_id uuid not null,
  patch text not null check (patch ~ '^[0-9]{1,3}\.[0-9]{1,3}$'),
  queue_name text check (queue_name is null or char_length(queue_name) between 1 and 48),
  champion_key text check (champion_key is null or champion_key ~ '^[A-Za-z0-9_.-]{1,64}$'),
  role_key text check (role_key is null or role_key in ('top', 'jungle', 'middle', 'bottom', 'support', 'unknown')),
  outcome text check (outcome is null or outcome in ('win', 'loss', 'remake', 'unknown')),
  started_at timestamptz not null,
  ended_at timestamptz,
  duration_seconds integer check (duration_seconds is null or duration_seconds between 0 and 10800),
  kills smallint check (kills is null or kills between 0 and 255),
  deaths smallint check (deaths is null or deaths between 0 and 255),
  assists smallint check (assists is null or assists between 0 and 255),
  cs integer check (cs is null or cs between 0 and 5000),
  damage_to_champions integer check (damage_to_champions is null or damage_to_champions between 0 and 10000000),
  vision_score integer check (vision_score is null or vision_score between 0 and 10000),
  product_analytics_consent boolean not null,
  personal_training_consent boolean not null default false,
  ingestion_trust text not null default 'unverified' check (ingestion_trust in ('unverified', 'verified', 'rejected')),
  global_training_consent boolean not null default false,
  product_analytics_consent_version text check (product_analytics_consent_version ~ '^[A-Za-z0-9._-]{1,64}$'),
  product_analytics_consent_revision bigint check (product_analytics_consent_revision > 0),
  personal_training_consent_version text check (personal_training_consent_version ~ '^[A-Za-z0-9._-]{1,64}$'),
  personal_training_consent_revision bigint check (personal_training_consent_revision > 0),
  global_training_consent_version text check (global_training_consent_version ~ '^[A-Za-z0-9._-]{1,64}$'),
  global_training_consent_revision bigint check (global_training_consent_revision > 0),
  created_at timestamptz not null default now(),
  unique (user_id, client_session_id),
  check (ended_at is null or ended_at >= started_at),
  check (duration_seconds is null or ended_at is null or duration_seconds = floor(extract(epoch from (ended_at - started_at)))),
  check (product_analytics_consent or personal_training_consent or global_training_consent),
  check ((product_analytics_consent and product_analytics_consent_version is not null and product_analytics_consent_revision is not null) or (not product_analytics_consent and product_analytics_consent_version is null and product_analytics_consent_revision is null)),
  check ((personal_training_consent and personal_training_consent_version is not null and personal_training_consent_revision is not null) or (not personal_training_consent and personal_training_consent_version is null and personal_training_consent_revision is null)),
  check ((global_training_consent and global_training_consent_version is not null and global_training_consent_revision is not null) or (not global_training_consent and global_training_consent_version is null and global_training_consent_revision is null))
);

-- Snapshot only the purposes explicitly requested for this session. The profile
-- lock orders intake against consent changes, and consent rows are locked in enum
-- order. An intake committed first may remain after revoke; downstream use MUST
-- still recheck current consent and exact revision before materialization/training.
create or replace function jarvis_private.stamp_session_consent()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  purpose_key public.consent_purpose;
  consent_row public.privacy_consents;
  requested boolean;
begin
  if auth.uid() is null or new.user_id is distinct from auth.uid() then
    raise exception 'session owner must match caller' using errcode = '42501';
  end if;
  perform 1 from public.profiles where id = new.user_id for update;
  if not found then
    raise exception 'profile unavailable' using errcode = '42501';
  end if;
  new.ingestion_trust := 'unverified';
  new.product_analytics_consent_version := null;
  new.product_analytics_consent_revision := null;
  new.personal_training_consent_version := null;
  new.personal_training_consent_revision := null;
  new.global_training_consent_version := null;
  new.global_training_consent_revision := null;
  foreach purpose_key in array array['personal_training', 'global_training', 'product_analytics']::public.consent_purpose[] loop
    requested := case purpose_key
      when 'personal_training' then new.personal_training_consent
      when 'global_training' then new.global_training_consent
      when 'product_analytics' then new.product_analytics_consent end;
    if requested then
      select * into consent_row from public.privacy_consents
        where user_id = new.user_id and purpose = purpose_key for share;
      if not found or not consent_row.granted or consent_row.revoked_at is not null then
        raise exception 'current purpose consent required' using errcode = '42501';
      end if;
      case purpose_key
        when 'personal_training' then
          new.personal_training_consent_version := consent_row.consent_version;
          new.personal_training_consent_revision := consent_row.revision;
        when 'global_training' then
          new.global_training_consent_version := consent_row.consent_version;
          new.global_training_consent_revision := consent_row.revision;
        when 'product_analytics' then
          new.product_analytics_consent_version := consent_row.consent_version;
          new.product_analytics_consent_revision := consent_row.revision;
      end case;
    end if;
  end loop;
  return new;
end;
$$;
revoke all on function jarvis_private.stamp_session_consent() from public, anon, authenticated;
create trigger game_sessions_stamp_consent before insert on public.game_sessions
  for each row execute function jarvis_private.stamp_session_consent();

create or replace function public.prevent_session_mutation()
returns trigger
language plpgsql
security invoker
set search_path = ''
as $$
begin
  if new.user_id <> old.user_id
     or new.client_session_id <> old.client_session_id
     or new.started_at <> old.started_at
     or new.product_analytics_consent <> old.product_analytics_consent
     or new.personal_training_consent <> old.personal_training_consent
     or new.global_training_consent <> old.global_training_consent
     or row(new.product_analytics_consent_version, new.product_analytics_consent_revision,
            new.personal_training_consent_version, new.personal_training_consent_revision,
            new.global_training_consent_version, new.global_training_consent_revision)
        is distinct from
        row(old.product_analytics_consent_version, old.product_analytics_consent_revision,
            old.personal_training_consent_version, old.personal_training_consent_revision,
            old.global_training_consent_version, old.global_training_consent_revision) then
    raise exception 'immutable session identity or consent snapshot';
  end if;
  return new;
end;
$$;

create trigger game_sessions_immutable_identity
  before update on public.game_sessions
  for each row execute function public.prevent_session_mutation();

create table public.model_registry (
  id uuid primary key default gen_random_uuid(),
  scope public.model_scope not null,
  model_key text not null check (model_key ~ '^[a-z][a-z0-9_.-]{1,63}$'),
  version text not null check (version ~ '^[A-Za-z0-9._-]{1,64}$'),
  patch_min text check (patch_min is null or patch_min ~ '^[0-9]{1,3}\.[0-9]{1,3}$'),
  patch_max text check (patch_max is null or patch_max ~ '^[0-9]{1,3}\.[0-9]{1,3}$'),
  status public.model_status not null default 'candidate',
  artifact_ref text not null check (char_length(artifact_ref) between 1 and 512),
  feature_schema_version text not null check (feature_schema_version ~ '^[A-Za-z0-9._-]{1,64}$'),
  calibration_version text not null check (calibration_version ~ '^[A-Za-z0-9._-]{1,64}$'),
  created_at timestamptz not null default now(),
  activated_at timestamptz,
  retired_at timestamptz,
  unique (model_key, version)
);

create table public.personal_model_profiles (
  user_id uuid not null references public.profiles(id) on delete cascade,
  champion_key text not null check (champion_key ~ '^[A-Za-z0-9_.-]{1,64}$'),
  model_id uuid not null references public.model_registry(id),
  sample_count integer not null default 0 check (sample_count between 0 and 1000000000),
  reliability_score numeric(6,5) check (reliability_score is null or reliability_score between 0 and 1),
  calibration_version text not null check (calibration_version ~ '^[A-Za-z0-9._-]{1,64}$'),
  updated_at timestamptz not null default now(),
  primary key (user_id, champion_key)
);

create table public.feature_flag_definitions (
  key text primary key check (key ~ '^[a-z][a-z0-9_.-]{1,63}$'),
  description text not null check (char_length(description) between 1 and 512),
  enabled boolean not null default false,
  rollout_percent smallint not null default 0 check (rollout_percent between 0 and 100),
  config_version text not null check (config_version ~ '^[A-Za-z0-9._-]{1,64}$'),
  updated_at timestamptz not null default now()
);

create table public.feature_flag_assignments (
  user_id uuid not null references public.profiles(id) on delete cascade,
  flag_key text not null references public.feature_flag_definitions(key) on delete cascade,
  variant text not null check (variant ~ '^[A-Za-z0-9_.-]{1,64}$'),
  assigned_at timestamptz not null default now(),
  primary key (user_id, flag_key)
);

create table public.entitlements (
  user_id uuid primary key references public.profiles(id) on delete cascade,
  plan_key text not null check (plan_key ~ '^[a-z][a-z0-9_.-]{1,63}$'),
  status public.entitlement_status not null,
  source text not null check (source in ('stripe', 'grant', 'internal')),
  current_period_end timestamptz,
  updated_at timestamptz not null default now()
);

create table public.data_requests (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.profiles(id) on delete cascade,
  request_type text not null check (request_type in ('export', 'deletion')),
  status text not null default 'requested' check (status in ('requested', 'processing', 'completed', 'rejected')),
  requested_at timestamptz not null default now(),
  completed_at timestamptz,
  check ((status = 'completed') = (completed_at is not null))
);

-- Every table in the exposed public schema is deny-by-default unless a policy
-- below explicitly grants the minimum user-owned operation.
alter table public.profiles enable row level security;
alter table public.profiles force row level security;
alter table public.privacy_consents enable row level security;
alter table public.privacy_consents force row level security;
alter table public.game_sessions enable row level security;
alter table public.game_sessions force row level security;
alter table public.model_registry enable row level security;
alter table public.model_registry force row level security;
alter table public.personal_model_profiles enable row level security;
alter table public.personal_model_profiles force row level security;
alter table public.feature_flag_definitions enable row level security;
alter table public.feature_flag_definitions force row level security;
alter table public.feature_flag_assignments enable row level security;
alter table public.feature_flag_assignments force row level security;
alter table public.entitlements enable row level security;
alter table public.entitlements force row level security;
alter table public.data_requests enable row level security;
alter table public.data_requests force row level security;

create policy profiles_select_own on public.profiles for select to authenticated
  using (id = (select auth.uid()));
create policy profiles_update_own on public.profiles for update to authenticated
  using (id = (select auth.uid())) with check (id = (select auth.uid()));

create policy consents_select_own on public.privacy_consents for select to authenticated
  using (user_id = (select auth.uid()));
create policy sessions_select_own on public.game_sessions for select to authenticated
  using (user_id = (select auth.uid()));
create policy sessions_insert_with_consent on public.game_sessions for insert to authenticated
  with check (
    user_id = (select auth.uid())
    and ingestion_trust = 'unverified'
    and (not product_analytics_consent or public.has_consent((select auth.uid()), 'product_analytics'))
    and (not personal_training_consent or public.has_consent((select auth.uid()), 'personal_training'))
    and (not global_training_consent or public.has_consent((select auth.uid()), 'global_training'))
  );
create policy sessions_delete_own on public.game_sessions for delete to authenticated
  using (user_id = (select auth.uid()));

-- Model registry and flag definitions intentionally have no client policies.
-- Assignments/entitlements expose only the current user's product metadata.
create policy personal_models_select_own on public.personal_model_profiles for select to authenticated
  using (user_id = (select auth.uid()));
create policy flag_assignments_select_own on public.feature_flag_assignments for select to authenticated
  using (user_id = (select auth.uid()));
create policy entitlements_select_own on public.entitlements for select to authenticated
  using (user_id = (select auth.uid()));

create policy data_requests_select_own on public.data_requests for select to authenticated
  using (user_id = (select auth.uid()));
create policy data_requests_insert_own on public.data_requests for insert to authenticated
  with check (user_id = (select auth.uid()) and status = 'requested' and completed_at is null);

create index game_sessions_user_started_idx on public.game_sessions (user_id, started_at desc);
create index data_requests_user_requested_idx on public.data_requests (user_id, requested_at desc);

revoke all on function public.set_updated_at() from public;
revoke all on function jarvis_private.handle_new_user() from public;
revoke all on function public.prevent_session_mutation() from public;
revoke all on function public.has_consent(uuid, public.consent_purpose) from public;
grant execute on function public.has_consent(uuid, public.consent_purpose) to authenticated;

-- Remove inherited default table grants, including TRUNCATE (which bypasses RLS).
revoke all on table public.profiles, public.privacy_consents, public.game_sessions,
  public.model_registry, public.personal_model_profiles, public.feature_flag_definitions,
  public.feature_flag_assignments, public.entitlements, public.data_requests
  from public, anon, authenticated;
grant usage on schema public to authenticated;
grant select on public.profiles, public.privacy_consents, public.game_sessions,
  public.personal_model_profiles, public.feature_flag_assignments, public.entitlements,
  public.data_requests to authenticated;
grant update (display_name, region, timezone, onboarding_completed_at)
  on public.profiles to authenticated;
-- Consent mutation is available only through set_consent, never direct table writes.
grant insert (user_id, client_session_id, patch, queue_name, champion_key, role_key,
  outcome, started_at, ended_at, duration_seconds, kills, deaths, assists, cs,
  damage_to_champions, vision_score, product_analytics_consent, personal_training_consent,
  global_training_consent), delete on public.game_sessions to authenticated;
grant insert (user_id, request_type) on public.data_requests to authenticated;
-- Billing/model/worker updates remain server-only. Never expose this credential in clients.
grant all on table public.profiles, public.privacy_consents, public.game_sessions,
  public.model_registry, public.personal_model_profiles, public.feature_flag_definitions,
  public.feature_flag_assignments, public.entitlements, public.data_requests to service_role;

commit;
