-- agents-board: a Decision's options are fixed when it is asked (milestone 3, task T7a, second file).
--
-- The first Decisions migration (*_decisions.sql) checks at commit that an option belongs to a Decision entry, but nothing
-- stopped a later transaction from adding an option to a Decision that already exists (open, decided or with its text
-- removed). This file replaces the function of the deferred trigger `card_decision_options_shape` (the trigger itself is
-- unchanged): an option insert is accepted only when its parent entry is a Decision that is
--   * open (`closed_at` null) and not removed (`removed_at` null) when the transaction commits, and
--   * written by this same transaction: `e.created_at = transaction_timestamp()`.
--
-- Why `created_at` and not `xmin = pg_current_xact_id()`: the data layer may run inside an outer transaction (Drizzle nests a
-- transaction as a savepoint), and a row written under a savepoint has the SUBtransaction's id as its xmin, while
-- pg_current_xact_id() returns the top-level id, so that comparison would refuse a valid Decision. `created_at` defaults to
-- now(), which is transaction_timestamp(): one value for the whole top-level transaction, savepoints included. A Decision
-- written by an earlier transaction has an earlier timestamp (a clock tick apart at the least), so its options stay fixed.
--
-- ADDITIVE ONLY and safe for the previous release: it only replaces the body of a function that fires on inserts into
-- card_decision_options, a table that release never writes. It takes no lock on a table the application reads or writes
-- (`create or replace function` locks only the function). One transaction, same lock_timeout as the first file.

set local lock_timeout = '5s';

create or replace function public.check_card_decision_option_shape() returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if not exists (
    select 1 from public.card_entries e
    where e.id = new.entry_id
      and e.kind = 'decision'
      and e.closed_at is null
      and e.removed_at is null
      and e.created_at = transaction_timestamp()
  ) then
    raise exception 'card_decision_options belong to a decision entry' using errcode = 'check_violation';
  end if;
  return null;
end;
$$;

revoke all on all functions in schema public from public, anon, authenticated, service_role;
