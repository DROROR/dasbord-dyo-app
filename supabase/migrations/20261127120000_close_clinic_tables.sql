-- Tables another system (the clinic / GoHighLevel agent) created in this
-- project were open to the public anon key: appointments without RLS, and
-- clinic_calendar_configs (which holds GHL API tokens) behind a policy that
-- allowed every role. That system writes with the service_role key, which
-- bypasses RLS and these grants, so closing them changes nothing for it.

alter table public.appointments enable row level security;
revoke all on table public.appointments from anon, authenticated;

drop policy if exists "Service role full access" on public.clinic_calendar_configs;
revoke all on table public.clinic_calendar_configs from anon, authenticated;

revoke all on table public.elevenlabs_agent_configs from anon, authenticated;

-- Already without grants and empty; their allow-everything policies go too.
drop policy if exists "members_own_interactions" on public.mxb_exchange_interactions;
drop policy if exists "service_role_all" on public.mxb_member_messages;

-- security_invoker views already apply the clients RLS; anon has no use for them.
revoke all on public.client_for_phone, public.client_phone_directory, public.duplicate_clients from anon;

-- A table created here later starts closed to the anon key.
alter default privileges for role postgres in schema public revoke all on tables from anon;
