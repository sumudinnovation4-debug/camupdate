-- Run ONCE in Supabase → SQL Editor, BEFORE deploying the Kuda payout update. Safe to re-run.

-- Saved bank accounts now carry Kuda's bank code (the old Paystack recipient is no longer needed).
alter table public.payout_recipients add column if not exists kuda_bank_code text;
alter table public.payout_recipients alter column paystack_recipient_code drop not null;

-- Withdrawals: which provider paid it, why it ended as it did, and when we last asked Kuda about it.
alter table public.wallet_withdrawals add column if not exists provider text not null default 'paystack';
alter table public.wallet_withdrawals add column if not exists provider_status text;
alter table public.wallet_withdrawals add column if not exists last_checked_at timestamptz;
create index if not exists wallet_withdrawals_pending_idx
  on public.wallet_withdrawals (provider, created_at) where status = 'pending';

-- Audit trail of every Kuda money call (request reference, raw response, outcome). Service role only:
-- RLS is on and there are deliberately NO policies, so students and the browser can never read it.
create table if not exists public.kuda_requests (
  id           bigint generated always as identity primary key,
  reference    text not null,
  service_type text not null,
  http_status  int,
  response     jsonb,
  note         text,
  created_at   timestamptz not null default now()
);
create index if not exists kuda_requests_ref_idx on public.kuda_requests (reference, created_at desc);
alter table public.kuda_requests enable row level security;
