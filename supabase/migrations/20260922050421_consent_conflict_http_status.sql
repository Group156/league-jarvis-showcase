-- A stale user choice is an HTTP conflict, not a retryable serialization failure.
-- PostgREST 14 can repeatedly retry synthetic SQLSTATE 40001 RPC failures.
-- https://supabase.com/docs/guides/troubleshooting/high-cpu-and-infinite-transaction-retries-when-using-custom-error-codes-in-rpc-functions-77326b
begin;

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
    raise exception 'consent revision conflict; reload current consent' using errcode = 'PT409';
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


commit;
