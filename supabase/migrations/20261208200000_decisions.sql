-- agents-board: Decisions (milestone 3, task T7a). Rules: docs/threads.md, "Decisions".
--
-- A Decision is a card_entries row of kind 'decision' (its context is the body, its asker the author, its Approver role the
-- addressed role, `blocking`, and its closing). Only its options need a table of their own, and the chosen option is
-- one new nullable column on the entry.
--
-- ADDITIVE ONLY. This file is applied to production BEFORE the code that uses it is deployed, so the release that is
-- live at that moment must keep working against the migrated database. That release writes comments, questions, answers,
-- handoffs and events, closes questions as 'answered' or 'withdrawn', removes the text of entries, and never writes a
-- Decision, an option or `closed_option_id`. Every check and trigger below is about a Decision, an option or the new
-- column, or only widens what a check allows, so none of those statements can break one:
--   * card_entries_closed_kind_check, card_entries_closed_how_check, card_entries_removed_question_check and
--     card_entries_body_required_check are dropped and added again WITH THE SAME NAMES, each one only wider or
--     narrower for the kind 'decision' (and for the closing value 'picked'): a row of any other kind satisfies the new
--     check exactly when it satisfied the old one, and every row that exists satisfies it (no Decision exists, no row is
--     closed as 'picked', and only questions are closed today). tests/db/decisions-migration.test.ts runs the previous
--     release's statements against the migrated schema, and applies this file to a database that holds rows.
--   * the five new checks on card_entries are all trivially true for the old code's rows: a Decision-only rule,
--     'picked' only, and the new column, which is null for every row.
--   * the guard trigger function is replaced with the new column added to what may change; nothing it allowed is refused.
-- Nothing is dropped for good, renamed or retyped.
--
-- LOCKS. The CLI applies this file in one transaction, so every lock is held to its end:
--   * `alter table public.card_entries drop constraint` and `add constraint ... check` take ACCESS EXCLUSIVE on
--     card_entries and the add scans every row once to validate. `add column` and `add foreign key` take ACCESS EXCLUSIVE
--     and SHARE ROW EXCLUSIVE (the foreign key also locks card_decision_options, which is new and empty). `create index`
--     (not concurrently) takes SHARE. All of that is one short window on a table that holds a few thousand rows at most.
--     The drop and the add of each constraint are in this one transaction, so no query ever runs without the check.
--   * `lock_timeout` below makes the file give up (and roll back whole) after 5 seconds instead of queueing behind a
--     long query, which would block the app's queries meanwhile. Nothing is lost: the production build fails and the
--     previous release keeps running; the next build tries again.
--
-- It cannot be run twice by hand: the second run fails on the first `create table`, and the file is whole or nothing. The
-- CLI records it in its history, and runs each file once.
--
-- Same conventions as the earlier migrations: named constraints, composite foreign keys that keep rows inside one project,
-- an index for every foreign key, row-level security enabled with no policies, no rights for the API roles.

set local lock_timeout = '5s';

-- 1. The option a Decision was closed with.
alter table public.card_entries add column closed_option_id uuid;

