-- Run ONCE in Supabase → SQL Editor (before deploying the two-source data update).
-- Every data order now records which source it must use and which plan it is.
alter table public.vtu_orders add column if not exists plan_id            text;      -- our plan key, e.g. mtn-110MB-d1
alter table public.vtu_orders add column if not exists plan_size          text;      -- e.g. 110MB
alter table public.vtu_orders add column if not exists plan_validity      text;      -- e.g. 1 Day
alter table public.vtu_orders add column if not exists source             text;      -- 'GIFTING' (small, under 1GB) or 'SME' (big, 1GB and up) — decided when the order is created
alter table public.vtu_orders add column if not exists provider_plan_code text;      -- the provider's plan id that was sent
alter table public.vtu_orders add column if not exists plan_code_gift     text;      -- provider id of the Gifting plan (small data only)
-- source_used (already exists) keeps recording which source actually delivered: SME, CG or GIFTING.
do $$ begin
  alter table public.vtu_orders add constraint vtu_orders_source_chk check (source is null or source in ('SME','GIFTING'));
exception when duplicate_object then null; end $$;
alter table public.vtu_orders add column if not exists provider_type text;   -- the provider's own category for the plan that was bought (for small data it can be any category)
