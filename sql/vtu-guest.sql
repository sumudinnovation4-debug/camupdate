-- Camplugie guest checkout for airtime & data — run ONCE in Supabase → SQL Editor (after vtu-orders.sql). Safe to run again.
-- Guest orders have no account: user_id is NULL, the buyer's phone is kept for the receipt / later history,
-- and a secret guest_token (given only to the browser that placed the order) proves ownership.
alter table public.vtu_orders alter column user_id drop not null;
alter table public.vtu_orders add column if not exists is_guest    boolean not null default false;
alter table public.vtu_orders add column if not exists guest_phone text;     -- buyer's phone (receipt + history after sign-up)
alter table public.vtu_orders add column if not exists guest_token text;     -- secret, never returned by any list endpoint
alter table public.vtu_orders add column if not exists txn_ref     text;     -- customer-facing Transaction ID, e.g. CP-7K3M9X2QWD
create unique index if not exists vtu_orders_txn_ref_uq on public.vtu_orders (txn_ref) where txn_ref is not null;
create index if not exists vtu_orders_guest_phone_idx on public.vtu_orders (guest_phone, created_at desc) where is_guest;
-- RLS is unchanged: the existing policy only lets a signed-in user read rows where user_id = their id, so guest rows
-- (user_id NULL) are invisible to the app's own database access. Guests and "past guest orders" go through the server.
