-- Camplugie — one-time codes (OTP) for sign-up and withdrawals.
-- Run ONCE in Supabase → SQL Editor → New query → paste → Run. Safe to run again.

-- 1) The codes themselves. Only a hash of each code is kept. Nobody can read this table from the app:
--    row-level security is ON with no policies, so only the server (service role) can use it.
create table if not exists public.otp_codes (
  id           uuid primary key,
  purpose      text        not null,                 -- signup_email | signup_phone | withdraw
  target       text        not null,                 -- the email / phone / 'user:<id>' the code was filed under
  user_id      uuid,
  channel      text        not null default 'email', -- email | sms
  code_hash    text        not null,
  meta         jsonb       not null default '{}'::jsonb,
  attempts     int         not null default 0,
  ip_hash      text,
  expires_at   timestamptz not null,
  consumed_at  timestamptz,
  created_at   timestamptz not null default now()
);
create index if not exists otp_codes_lookup_idx on public.otp_codes (purpose, target, created_at desc);
create index if not exists otp_codes_ip_idx     on public.otp_codes (ip_hash, channel, created_at desc);
alter table public.otp_codes enable row level security;

-- 2) Which ONE thing each person verified (their email OR their phone). Withdrawal codes are sent here.
--    Also server-only, so nobody can point their own withdrawal codes at a different number.
create table if not exists public.verified_contacts (
  user_id     uuid primary key references auth.users(id) on delete cascade,
  kind        text not null check (kind in ('email','phone')),
  value       text not null,
  verified_at timestamptz not null default now()
);
create unique index if not exists verified_contacts_kind_value_idx on public.verified_contacts (kind, value);
alter table public.verified_contacts enable row level security;

-- 3) Tidy-up: codes older than a day are useless. (Optional — run by hand now and then, or ignore.)
-- delete from public.otp_codes where created_at < now() - interval '1 day';