-- 2. card_decision_options: one row per option of a Decision, 2 to 4 per Decision, one recommended. Never deleted; the
-- text of an option is removed (label and trade_off set to null together) when the owner removes the Decision's text.
create table public.card_decision_options (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null,
  card_id uuid not null,
  entry_id uuid not null,
  -- 1 to 4, in the order the asker wrote them.
  position smallint not null,
  label text,
  trade_off text,
  recommended boolean not null default false,
  created_at timestamptz not null default now(),
  constraint card_decision_options_card_fkey
    foreign key (project_id, card_id) references public.cards (project_id, id) on delete restrict,
  -- The option belongs to an entry of the same card.
  constraint card_decision_options_entry_fkey
    foreign key (card_id, entry_id) references public.card_entries (card_id, id) on delete restrict,
  constraint card_decision_options_position_check check (position between 1 and 4),
  constraint card_decision_options_entry_position_key unique (entry_id, position),
  -- The target of card_entries_closed_option_fkey: the option that closes a Decision is one of that Decision's.
  constraint card_decision_options_entry_id_id_key unique (entry_id, id),
  constraint card_decision_options_label_check check (label is null or (char_length(label) <= 200 and label ~ '[^[:space:]]')),
  constraint card_decision_options_trade_off_check check (trade_off is null or (char_length(trade_off) <= 300 and trade_off ~ '[^[:space:]]')),
  -- A removal clears both texts together.
  constraint card_decision_options_removed_check check ((label is null) = (trade_off is null))
);
-- At most one recommended option per Decision. Also the index of the foreign key on entry_id.
create unique index card_decision_options_one_recommended_idx on public.card_decision_options (entry_id) where recommended;
create index card_decision_options_card_idx on public.card_decision_options (project_id, card_id);
-- The index of card_decision_options_entry_fkey (card_id, entry_id).
create index card_decision_options_card_entry_idx on public.card_decision_options (card_id, entry_id);

-- 3. card_entries: the checks that now allow a Decision.
alter table public.card_entries
  drop constraint card_entries_closed_kind_check,
  drop constraint card_entries_closed_how_check,
  drop constraint card_entries_removed_question_check,
  drop constraint card_entries_body_required_check;
alter table public.card_entries
  -- A question or a Decision can be closed.
  add constraint card_entries_closed_kind_check check (closed_at is null or kind in ('question', 'decision')),
  add constraint card_entries_closed_how_check check (closed_how is null or closed_how in ('answered', 'withdrawn', 'picked')),
  -- Removing the text of a question or a Decision also withdraws it (SPEC section 6).
  add constraint card_entries_removed_question_check check (kind not in ('question', 'decision') or removed_at is null or closed_at is not null),
  -- A message or a Decision has text, unless the owner removed it.
  add constraint card_entries_body_required_check check (
    kind not in ('comment', 'question', 'answer', 'decision') or body is not null or removed_at is not null
  ),
  -- 'answered' closes a question, 'picked' a Decision ('withdrawn' either).
  add constraint card_entries_closed_how_kind_check check (
    (closed_how is distinct from 'answered' or kind = 'question') and (closed_how is distinct from 'picked' or kind = 'decision')
  ),
  -- 'picked' and an option come together.
  add constraint card_entries_closed_option_check check ((closed_how is not distinct from 'picked') = (closed_option_id is not null)),
  -- The Approver role, never a person.
  add constraint card_entries_decision_addressee_check check (kind <> 'decision' or (addressed_role_id is not null and addressed_user_id is null)),
  add constraint card_entries_decision_body_check check (kind <> 'decision' or body is null or char_length(body) <= 2000),
  -- The option that closes a Decision is an option of that Decision. Null is not checked (MATCH SIMPLE).
  add constraint card_entries_closed_option_fkey
    foreign key (id, closed_option_id) references public.card_decision_options (entry_id, id) on delete restrict;
create index card_entries_closed_option_idx on public.card_entries (id, closed_option_id) where closed_option_id is not null;
-- The inbox of open Decisions and the header count.
create index card_entries_open_decisions_idx on public.card_entries (project_id, card_id)
  where kind = 'decision' and closed_at is null and removed_at is null;

