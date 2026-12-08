-- Run ONCE in Supabase -> SQL Editor, before deploying. Amounts here are in naira; wallets are in kobo.
create table if not exists public.bills_transactions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id),
  reference text not null unique,
  service_type text not null check (service_type in ('cable','electricity')),
  provider text not null, iuc_or_meter text not null, plan_code text not null, customer_name text,
  base_amount numeric(12,2) not null check (base_amount > 0), fee numeric(12,2) not null, total_amount numeric(12,2) not null,
  phone text not null,
  status text not null default 'PENDING' check (status in ('PENDING','SUCCESS','FAILED','REFUNDED')),
  peyflex_reference text, token text, peyflex_response_json jsonb,
  created_at timestamptz not null default now(), updated_at timestamptz not null default now()
);
alter table public.bills_transactions enable row level security;  -- no policies: server only

create or replace function public.bill_begin(p_user uuid, p_service text, p_provider text, p_account text, p_plan text,
  p_name text, p_base numeric, p_fee numeric, p_phone text, p_ref text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare t bills_transactions; kobo bigint := round((p_base + p_fee) * 100);
begin
  perform pg_advisory_xact_lock(hashtext(p_user::text || p_account));  -- double taps wait here
  select * into t from bills_transactions where user_id = p_user and iuc_or_meter = p_account
    and (status = 'PENDING' or (status = 'SUCCESS' and plan_code = p_plan and base_amount = p_base and created_at > now() - interval '2 minutes'))
    order by created_at desc limit 1;
  if found then return jsonb_build_object('existing', true, 'tx', to_jsonb(t)); end if;
  update wallets set balance_kobo = balance_kobo - kobo, updated_at = now() where user_id = p_user and balance_kobo >= kobo;
  if not found then raise exception 'INSUFFICIENT'; end if;
  insert into bills_transactions (user_id, reference, service_type, provider, iuc_or_meter, plan_code, customer_name, base_amount, fee, total_amount, phone)
    values (p_user, p_ref, p_service, p_provider, p_account, p_plan, p_name, p_base, p_fee, p_base + p_fee, p_phone) returning * into t;
  insert into wallet_transactions (user_id, type, amount_kobo, note, reference)
    values (p_user, 'vtu_purchase', -kobo, initcap(p_service) || ' for ' || p_account, 'bill_' || t.id);
  return jsonb_build_object('existing', false, 'tx', to_jsonb(t));
end $$;

-- Settles a PENDING bill once. FAILED refunds the wallet in the same transaction.
create or replace function public.bill_finish(p_id uuid, p_status text, p_token text default null, p_peyref text default null, p_response jsonb default null)
returns jsonb language plpgsql security definer set search_path = public as $$
declare t bills_transactions; kobo bigint;
begin
  select * into t from bills_transactions where id = p_id for update;
  if not found or t.status <> 'PENDING' then return to_jsonb(t); end if;
  update bills_transactions set status = p_status, token = coalesce(p_token, token), peyflex_reference = coalesce(p_peyref, peyflex_reference),
    peyflex_response_json = coalesce(p_response, peyflex_response_json), updated_at = now() where id = p_id returning * into t;
  if p_status = 'FAILED' then
    kobo := round(t.total_amount * 100);
    update wallets set balance_kobo = balance_kobo + kobo, updated_at = now() where user_id = t.user_id;
    insert into wallet_transactions (user_id, type, amount_kobo, note, reference)
      values (t.user_id, 'refund', kobo, 'Refund: ' || t.service_type || ' for ' || t.iuc_or_meter, 'bill_refund_' || t.id);
  end if;
  return to_jsonb(t);
end $$;

revoke all on function public.bill_begin(uuid,text,text,text,text,text,numeric,numeric,text,text) from public, anon, authenticated;
revoke all on function public.bill_finish(uuid,text,text,text,jsonb) from public, anon, authenticated;
grant execute on function public.bill_begin(uuid,text,text,text,text,text,numeric,numeric,text,text) to service_role;
grant execute on function public.bill_finish(uuid,text,text,text,jsonb) to service_role;
