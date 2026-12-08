-- ============================================================================================
-- Camplugie BILLS (Electricity + Cable TV via Peyflex) — with GUEST checkout.
-- Run ONCE in Supabase → SQL Editor → New query → paste everything → Run.   Safe to run again.
-- It works whether or not you ran the older sql/bills-peyflex.sql before (this file replaces it).
-- Amounts in this table are in NAIRA (wallets elsewhere are in kobo).
-- ============================================================================================

-- 1) the table (created only if it does not exist yet)
create table if not exists public.bills_transactions (
  id            uuid primary key default gen_random_uuid(),
  user_id       uuid references auth.users(id),                  -- NULL for guest orders
  reference     text not null unique,
  service_type  text not null check (service_type in ('cable','electricity')),
  provider      text not null,                                   -- dstv | gotv | startimes  /  kaduna-electric, ikeja-electric …
  iuc_or_meter  text not null,
  plan_code     text not null,
  customer_name text,
  base_amount   numeric(12,2) not null check (base_amount > 0),
  fee           numeric(12,2) not null,
  total_amount  numeric(12,2) not null,
  phone         text not null,
  status        text not null default 'AWAITING_PAYMENT',
  peyflex_reference text, token text, peyflex_response_json jsonb,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now()
);

-- 2) guests: user_id optional + the extra columns
alter table public.bills_transactions alter column user_id drop not null;
alter table public.bills_transactions add column if not exists is_guest          boolean not null default false;
alter table public.bills_transactions add column if not exists guest_phone       text;     -- buyer's phone (receipt + history after sign-up)
alter table public.bills_transactions add column if not exists guest_token       text;     -- secret held only by the buyer's browser; never returned by any list
alter table public.bills_transactions add column if not exists txn_ref           text;     -- customer-facing Transaction ID, e.g. CP-7K3M9X2QWD
alter table public.bills_transactions add column if not exists paystack_reference text;    -- card / transfer payments
alter table public.bills_transactions add column if not exists payment_method    text;     -- 'wallet' | 'paystack'
alter table public.bills_transactions add column if not exists pay_channel       text;     -- guests: 'card' | 'transfer'
alter table public.bills_transactions add column if not exists refunded          boolean not null default false;
alter table public.bills_transactions add column if not exists plan_label        text;     -- e.g. "Kaduna Electricity Distribution" / "Basic (Antenna) = N4000 (1 Month)"
alter table public.bills_transactions add column if not exists meter_type        text;     -- prepaid | postpaid (electricity)
alter table public.bills_transactions add column if not exists provider_note     text;     -- last provider message (admin only)

-- 3) new status flow:  AWAITING_PAYMENT → PAID → PENDING → SUCCESS | FAILED → REFUNDED
alter table public.bills_transactions alter column status set default 'AWAITING_PAYMENT';
alter table public.bills_transactions drop constraint if exists bills_transactions_status_check;
alter table public.bills_transactions add constraint bills_transactions_status_check
  check (status in ('AWAITING_PAYMENT','PAID','PENDING','SUCCESS','FAILED','REFUNDED'));

-- 4) indexes (the unique ones stop one Paystack payment from ever being used for two bills)
create unique index if not exists bills_txn_ref_uq        on public.bills_transactions (txn_ref) where txn_ref is not null;
create unique index if not exists bills_paystack_ref_uq   on public.bills_transactions (paystack_reference) where paystack_reference is not null;
create index        if not exists bills_user_idx          on public.bills_transactions (user_id, created_at desc);
create index        if not exists bills_guest_phone_idx   on public.bills_transactions (guest_phone, created_at desc) where is_guest;
create index        if not exists bills_open_status_idx   on public.bills_transactions (status) where status in ('PAID','PENDING');

-- 5) security: server only. No policies on purpose — the browser can never read or write this table
--    (the token and the guest secret live here). Everything goes through /api/wallet/bill-* using the service role key.
alter table public.bills_transactions enable row level security;

-- 6) the old database functions are no longer used (payment logic now lives in the API) — remove them
drop function if exists public.bill_begin(uuid,text,text,text,text,text,numeric,numeric,text,text);
drop function if exists public.bill_finish(uuid,text,text,text,jsonb);
