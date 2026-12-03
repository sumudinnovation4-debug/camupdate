-- Camplugie Control Centre — run ONCE in Supabase → SQL Editor. Safe to run again.
-- (Every statement is "if not exists", nothing is dropped.)

-- 1) Roles -------------------------------------------------------------------------------
alter table public.profiles add column if not exists is_super_admin boolean not null default false;
alter table public.profiles add column if not exists is_banned boolean not null default false;
alter table public.profiles add column if not exists ban_reason text;

-- Make the main company account the super admin (it must already have signed up).
update public.profiles
   set is_admin = true, is_super_admin = true
 where lower(email) = lower('kamaldeenmuhammad11@gmail.com');

-- 2) Audit log: who did what, when. Only the server (service role) can read/write it. -----
create table if not exists public.admin_audit_log (
  id           uuid primary key default gen_random_uuid(),
  admin_id     uuid,
  admin_email  text,
  action       text not null,
  target_type  text,
  target_id    text,
  details      jsonb not null default '{}'::jsonb,
  created_at   timestamptz not null default now()
);
create index if not exists admin_audit_log_created_idx on public.admin_audit_log (created_at desc);
alter table public.admin_audit_log enable row level security;   -- no policies = nobody but the server

-- 3) Platform settings (kill switches etc.). Server-only as well. -------------------------
create table if not exists public.app_settings (
  key         text primary key,
  value       jsonb not null,
  updated_by  uuid,
  updated_at  timestamptz not null default now()
);
alter table public.app_settings enable row level security;
insert into public.app_settings (key, value) values
  ('withdrawals_enabled', 'true'::jsonb),
  ('min_withdrawal_naira', '100'::jsonb)
on conflict (key) do nothing;

-- 4) Reports (the app's "Report user" button writes here; the table did not exist before)
create table if not exists public.reports (
  id               uuid primary key default gen_random_uuid(),
  reporter_id      uuid references auth.users(id) on delete set null,
  reported_user_id uuid references auth.users(id) on delete set null,
  conversation_id  text,
  reason           text not null,
  status           text not null default 'open',
  resolved_by      uuid,
  resolved_at      timestamptz,
  resolution_note  text,
  created_at       timestamptz not null default now()
);
alter table public.reports add column if not exists status text not null default 'open';
alter table public.reports add column if not exists resolved_by uuid;
alter table public.reports add column if not exists resolved_at timestamptz;
alter table public.reports add column if not exists resolution_note text;
alter table public.reports enable row level security;
drop policy if exists "users can file reports" on public.reports;
create policy "users can file reports" on public.reports
  for insert to authenticated with check (reporter_id = auth.uid());
