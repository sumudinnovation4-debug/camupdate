-- Run ONCE in Supabase → SQL Editor (before deploying the Mele Data update).
alter table public.vtu_orders add column if not exists provider          text;
alter table public.vtu_orders add column if not exists source_used       text;      -- 'SME' or 'CG' — which Mele plan type actually delivered (admin only)
alter table public.vtu_orders add column if not exists plan_code_sme     text;
alter table public.vtu_orders add column if not exists plan_code_cg      text;
alter table public.vtu_orders add column if not exists face_kobo         bigint;    -- airtime face value / data sell price, before any service fee
alter table public.vtu_orders add column if not exists service_fee_kobo  bigint not null default 0;  -- guest card fee (₦50 under ₦2,000)
alter table public.vtu_orders add column if not exists pay_channel       text;      -- guests: 'card' | 'transfer'
