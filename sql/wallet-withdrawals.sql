-- Run ONCE in Supabase → SQL Editor. Withdrawal history with fee (1.5%, max ₦300).
create table if not exists public.wallet_withdrawals (
  id                   uuid primary key default gen_random_uuid(),
  user_id              uuid not null references auth.users(id) on delete cascade,
  reference            text unique not null,
  status               text not null default 'pending' check (status in ('pending','success','failed')),
  withdrawal_amount    bigint not null,          -- kobo, what the user asked to withdraw
  withdrawal_fee       bigint not null,          -- kobo, 1.5% capped at 30000
  net_amount           bigint not null,          -- kobo, what reaches the bank
  bank_name            text,
  account_number_last4 text,
  account_name         text,
  created_at           timestamptz not null default now(),
  updated_at           timestamptz not null default now()
);
create index if not exists wallet_withdrawals_user_idx on public.wallet_withdrawals (user_id, created_at desc);
alter table public.wallet_withdrawals enable row level security;
drop policy if exists "own withdrawals" on public.wallet_withdrawals;
create policy "own withdrawals" on public.wallet_withdrawals for select using (auth.uid() = user_id);
-- inserts/updates happen only from the server (service role), so no insert/update policy is needed.
