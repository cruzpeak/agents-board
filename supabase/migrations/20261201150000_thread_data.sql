-- agents-board: the thread's data layer (milestone 3, task T3). Rules: docs/threads.md.
--
-- ADDITIVE AND SAFE FOR THE PREVIOUS RELEASE. This file is applied to production before the code that
-- uses it is deployed. It adds no table, column or constraint: it only replaces one trigger, and the
-- release that is live meanwhile never updates or deletes a row of card_stage_changes (it only inserts
-- them), so the replacement changes nothing it does. A DELETE is still refused with the same message
-- and SQLSTATE; an UPDATE is now refused unless it only clears one of the five text fields.

set local lock_timeout = '5s';

-- card_stage_changes is append-only, with one exception: the owner can remove the text of a handoff
-- (decision 21, SPEC section 6), which clears note, verified, not_verified, changes_made and next_step.
-- Like guard_card_entry_update, this trigger names what may change. It looks at every column in
-- table order and refuses the first one that differs, so a column added later is protected until a
-- migration says otherwise. Each of the five may only go from a value to null; every other column never
-- changes. A refused update raises SQLSTATE 23001 (restrict_violation) with a fixed message:
--   * card_stage_changes.<column> cannot be changed
--   * card_stage_changes.<column> can only be cleared (the text can be removed, not rewritten)
-- An update that changes nothing is accepted.
create function public.guard_card_stage_change_update() returns trigger
language plpgsql
set search_path = ''
as $$
declare
  col text;
begin
  for col in
    select a.attname::text from pg_attribute a
    where a.attrelid = tg_relid and a.attnum > 0 and not a.attisdropped
    order by a.attnum
  loop
    if to_jsonb(old) -> col is distinct from to_jsonb(new) -> col then
      if col = any (array['note', 'verified', 'not_verified', 'changes_made', 'next_step']) then
        if not (to_jsonb(old) -> col is distinct from 'null'::jsonb and to_jsonb(new) -> col = 'null'::jsonb) then
          raise exception 'card_stage_changes.% can only be cleared', col using errcode = 'restrict_violation';
        end if;
      else
        raise exception 'card_stage_changes.% cannot be changed', col using errcode = 'restrict_violation';
      end if;
    end if;
  end loop;
  return new;
end;
$$;

drop trigger card_stage_changes_no_update on public.card_stage_changes;
create trigger card_stage_changes_guard_update before update on public.card_stage_changes
  for each row execute function public.guard_card_stage_change_update();
create trigger card_stage_changes_no_delete before delete on public.card_stage_changes
  for each row execute function public.reject_history_change();

revoke all on all functions in schema public from public, anon, authenticated, service_role;
