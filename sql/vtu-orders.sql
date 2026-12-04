-- Camplugie airtime & data (AzaBazaar) — run ONCE in Supabase → SQL Editor. Safe to run again.
create table if not exists public.vtu_orders (
  id              uuid primary key default gen_random_uuid(),
  user_id         uuid not null references auth.users(id) on delete cascade,
  kind            text not null check (kind in ('airtime','data')),
  network         text not null check (network in ('mtn','airtel','glo','9mobile')),
  phone           text not null,
  plan_code       text,                       -- AzaBazaar plan code (data only), e.g. MT-0112
  plan_name       text,                       -- e.g. "1.5GB · 30 days"
  cost_kobo       bigint not null default 0,  -- what AzaBazaar charges us (never sent to the app)
  amount_kobo     bigint not null check (amount_kobo > 0), -- what the student pays
  status          text not null default 'awaiting_payment'
                  check (status in ('awaiting_payment','paid','processing','success','failed')),
  payment_method  text,                       -- 'wallet' | 'paystack'
  paystack_reference text,
  provider_ref    text,                       -- AzaBazaar transaction reference
  provider_note   text,                       -- last provider message (admin/debug only)
  refunded        boolean not null default false,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now()
);
create index if not exists vtu_orders_user_idx   on public.vtu_orders (user_id, created_at desc);
create index if not exists vtu_orders_status_idx on public.vtu_orders (status) where status in ('paid','processing');
create unique index if not exists vtu_orders_paystack_ref_uq on public.vtu_orders (paystack_reference) where paystack_reference is not null;

alter table public.vtu_orders enable row level security;
-- Students can only READ their own orders. All writes happen on the server (service role).
drop policy if exists "vtu_orders_select_own" on public.vtu_orders;
create policy "vtu_orders_select_own" on public.vtu_orders for select using (auth.uid() = user_id);

-- Wallet notifications: treat airtime/data purchases as money OUT ("Wallet debited"), not "credited".
create or replace function public.tg_wallet_tx() returns trigger language plpgsql security definer set search_path = public as $$
declare amt text := to_char((abs(coalesce(new.amount_kobo,0))/100.0), 'FM999,999,990');
begin
  perform public.cp_notify(new.user_id, 'wallet',
    case when new.type in ('withdrawal','withdraw','p2p_send','payment','vtu_purchase','wallet_purchase') then 'Wallet debited' else 'Wallet credited' end,
    '₦' || amt || coalesce(' — ' || new.note, ''),
    jsonb_build_object('wallet_tx', new.id, 'url', '/wallet.html'), null, 0);
  return new;
exception when others then return new; end $$;
