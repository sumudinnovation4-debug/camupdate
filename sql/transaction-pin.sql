-- Run ONCE in Supabase → SQL Editor (safe to re-run). Transaction PIN for spending from the wallet
-- (airtime, data, bills, paying for orders with the wallet, sending money, withdrawals).
-- Guests who pay directly with Paystack never touch this table.
create table if not exists public.transaction_pins (
  user_id         uuid primary key references auth.users(id) on delete cascade,
  pin_hash        text not null,            -- scrypt hash, never the PIN itself
  salt            text not null,
  failed_attempts int  not null default 0,  -- wrong tries since the last correct PIN
  locked_until    timestamptz,              -- set after 5 wrong tries
  updated_at      timestamptz not null default now()
);
alter table public.transaction_pins enable row level security;   -- no policies: only the server (service role) can read or write
