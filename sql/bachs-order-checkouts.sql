-- Run ONCE in Supabase -> SQL Editor. Safe to re-run.
-- Airtime / data / cable / electricity orders paid by bank transfer through a Bachs checkout (one-time account number per order).
create table if not exists public.bachs_order_checkouts (
  checkout_id text primary key,
  reference   text not null unique,
  order_type  text not null,
  order_id    text not null,
  amount_kobo bigint not null,
  status      text not null default 'open',
  checkout_url text,
  charge_id   text,
  paid_kobo   bigint,
  note        text,
  expires_at  timestamptz,
  paid_at     timestamptz,
  created_at  timestamptz not null default now()
);
create index if not exists bachs_order_checkouts_order_idx on public.bachs_order_checkouts (order_type, order_id, created_at desc);
create index if not exists bachs_order_checkouts_open_idx on public.bachs_order_checkouts (status, amount_kobo, created_at desc);
alter table public.bachs_order_checkouts enable row level security;
notify pgrst, 'reload schema';
