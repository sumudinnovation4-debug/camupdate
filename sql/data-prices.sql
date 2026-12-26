-- Data price editor (super admin). Supabase → SQL Editor → paste all → Run. Safe to re-run. Changes no existing table.
-- Only your server (service key) can read/write these tables; the browser has no access.

create table if not exists public.data_price_overrides (
  network          text   not null,                 -- mtn | airtel | glo | 9mobile
  plan_code        text   not null,                 -- the plan's code from the provider list
  sell_price_kobo  bigint not null check (sell_price_kobo >= 5000),   -- what the customer pays (never below ₦50)
  base_at_set_kobo bigint not null,                 -- the system price the moment you set yours (used to pause if the provider price RISES)
  active           boolean not null default true,
  updated_by       uuid,
  updated_at       timestamptz not null default now(),
  primary key (network, plan_code)
);

create table if not exists public.data_price_log (
  id             bigserial primary key,
  network        text not null,
  plan_code      text not null,
  old_price_kobo bigint,
  new_price_kobo bigint,
  system_kobo    bigint,
  action         text not null,                     -- set | clear | bulk
  changed_by     uuid,
  changed_at     timestamptz not null default now()
);

alter table public.data_price_overrides enable row level security;
alter table public.data_price_log       enable row level security;
revoke all on public.data_price_overrides from anon, authenticated;
revoke all on public.data_price_log       from anon, authenticated;
