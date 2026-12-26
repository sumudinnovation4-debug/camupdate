-- Run after ambassador-leads.sql. Max 2 full (admin) ambassadors per school.
create or replace function cp_amb_limit() returns trigger language plpgsql security definer set search_path=public as $$
begin
  -- losing approval also removes full access, so re-approving later gives referral only
  if new.status <> 'approved' then new.tier := 'referral'; return new; end if;
  if new.tier = 'full' then
    if new.university_id is null then raise exception 'This student has no school set'; end if;
    perform pg_advisory_xact_lock(hashtext(new.university_id::text));   -- stops two promotions slipping in together
    if (select count(*) from ambassadors where university_id = new.university_id and tier = 'full' and status = 'approved' and user_id <> new.user_id) >= 2 then
      raise exception 'This school already has 2 full ambassadors. Change one to Referral only or Revoke first.';
    end if;
  end if;
  return new;
end $$;
drop trigger if exists cp_amb_limit on ambassadors;
create trigger cp_amb_limit before insert or update on ambassadors for each row execute function cp_amb_limit();
