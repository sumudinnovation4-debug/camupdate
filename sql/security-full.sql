-- =====================================================================================================
-- CAMPLUGIE — COMPLETE SECURITY SQL  (replaces security-lockdown.sql — do NOT run both)
-- Run ONCE in Supabase -> SQL Editor: paste everything, press Run. Safe to run again.
--
-- Your earlier sql/*.sql files (wallet, vtu, bills, bachs, PIN, OTP, admin) stay as they are. This file adds
-- everything that was still missing, in one go:
--
--   A. Helpers
--   B. Phone-login limiter table + payment records (lets Paystack's notification credit a top-up even if the browser tab is gone)
--   C. FOOD orders      - price is worked out by the database from the real listings; the browser can't edit it
--   D. ESCROW orders    - same for marketplace items and Swift deliveries
--   E. SWIFT            - delivery / pickup PINs move to a table only the BUYER can read (a runner could
--                         previously read the PIN in devtools and get paid without delivering);
--                         price is locked once a runner accepts
--   F. MONEY TABLES     - the browser can read its own rows but can never write
--   G. PROFILES         - nobody can make themselves admin / verified / ambassador or un-ban themselves
--   H. CHECK            - the last query shows every table and whether row-level security is on
--
-- The server (Vercel, service-role key) and this SQL editor are never restricted by these rules.
-- Test list at the bottom.
-- =====================================================================================================

-- ---------------------------------------------------------------------------------------------
-- A. HELPERS
-- ---------------------------------------------------------------------------------------------
create or replace function public.cp_is_browser() returns boolean
language sql stable as $$ select coalesce(auth.role(), '') in ('authenticated', 'anon') $$;

create or replace function public.cp_caller_is_admin() returns boolean
language sql stable security definer set search_path = public as $$
  select coalesce((select is_admin from public.profiles where id = auth.uid()), false)
$$;

-- ---------------------------------------------------------------------------------------------
-- B. PHONE-LOGIN LIMITER (used by /api/lookup-email-by-phone). Server only.
-- ---------------------------------------------------------------------------------------------
create table if not exists public.login_attempts (
  id         bigserial primary key,
  kind       text        not null,          -- 'phone' or 'ip'
  key        text        not null,
  created_at timestamptz not null default now()
);
create index if not exists login_attempts_lookup on public.login_attempts (kind, key, created_at desc);
alter table public.login_attempts enable row level security;   -- no policies = only the server can touch it

-- What each Paystack payment is for. Saved by the server when a payment starts, so the payment notification (webhook)
-- can still credit a wallet top-up / order when the popup drops its metadata or the person closes the tab after a bank transfer.
create table if not exists public.payment_intents (
  reference   text primary key,
  order_type  text        not null,
  order_id    text        not null,
  user_id     uuid,
  amount_kobo bigint,
  created_at  timestamptz not null default now()
);
alter table public.payment_intents enable row level security;   -- no policies = only the server can touch it

-- ---------------------------------------------------------------------------------------------
-- C. FOOD ORDERS
-- ---------------------------------------------------------------------------------------------
create or replace function public.cp_food_orders_before_insert() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  it jsonb; l record; q int; total numeric := 0; fixed jsonb := '[]'::jsonb;
begin
  if not public.cp_is_browser() then return new; end if;
  if new.buyer_id is distinct from auth.uid() then raise exception 'This order is not yours'; end if;
  if new.items is null or jsonb_typeof(new.items) <> 'array' or jsonb_array_length(new.items) = 0 then
    raise exception 'Order has no items';
  end if;
  for it in select * from jsonb_array_elements(new.items) loop
    begin q := (it->>'qty')::int; exception when others then q := null; end;
    if q is null or q < 1 or q > 100 then raise exception 'Invalid quantity'; end if;
    select price::numeric as price, seller_id into l from public.listings where id::text = (it->>'listing_id');
    if not found then raise exception 'Item no longer exists'; end if;
    if l.seller_id is distinct from new.seller_id then raise exception 'Item belongs to a different seller'; end if;
    if l.price is null or l.price <= 0 then raise exception 'Item has no valid price'; end if;
    total := total + l.price * q;
    fixed := fixed || jsonb_build_array(jsonb_set(it, '{price}', to_jsonb(l.price)));
  end loop;
  new.items := fixed;
  new.amount_kobo := round(total * 100);
  new.commission_kobo := 0;
  new.payout_kobo := new.amount_kobo;
  new.status := 'awaiting_payment';
  new.paystack_reference := null;
  new.payment_method := null;
  return new;
end $$;

drop trigger if exists cp_food_orders_bi on public.food_orders;
create trigger cp_food_orders_bi before insert on public.food_orders
  for each row execute function public.cp_food_orders_before_insert();

create or replace function public.cp_food_orders_before_update() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if not public.cp_is_browser() then return new; end if;
  if new.buyer_id is distinct from old.buyer_id or new.seller_id is distinct from old.seller_id
     or new.listing_id is distinct from old.listing_id or new.items is distinct from old.items
     or new.amount_kobo is distinct from old.amount_kobo or new.commission_kobo is distinct from old.commission_kobo
     or new.payout_kobo is distinct from old.payout_kobo
     or new.paystack_reference is distinct from old.paystack_reference
     or new.payment_method is distinct from old.payment_method then
    raise exception 'These order fields can only be changed by the server';
  end if;
  if new.status is distinct from old.status then
    -- the only status change the app makes from the browser: the vendor marks a paid order delivered
    if not (auth.uid() = old.seller_id and old.status = 'paid' and new.status = 'delivered') then
      raise exception 'Order status can only be changed by the server';
    end if;
  end if;
  return new;
end $$;

drop trigger if exists cp_food_orders_bu on public.food_orders;
create trigger cp_food_orders_bu before update on public.food_orders
  for each row execute function public.cp_food_orders_before_update();

-- ---------------------------------------------------------------------------------------------
-- D. ESCROW ORDERS (marketplace items + Swift deliveries)
-- ---------------------------------------------------------------------------------------------
create or replace function public.cp_escrow_before_insert() returns trigger
language plpgsql security definer set search_path = public as $$
declare l record; s record; q int;
begin
  if not public.cp_is_browser() then return new; end if;
  new.commission_kobo := 0;
  new.status := 'awaiting_payment';
  new.paystack_reference := null;
  new.payment_method := null;

  if new.kind = 'swift' then
    -- the delivery fee comes from the Swift order itself, never from a number the browser sends
    if new.buyer_id is distinct from auth.uid() then raise exception 'This order is not yours'; end if;
    select fee::numeric as fee, runner_id, buyer_id into s from public.swift_orders where id::text = new.swift_order_id::text;
    if not found or s.fee is null or s.fee <= 0 then raise exception 'Delivery order not found'; end if;
    if s.buyer_id is distinct from auth.uid() then raise exception 'This delivery is not yours'; end if;
    new.amount_kobo := round(s.fee * 100);
    new.seller_id := s.runner_id;
  elsif new.kind = 'item' then
    select price::numeric as price, seller_id into l from public.listings where id::text = new.listing_id::text;
    if not found then raise exception 'Item no longer exists'; end if;
    if l.seller_id is distinct from new.seller_id then raise exception 'Item belongs to a different seller'; end if;
    if auth.uid() = new.buyer_id then
      -- buyer pressed "Buy now": price = listing price x quantity, nothing else
      begin q := coalesce(new.qty, 1)::int; exception when others then q := null; end;
      if q is null or q < 1 or q > 100 then raise exception 'Invalid quantity'; end if;
      if l.price is null or l.price <= 0 then raise exception 'Item has no valid price'; end if;
      new.qty := q;
      new.amount_kobo := round(l.price * q * 100);
    elsif auth.uid() = new.seller_id then
      -- the seller agreed a price in chat and starts the deal: any positive price is theirs to set
      if new.amount_kobo is null or new.amount_kobo <= 0 then raise exception 'Enter a valid price'; end if;
    else
      raise exception 'This order is not yours';
    end if;
  else
    raise exception 'Unknown order type';
  end if;
  new.payout_kobo := new.amount_kobo;
  return new;
end $$;

drop trigger if exists cp_escrow_bi on public.escrow_orders;
create trigger cp_escrow_bi before insert on public.escrow_orders
  for each row execute function public.cp_escrow_before_insert();

create or replace function public.cp_escrow_before_update() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if not public.cp_is_browser() then return new; end if;
  if new.buyer_id is distinct from old.buyer_id or new.seller_id is distinct from old.seller_id
     or new.listing_id is distinct from old.listing_id or new.kind is distinct from old.kind
     or new.swift_order_id is distinct from old.swift_order_id or new.qty is distinct from old.qty
     or new.status is distinct from old.status
     or new.paystack_reference is distinct from old.paystack_reference
     or new.payment_method is distinct from old.payment_method then
    raise exception 'These order fields can only be changed by the server';
  end if;
  if new.amount_kobo is distinct from old.amount_kobo or new.commission_kobo is distinct from old.commission_kobo
     or new.payout_kobo is distinct from old.payout_kobo then
    -- the one allowed case: the seller edits the price of a deal the buyer has not paid yet
    if not (auth.uid() = old.seller_id and old.status = 'awaiting_payment' and old.kind = 'item'
            and new.amount_kobo > 0 and new.commission_kobo = 0 and new.payout_kobo = new.amount_kobo) then
      raise exception 'The price can only be changed by the seller before payment';
    end if;
  end if;
  return new;
end $$;

drop trigger if exists cp_escrow_bu on public.escrow_orders;
create trigger cp_escrow_bu before update on public.escrow_orders
  for each row execute function public.cp_escrow_before_update();

-- ---------------------------------------------------------------------------------------------
-- E. SWIFT: PINs only the buyer can read + price locked once a runner accepts
-- ---------------------------------------------------------------------------------------------
create table if not exists public.swift_order_pins (
  order_id               text primary key,
  buyer_id               uuid,
  pickup_pin             text not null,
  delivery_pin           text not null,
  pickup_attempts        int  not null default 0,
  delivery_attempts      int  not null default 0,
  pickup_locked_until    timestamptz,
  delivery_locked_until  timestamptz,
  created_at             timestamptz not null default now()
);
alter table public.swift_order_pins enable row level security;
drop policy if exists "buyer reads own swift pins" on public.swift_order_pins;
create policy "buyer reads own swift pins" on public.swift_order_pins for select using (auth.uid() = buyer_id);
grant select on public.swift_order_pins to authenticated;   -- read only; writes are revoked in section F

do $$
begin
  if to_regclass('public.swift_orders') is not null then
    -- the PIN columns on the order row become empty (the real PINs are in swift_order_pins)
    begin execute 'alter table public.swift_orders alter column pickup_pin drop not null'; exception when others then null; end;
    begin execute 'alter table public.swift_orders alter column delivery_pin drop not null'; exception when others then null; end;

    -- move every existing PIN across, then blank it on the order row
    execute $m$
      insert into public.swift_order_pins (order_id, buyer_id, pickup_pin, delivery_pin)
      select id::text, buyer_id, coalesce(pickup_pin::text, ''), coalesce(delivery_pin::text, '')
      from public.swift_orders
      where coalesce(pickup_pin::text, '') <> '' or coalesce(delivery_pin::text, '') <> ''
      on conflict (order_id) do nothing
    $m$;
    execute 'update public.swift_orders set pickup_pin = null, delivery_pin = null where pickup_pin is not null or delivery_pin is not null';
  end if;
end $$;

create or replace function public.cp_swift_before_insert() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if not public.cp_is_browser() then return new; end if;
  if new.buyer_id is distinct from auth.uid() then raise exception 'This order is not yours'; end if;
  if new.fee is null or new.fee::numeric <= 0 then raise exception 'Enter a valid price'; end if;
  new.runner_id := null;
  new.status := 'searching';
  -- the database picks the PINs; they are never sent to a runner
  insert into public.swift_order_pins (order_id, buyer_id, pickup_pin, delivery_pin)
  values (new.id::text, new.buyer_id, (1000 + floor(random() * 9000))::int::text, (1000 + floor(random() * 9000))::int::text)
  on conflict (order_id) do nothing;
  new.pickup_pin := null;
  new.delivery_pin := null;
  return new;
end $$;

create or replace function public.cp_swift_before_update() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if not public.cp_is_browser() then return new; end if;
  if new.buyer_id is distinct from old.buyer_id
     or new.pickup_pin is distinct from old.pickup_pin or new.delivery_pin is distinct from old.delivery_pin then
    raise exception 'These fields can only be changed by the server';
  end if;
  if new.fee is distinct from old.fee and (old.runner_id is not null or old.status is distinct from 'searching') then
    raise exception 'The price is locked once a runner has accepted';
  end if;
  if old.runner_id is not null and new.runner_id is not null and new.runner_id is distinct from old.runner_id then
    raise exception 'A runner has already accepted this order';
  end if;
  return new;
end $$;

do $$
begin
  if to_regclass('public.swift_orders') is not null then
    execute 'drop trigger if exists cp_swift_bi on public.swift_orders';
    execute 'create trigger cp_swift_bi before insert on public.swift_orders for each row execute function public.cp_swift_before_insert()';
    execute 'drop trigger if exists cp_swift_bu on public.swift_orders';
    execute 'create trigger cp_swift_bu before update on public.swift_orders for each row execute function public.cp_swift_before_update()';
  end if;
end $$;

-- ---------------------------------------------------------------------------------------------
-- F. MONEY & SECURITY TABLES: the browser may read its own rows (existing policies) but never write
-- ---------------------------------------------------------------------------------------------
do $$
declare t text;
begin
  foreach t in array array['wallets','wallet_transactions','wallet_withdrawals','vtu_orders','bills_transactions',
                           'transaction_pins','otp_codes','verified_contacts','admin_audit_log','admin_disbursements',
                           'payout_recipients','p2p_transfers','receipts','swift_order_pins','login_attempts',
                           'bachs_accounts','bachs_requests','bachs_events','payment_intents']
  loop
    if to_regclass('public.' || t) is not null then
      execute format('revoke insert, update, delete, truncate on public.%I from anon, authenticated', t);
    end if;
  end loop;
end $$;

-- ---------------------------------------------------------------------------------------------
-- G. PROFILES: only an existing admin may change privilege / trust / ban flags
-- ---------------------------------------------------------------------------------------------
create or replace function public.cp_profiles_guard() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if not public.cp_is_browser() then return new; end if;
  if new.is_admin is distinct from old.is_admin or new.is_verified is distinct from old.is_verified
     or new.is_ambassador is distinct from old.is_ambassador or new.is_banned is distinct from old.is_banned
     or new.ban_reason is distinct from old.ban_reason or new.banned_at is distinct from old.banned_at then
    if not public.cp_caller_is_admin() then
      raise exception 'Only an admin can change this';
    end if;
  end if;
  return new;
end $$;

drop trigger if exists cp_profiles_bu on public.profiles;
create trigger cp_profiles_bu before update on public.profiles
  for each row execute function public.cp_profiles_guard();

create or replace function public.cp_profiles_guard_insert() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if not public.cp_is_browser() then return new; end if;
  new.is_admin := false; new.is_verified := false; new.is_ambassador := false; new.is_banned := false;
  return new;
end $$;

drop trigger if exists cp_profiles_bi on public.profiles;
create trigger cp_profiles_bi before insert on public.profiles
  for each row execute function public.cp_profiles_guard_insert();

-- ---------------------------------------------------------------------------------------------
-- H. CHECK (this is the table you see after pressing Run)
--    Every table in your database, whether row-level security is ON, and how many rules it has.
--    Any table with rls_on = false that holds people's data should be told to me — it is open to every user.
-- ---------------------------------------------------------------------------------------------
select c.relname as "table",
       c.relrowsecurity as rls_on,
       (select count(*) from pg_policies p where p.schemaname = 'public' and p.tablename = c.relname) as rules
from pg_class c
join pg_namespace n on n.oid = c.relnamespace
where n.nspname = 'public' and c.relkind = 'r'
order by c.relrowsecurity, c.relname;

-- ---------------------------------------------------------------------------------------------
-- TEST AFTER RUNNING (as normal users, on the live app, after the new code is deployed):
--   [ ] Buy Now on an item -> pays the listing price
--   [ ] Food: add to cart -> checkout -> correct total
--   [ ] Chat: seller sets a price, then changes it before the buyer pays -> works
--   [ ] Swift: buyer posts a request -> buyer sees both PINs on their card; a runner accepts;
--       buyer pays the fee; runner enters pickup PIN, then delivery PIN -> runner is paid
--   [ ] Vendor taps "Mark delivered"; buyer taps "Confirm received" -> vendor wallet is credited
--   [ ] Admin page: verify / ban someone as admin -> works
--   [ ] Wallet top-up, airtime, withdrawal still work
--   [ ] Log in with phone + password (an account that has a linked email)
-- If something fails, send me the exact red error text.
-- ---------------------------------------------------------------------------------------------
