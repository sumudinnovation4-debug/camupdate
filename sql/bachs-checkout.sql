-- Run ONCE in Supabase → SQL Editor, AFTER sql/bachs-deposits.sql and BEFORE deploying the checkout funding update. Safe to re-run.
-- Wallet funding now goes through a Bachs hosted checkout (NGN_BANK_TRANSFER): every payment gets its OWN one-time account
-- number tied to the exact order, so no narration / reference code is needed. One row here per checkout we create.
create table if not exists public.bachs_checkouts (
  checkout_id  text primary key,
  reference    text not null unique,           -- our own reference, sent to Bachs and echoed back in the webhook
  user_id      uuid not null references auth.users(id) on delete cascade,
  amount_kobo  bigint not null check (amount_kobo > 0),
  checkout_url text,
  status       text not null default 'open' check (status in ('open','paid','expired','review')),
  expires_at   timestamptz,
  paid_at      timestamptz,
  created_at   timestamptz not null default now()
);
create index if not exists bachs_checkouts_user_idx on public.bachs_checkouts (user_id, created_at desc);
alter table public.bachs_checkouts enable row level security;          -- no policies: service role only

-- Checkout deposits are recorded in the same bachs_deposits table (so the review queue + the atomic credit function are reused).
alter table public.bachs_deposits add column if not exists checkout_id text;
alter table public.bachs_deposits add column if not exists reference text;
alter table public.bachs_deposits add column if not exists provider_charge_id text;
create unique index if not exists bachs_deposits_checkout_uq on public.bachs_deposits (checkout_id) where checkout_id is not null;
