-- Run ONCE in Supabase → SQL Editor, BEFORE deploying the Bachs deposits update. Safe to re-run.
-- Deposits come in through ONE permanent Bachs virtual account (NGN). Bachs gives one number per account, not per
-- customer, so each user gets a personal reference CODE to put in the transfer narration; deposits are matched on that.

-- The platform's virtual account, cached so we don't ask Bachs on every wallet open. `live` keeps sandbox and live apart
-- (a sandbox number must never be shown once the live key is in).
create table if not exists public.bachs_virtual_accounts (
  currency       text not null,
  live           boolean not null,
  va_id          text not null,
  account_number text not null,
  account_name   text,
  bank_name      text,
  bank_code      text,
  status         text,
  created_at     timestamptz not null default now(),
  primary key (currency, live)
);
alter table public.bachs_virtual_accounts enable row level security;   -- no policies: service role only

-- One personal deposit code per user (e.g. CP7K2M9Q), shown on the deposit screen.
create table if not exists public.deposit_codes (
  user_id    uuid primary key references auth.users(id) on delete cascade,
  code       text not null unique,
  created_at timestamptz not null default now()
);
alter table public.deposit_codes enable row level security;            -- no policies: service role only

-- Sender bank accounts we have already tied to a user (learned from a deposit that carried their code), so their next
-- deposit is credited even if they forget the code. Only used when exactly ONE user is tied to that sender account.
create table if not exists public.deposit_payers (
  payer_key   text not null,            -- "<sender_bank_code>:<sender_account_number>"
  user_id     uuid not null references auth.users(id) on delete cascade,
  sender_name text,
  created_at  timestamptz not null default now(),
  primary key (payer_key, user_id)
);
create index if not exists deposit_payers_key_idx on public.deposit_payers (payer_key);
alter table public.deposit_payers enable row level security;           -- no policies: service role only

-- Every deposit Bachs tells us about (collection.succeeded), keyed by charge_id so one deposit can only ever be credited once.
-- status: received (just arrived) → credited, or review (needs a person: no match, unclear match, or over the deposit limit).
create table if not exists public.bachs_deposits (
  charge_id             text primary key,
  event_id              text,
  status                text not null default 'received' check (status in ('received','credited','review')),
  review_reason         text,
  user_id               uuid references auth.users(id),   -- who it was credited to (or the suggested match while in review)
  matched_by            text,                              -- code | payer | admin
  amount_kobo           bigint not null,
  settlement_kobo       bigint,
  fee_kobo              bigint,
  currency              text not null default 'NGN',
  sender_name           text,
  sender_bank           text,
  sender_bank_code      text,
  sender_account_number text,
  narration             text,
  session_id            text,
  resolved_by           uuid references auth.users(id),
  credited_at           timestamptz,
  created_at            timestamptz not null default now(),
  updated_at            timestamptz not null default now()
);
create index if not exists bachs_deposits_status_idx on public.bachs_deposits (status, created_at desc);
create index if not exists bachs_deposits_user_idx   on public.bachs_deposits (user_id, created_at desc);
alter table public.bachs_deposits enable row level security;           -- no policies: service role only

-- Credits ONE deposit to ONE user, atomically: lock the deposit row, add to the wallet, write the ledger row, mark it
-- credited — all in a single transaction, so a retry, a replayed webhook or a double click can never credit it twice.
create or replace function public.bachs_credit_deposit(p_charge_id text, p_user_id uuid, p_matched_by text, p_resolved_by uuid default null)
returns text language plpgsql security definer set search_path = public as $$
declare d bachs_deposits;
begin
  select * into d from bachs_deposits where charge_id = p_charge_id for update;
  if not found then raise exception 'DEPOSIT_NOT_FOUND'; end if;
  if d.status = 'credited' then return 'already'; end if;
  if d.currency <> 'NGN' or d.amount_kobo <= 0 then raise exception 'BAD_DEPOSIT'; end if;
  perform pg_advisory_xact_lock(hashtext(p_user_id::text));
  insert into wallets (user_id, balance_kobo, updated_at)
    select p_user_id, 0, now() where not exists (select 1 from wallets where user_id = p_user_id);
  update wallets set balance_kobo = balance_kobo + d.amount_kobo, updated_at = now() where user_id = p_user_id;
  insert into wallet_transactions (user_id, type, amount_kobo, note, reference)
    values (p_user_id, 'wallet_topup', d.amount_kobo, 'Bank transfer deposit', 'bachs_dep_' || d.charge_id);
  update bachs_deposits set status = 'credited', user_id = p_user_id, matched_by = p_matched_by, resolved_by = p_resolved_by,
    review_reason = null, credited_at = now(), updated_at = now() where charge_id = p_charge_id;
  return 'credited';
end $$;
revoke all on function public.bachs_credit_deposit(text,uuid,text,uuid) from public, anon, authenticated;
grant execute on function public.bachs_credit_deposit(text,uuid,text,uuid) to service_role;
