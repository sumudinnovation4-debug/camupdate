-- Run ONCE in Supabase -> SQL Editor. Safe to re-run.
-- Your wallet_transactions table has no "reference" column, which every deposit, card top-up and bill payment needs
-- (error seen: column "reference" of relation "wallet_transactions" does not exist).
alter table public.wallet_transactions add column if not exists reference text;
create unique index if not exists wallet_transactions_reference_uq on public.wallet_transactions (reference) where reference is not null;
-- make the API see the new column straight away
notify pgrst, 'reload schema';