-- 4. The guard of card_entries: the same rules, with the chosen option as one more closing field (set once, with the
-- other closing fields). The messages are the ones of the thread migration.
create or replace function public.guard_card_entry_update() returns trigger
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
    if col <> all (array['body', 'removed_at', 'removed_by_user_id', 'closed_at', 'closed_by_user_id', 'closed_how', 'closed_answer_entry_id', 'closed_option_id'])
       and to_jsonb(old) -> col is distinct from to_jsonb(new) -> col then
      raise exception 'card_entries.% cannot be changed', col using errcode = 'restrict_violation';
    end if;
  end loop;
  if new.body is distinct from old.body
     and not (old.body is not null and new.body is null and old.removed_at is null and new.removed_at is not null) then
    raise exception 'card_entries.body can only be removed together with removed_at' using errcode = 'restrict_violation';
  end if;
  if old.removed_at is not null
     and (new.removed_at is distinct from old.removed_at or new.removed_by_user_id is distinct from old.removed_by_user_id) then
    raise exception 'card_entries removal fields are set once' using errcode = 'restrict_violation';
  end if;
  if old.closed_at is not null
     and (new.closed_at is distinct from old.closed_at or new.closed_by_user_id is distinct from old.closed_by_user_id
          or new.closed_how is distinct from old.closed_how or new.closed_answer_entry_id is distinct from old.closed_answer_entry_id
          or new.closed_option_id is distinct from old.closed_option_id) then
    raise exception 'card_entries closing fields are set once' using errcode = 'restrict_violation';
  end if;
  return new;
end;
$$;

-- 5. Options are never deleted and only their two texts change, only from text to null (a removal). Refused with SQLSTATE
-- 23001 (restrict_violation) and a fixed message:
--   * every other column never changes, 'card_decision_options.<column> cannot be changed';
--   * label and trade_off: only to null, 'card_decision_options.<column> can only be cleared'. Both go together:
--     card_decision_options_removed_check refuses clearing one of them.
create function public.guard_card_decision_option_update() returns trigger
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
      if col = any (array['label', 'trade_off']) then
        if not (to_jsonb(old) -> col is distinct from 'null'::jsonb and to_jsonb(new) -> col = 'null'::jsonb) then
          raise exception 'card_decision_options.% can only be cleared', col using errcode = 'restrict_violation';
        end if;
      else
        raise exception 'card_decision_options.% cannot be changed', col using errcode = 'restrict_violation';
      end if;
    end if;
  end loop;
  return new;
end;
$$;
create trigger guard_card_decision_option_update before update on public.card_decision_options
  for each row execute function public.guard_card_decision_option_update();
create trigger card_decision_options_no_delete before delete on public.card_decision_options
  for each row execute function public.reject_row_delete('the options of a decision are never deleted');
create trigger card_decision_options_no_truncate before truncate on public.card_decision_options
  for each statement execute function public.reject_history_change();

-- 6. The shape of a Decision, checked at COMMIT (deferred), because the entry is inserted first and its options after it,
-- in one transaction:
--   * an option belongs to an entry of kind 'decision';
--   * a Decision has 2 to 4 options and exactly one of them is recommended.
-- Both raise SQLSTATE 23514 (check_violation), which the data layer reads as an invalid input.
create function public.check_card_decision_option_shape() returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if not exists (select 1 from public.card_entries e where e.id = new.entry_id and e.kind = 'decision') then
    raise exception 'card_decision_options belong to a decision entry' using errcode = 'check_violation';
  end if;
  return null;
end;
$$;
create constraint trigger card_decision_options_shape after insert on public.card_decision_options
  deferrable initially deferred
  for each row execute function public.check_card_decision_option_shape();

create function public.check_card_decision_shape() returns trigger
language plpgsql
set search_path = ''
as $$
declare
  total integer;
  recommended integer;
begin
  select count(*), count(*) filter (where o.recommended) into total, recommended
  from public.card_decision_options o where o.entry_id = new.id;
  if total not between 2 and 4 or recommended <> 1 then
    raise exception 'a decision has 2 to 4 options and exactly one recommended' using errcode = 'check_violation';
  end if;
  return null;
end;
$$;
create constraint trigger card_entries_decision_shape after insert on public.card_entries
  deferrable initially deferred
  for each row when (new.kind = 'decision')
  execute function public.check_card_decision_shape();

-- 7. Row-level security: enabled, no policies, not forced; no rights for the API roles.
alter table public.card_decision_options enable row level security;
revoke all on all tables in schema public from anon, authenticated, service_role;
revoke all on all sequences in schema public from anon, authenticated, service_role;
revoke all on all functions in schema public from public, anon, authenticated, service_role;
