-- agents-board: a second pass over the stage changes that have no handoff entry (milestone 3, task T4).
-- Rules: docs/threads.md ("Rows the migration cannot see").
--
-- WHY. The migration 20261201100000_thread_entries.sql gave every stage change that existed then its roles and its
-- handoff entry. The release before it kept writing stage changes (with no entry, no roles and no counter bump) while that
-- migration was being deployed. The release that is live now writes an entry for every stage change, so no new such row
-- can appear; this file fills the old ones, if there are any.
--
-- NOTHING WITHOUT SUCH ROWS. If every stage change has its entry, the block below returns before it locks a table,
-- switches a trigger or touches a row.
--
-- SAFE FOR THE PREVIOUS RELEASE. It adds and changes no table, column or constraint, only rows, and the release that is
-- live meanwhile only needs the numbers of a card's entries to be distinct. A migration runs while the previous release
-- serves, and that release appends entries (comments, questions, handoffs): a number computed here from
-- cards.last_entry_number could collide with one of theirs (card_entries_card_number_key) and fail the build. So when
-- there is work to do, the three tables are locked first, in the order the app writes them (cards, card_stage_changes,
-- card_entries), in SHARE ROW EXCLUSIVE mode: reads go on, and every write to them waits for this transaction (it is
-- short). A write that is in flight is waited for, up to lock_timeout. After the lock each statement sees every committed
-- entry, and no new one is written until the commit.

set local lock_timeout = '5s';

do $$
declare
  gap_cards uuid[];
begin
  if not exists (
    select 1 from public.card_stage_changes c
    where not exists (select 1 from public.card_entries e where e.stage_change_id = c.id)
  ) then
    return;
  end if;

  lock table public.cards, public.card_stage_changes, public.card_entries in share row exclusive mode;

  -- The cards that have a stage change with no entry, read again now that nobody can write.
  select array_agg(distinct c.card_id) into gap_cards
  from public.card_stage_changes c
  where not exists (select 1 from public.card_entries e where e.stage_change_id = c.id);

  -- Step 9 of the first migration, for those stage changes only. One that has an entry is never touched: its roles may
  -- be null on purpose (In review to Done has no acting role). The guard trigger refuses every update of a stage change
  -- but the clearing of a text, so it is off for this one statement and on again right after.
  alter table public.card_stage_changes disable trigger card_stage_changes_guard_update;
  update public.card_stage_changes c
  set from_role_id = (select s.acting_role_id from public.project_stages s where s.project_id = c.project_id and s.id = c.from_stage_id),
      to_role_id = (select s.acting_role_id from public.project_stages s where s.project_id = c.project_id and s.id = c.to_stage_id)
  where not exists (select 1 from public.card_entries e where e.stage_change_id = c.id);
  alter table public.card_stage_changes enable trigger card_stage_changes_guard_update;

  -- Step 10: one handoff entry for each of them, per card in the order of card_version, created_at, id (the version is
  -- the real order), numbered after the card's last entry number (so after any entry written since), by the stage
  -- change's actor, at the stage change's time.
  insert into public.card_entries (project_id, card_id, number, kind, author_user_id, stage_change_id, created_at)
  select c.project_id, c.card_id,
         k.last_entry_number + row_number() over (partition by c.card_id order by c.card_version, c.created_at, c.id),
         'handoff', c.actor_user_id, c.id, c.created_at
  from public.card_stage_changes c
  join public.cards k on k.id = c.card_id
  where not exists (select 1 from public.card_entries e where e.stage_change_id = c.id);

  -- The counters of those cards only (the first migration set every card's; this one must not). A counter update
  -- must not touch updated_at, so that trigger is off for this one statement.
  alter table public.cards disable trigger cards_set_updated_at;
  update public.cards k
  set last_entry_number = (select max(e.number) from public.card_entries e where e.card_id = k.id)
  where k.id = any (gap_cards);
  alter table public.cards enable trigger cards_set_updated_at;
end;
$$;
