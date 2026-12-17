-- Run ONCE in Supabase → SQL Editor, BEFORE deploying the Bachs payout update. Safe to re-run.
-- Withdrawals are now paid out by Bachs (Kuda is gone). Paystack and Bachs both take deposits.

-- Saved bank accounts now carry the bank code Bachs uses. Accounts saved under Kuda have a Kuda code, which is
-- NOT valid on Bachs, so those users are asked to re-add their bank once (the app already shows this prompt).
alter table public.payout_recipients add column if not exists bachs_bank_code text;
alter table public.payout_recipients add column if not exists bachs_destination_id text;   -- the pd_… saved on the user's Bachs account
alter table public.payout_recipients add column if not exists bachs_destination_key text;   -- "<bank_code>:<account_number>" the destination was made for
alter table public.payout_recipients alter column paystack_recipient_code drop not null;

-- One Bachs connected account (acct_…) per user, created the first time they withdraw.
create table if not exists public.bachs_accounts (
  user_id    uuid primary key references auth.users(id) on delete cascade,
  account_id text not null unique,
  created_at timestamptz not null default now()
);
alter table public.bachs_accounts enable row level security;   -- no policies: service role only

-- Withdrawals: Bachs payout id, which Bachs account it ran on, and whether the money was swept back after a failure.
alter table public.wallet_withdrawals add column if not exists provider text not null default 'paystack';
alter table public.wallet_withdrawals add column if not exists provider_status text;
alter table public.wallet_withdrawals add column if not exists last_checked_at timestamptz;
alter table public.wallet_withdrawals add column if not exists provider_ref text;           -- Bachs payout id
alter table public.wallet_withdrawals add column if not exists bachs_account_id text;
alter table public.wallet_withdrawals add column if not exists bachs_destination_id text;
alter table public.wallet_withdrawals add column if not exists transferred boolean not null default false;  -- platform → user's Bachs account done
alter table public.wallet_withdrawals add column if not exists swept boolean not null default false;        -- money taken back after a failed payout
create index if not exists wallet_withdrawals_pending_idx on public.wallet_withdrawals (provider, created_at) where status = 'pending';

-- Audit trail of every Bachs money call (reference, raw response, outcome). Service role only.
create table if not exists public.bachs_requests (
  id           bigint generated always as identity primary key,
  reference    text not null,
  service_type text not null,
  http_status  int,
  response     jsonb,
  note         text,
  created_at   timestamptz not null default now()
);
create index if not exists bachs_requests_ref_idx on public.bachs_requests (reference, created_at desc);
alter table public.bachs_requests enable row level security;

-- Webhook deliveries are at-least-once: remember each event id so it is only ever handled once.
create table if not exists public.bachs_events (
  event_id    text primary key,
  type        text,
  received_at timestamptz not null default now()
);
alter table public.bachs_events enable row level security;

-- Super-admin disbursements to ANY bank account (paid from the Camplugie Bachs balance, not from a wallet).
create table if not exists public.admin_disbursements (
  id             uuid primary key default gen_random_uuid(),
  admin_id       uuid not null references auth.users(id),
  reference      text unique not null,
  amount_kobo    bigint not null,
  bank_code      text not null,
  bank_name      text,
  account_number text not null,
  account_name   text,
  narration      text,
  status         text not null default 'pending' check (status in ('pending','success','failed')),
  provider_ref   text,
  bachs_account_id text,
  bachs_destination_id text,
  transferred    boolean not null default false,
  swept          boolean not null default false,
  last_checked_at timestamptz,
  note           text,
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now()
);
alter table public.admin_disbursements enable row level security;   -- no policies: service role only
