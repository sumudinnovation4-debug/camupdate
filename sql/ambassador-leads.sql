-- Run once in Supabase SQL Editor. Safe to re-run.
alter table ambassadors add column if not exists tier text not null default 'referral' check (tier in ('referral','full'));
alter table ambassadors add column if not exists university_id uuid;

create or replace function cp_super() returns boolean language sql stable security definer set search_path=public as
$$ select coalesce((select is_super_admin from profiles where id=auth.uid()),false) $$;
-- the school this person leads (null = not a full ambassador)
create or replace function cp_lead_uni() returns uuid language sql stable security definer set search_path=public as
$$ select university_id from ambassadors where user_id=auth.uid() and status='approved' and tier='full' limit 1 $$;

create or replace function cp_profiles_guard() returns trigger language plpgsql security definer set search_path=public as $$
begin
  if not cp_is_browser() or current_setting('cp.amb',true)='1' then return new; end if;
  if new.is_super_admin is distinct from old.is_super_admin and not cp_super() then raise exception 'Only a super admin can change this'; end if;
  if (new.is_admin,new.is_verified,new.is_ambassador,new.is_banned,new.ban_reason,new.banned_at)
     is distinct from (old.is_admin,old.is_verified,old.is_ambassador,old.is_banned,old.ban_reason,old.banned_at)
     and not cp_caller_is_admin() then raise exception 'Only an admin can change this'; end if;
  return new;
end $$;

create or replace function cp_amb_guard() returns trigger language plpgsql security definer set search_path=public as $$
begin
  if auth.uid() is null or current_setting('cp.amb',true)='1' then return new; end if;
  if tg_op='INSERT' then new.tier:='referral'; new.university_id:=null;
  else new.tier:=old.tier; new.university_id:=old.university_id; new.user_id:=old.user_id; end if;
  if not cp_caller_is_admin() then new.status:='pending'; end if;
  return new;
end $$;
drop trigger if exists cp_amb_guard on ambassadors;
create trigger cp_amb_guard before insert or update on ambassadors for each row execute function cp_amb_guard();

-- Referral counting (accepts @CODE, any case)
create or replace function cp_apply_referral(code text) returns boolean language plpgsql security definer set search_path=public as $$
declare a ambassadors; p profiles;
begin
  select * into a from ambassadors where lower(referral_code)=lower(ltrim(trim(code),'@')) and status='approved' limit 1;
  select * into p from profiles where id=auth.uid();
  if a.id is null or p.id is null or a.user_id=p.id or p.referred_by_ambassador_id is not null then return false; end if;
  update profiles set referred_by_ambassador_id=a.id where id=p.id;
  if not exists(select 1 from ambassador_referrals where student_user_id=p.id) then
    insert into ambassador_referrals(ambassador_id,student_user_id,student_name,student_email,student_school,status,created_at)
    values(a.id,p.id,p.full_name,(select email from auth.users where id=p.id),p.institution_name,'verified',now());
  end if;
  return true;
end $$;
-- repair students already linked but never counted
insert into ambassador_referrals(ambassador_id,student_user_id,student_name,student_school,status,created_at)
select referred_by_ambassador_id,id,full_name,institution_name,'verified',now() from profiles p
where referred_by_ambassador_id is not null and not exists(select 1 from ambassador_referrals r where r.student_user_id=p.id);

-- 20% of the withdrawal fee to the referrer, once per successful withdrawal
create table if not exists amb_withdrawal_earnings(withdrawal_id text primary key, ambassador_id uuid, user_id uuid, amount_kobo bigint, created_at timestamptz default now());
alter table amb_withdrawal_earnings enable row level security;
create or replace function cp_amb_cut() returns trigger language plpgsql security definer set search_path=public as $$
declare a ambassadors; cut bigint := floor(least(new.withdrawal_fee,30000)*0.20);
begin
  if new.status<>'success' or cut<=0 then return new; end if;
  begin
    select x.* into a from ambassadors x join profiles p on p.referred_by_ambassador_id=x.id where p.id=new.user_id and x.status='approved';
    if a.id is null then return new; end if;
    insert into amb_withdrawal_earnings values(new.id::text,a.id,new.user_id,cut) on conflict do nothing;
    if found then
      update wallets set balance_kobo=balance_kobo+cut where user_id=a.user_id;
      if not found then insert into wallets(user_id,balance_kobo) values(a.user_id,cut); end if;
      insert into wallet_transactions(user_id,type,amount_kobo,note,reference) values(a.user_id,'ambassador_commission',cut,'20% of a referral''s withdrawal fee','ambw_'||new.id);
    end if;
  exception when others then raise warning 'ambassador cut %: %',new.id,sqlerrm; end;
  return new;
end $$;
drop trigger if exists cp_amb_cut on wallet_withdrawals;
create trigger cp_amb_cut after insert or update of status on wallet_withdrawals for each row execute function cp_amb_cut();

