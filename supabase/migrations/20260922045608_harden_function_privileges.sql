-- Hosted Supabase can grant function EXECUTE directly to client roles through
-- default privileges. Revoking PUBLIC alone does not remove those direct grants.
begin;

revoke all on function public.set_updated_at(), public.prevent_session_mutation(),
  jarvis_private.handle_new_user(), jarvis_private.stamp_consent(),
  jarvis_private.stamp_session_consent() from public, anon, authenticated;

revoke all on function public.has_consent(uuid, public.consent_purpose)
  from public, anon, authenticated;
grant execute on function public.has_consent(uuid, public.consent_purpose)
  to authenticated;

-- PostgreSQL's built-in PUBLIC function grant is global: a schema-scoped revoke
-- cannot cancel it. Remove that default, then remove Supabase's public-schema
-- client grants. Future API objects must receive explicit reviewed grants.
-- Existing service_role grants and object ownership remain unchanged.
alter default privileges for role postgres revoke execute on functions from public;
alter default privileges for role postgres in schema public
  revoke all on functions from public, anon, authenticated;
alter default privileges for role postgres in schema public
  revoke all on tables from public, anon, authenticated;
alter default privileges for role postgres in schema public
  revoke all on sequences from public, anon, authenticated;

commit;