-- Runner identity (private)
create table if not exists runner_kyc(user_id uuid primary key references auth.users, university_id uuid not null,
 full_name text not null, nin text not null check(nin~'^\d{11}$'), matric text not null, school_email text, address text not null,
 kin_name text not null, kin_phone text not null, id_path text not null, selfie_path text not null, created_at timestamptz default now());
alter table runner_kyc enable row level security;
drop policy if exists kyc_read on runner_kyc; drop policy if exists kyc_add on runner_kyc;
create policy kyc_read on runner_kyc for select using(user_id=auth.uid() or cp_super() or university_id=cp_lead_uni());
create policy kyc_add on runner_kyc for insert with check(user_id=auth.uid() and university_id=(select university_id from profiles where id=auth.uid()));
insert into storage.buckets(id,name,public) values('runner-kyc','runner-kyc',false) on conflict do nothing;
drop policy if exists kyc_up on storage.objects; drop policy if exists kyc_see on storage.objects;
create policy kyc_up on storage.objects for insert to authenticated with check(bucket_id='runner-kyc' and (storage.foldername(name))[1]=auth.uid()::text);
create policy kyc_see on storage.objects for select to authenticated using(bucket_id='runner-kyc' and ((storage.foldername(name))[1]=auth.uid()::text or cp_super()
 or exists(select 1 from runner_kyc k where k.user_id::text=(storage.foldername(name))[1] and k.university_id=cp_lead_uni())));

create or replace function cp_need_kyc() returns trigger language plpgsql security definer set search_path=public as $$
begin if new.status='approved' and old.status<>'approved' and not exists(select 1 from runner_kyc where user_id=new.user_id and university_id=new.university_id)
 then raise exception 'Runner has not submitted ID details'; end if; return new; end $$;
drop trigger if exists cp_need_kyc on swift_runner_applications;
create trigger cp_need_kyc before update on swift_runner_applications for each row execute function cp_need_kyc();

-- One entry point for the Campus Lead page
create or replace function cp_lead(act text, target uuid default null, arg text default '') returns jsonb language plpgsql security definer set search_path=public as $$
declare s boolean:=cp_super(); u uuid:=cp_lead_uni(); r jsonb;
begin
  if not s and u is null then raise exception 'Full ambassadors only'; end if;
  perform set_config('cp.amb','1',true);
  if act='runners' then
    select coalesce(jsonb_agg(t),'[]') into r from (select a.id,a.status,a.phone,a.transport_type,k.* from swift_runner_applications a left join runner_kyc k on k.user_id=a.user_id where s or a.university_id=u order by a.created_at desc limit 100) t;
  elsif act='decide' and arg in('approved','declined') then
    update swift_runner_applications set status=arg where id=target and (s or university_id=u) and (s or user_id<>auth.uid());
  elsif act='students' then
    select coalesce(jsonb_agg(t),'[]') into r from (select p.id,p.full_name,p.username,p.is_verified,a.tier,a.status amb from profiles p left join ambassadors a on a.user_id=p.id
      where (s or p.university_id=u) and (coalesce(p.full_name,'')||' '||coalesce(p.username,'')) ilike '%'||arg||'%' order by p.full_name limit 50) t;
  elsif act='verify' then
    update profiles set is_verified=(arg='yes') where id=target and (s or university_id=u) and id<>auth.uid();
  elsif act in('referral','full','revoke') then
    if act<>'referral' and not s then raise exception 'Super admin only'; end if;
    if not exists(select 1 from profiles where id=target and (s or university_id=u)) then raise exception 'Not your school'; end if;
    if not s and exists(select 1 from ambassadors where user_id=target and status='approved') then return '[]'; end if;
    if not exists(select 1 from ambassadors where user_id=target) then
      insert into ambassadors(user_id,full_name,referral_code,status,created_at) select id,full_name,coalesce(username,'cp')||substr(md5(id::text),1,4),'approved',now() from profiles where id=target;
    end if;
    update ambassadors set status=case when act='revoke' then 'revoked' else 'approved' end, tier=case when act='full' then 'full' else 'referral' end,
      university_id=(select university_id from profiles where id=target) where user_id=target;
    update profiles set is_ambassador=(act<>'revoke') where id=target;
  elsif act='earnings' and s then
    select coalesce(jsonb_agg(t),'[]') into r from (select p.full_name,count(*) withdrawals,sum(e.amount_kobo)/100.0 naira from amb_withdrawal_earnings e join ambassadors a on a.id=e.ambassador_id join profiles p on p.id=a.user_id group by p.id,p.full_name order by 3 desc) t;
  end if;
  return coalesce(r,'[]');
end $$;
revoke execute on function cp_lead(text,uuid,text), cp_apply_referral(text) from anon, public;
grant execute on function cp_lead(text,uuid,text), cp_apply_referral(text) to authenticated;
