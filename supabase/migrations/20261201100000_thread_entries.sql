-- agents-board: the thread of a card (milestone 3, task T2). Rules: docs/threads.md.
--
-- ADDITIVE ONLY. This file is applied to production BEFORE the code that uses it is
-- deployed, so the release that is live at that moment must keep working against the
-- migrated database. It therefore adds two tables, and on existing tables only columns that
-- are nullable or have a default, plus constraints no statement of that release can break:
--   * project_stages.acting_role_id, card_stage_changes.* (nullable, never set by the old
--     code, so a foreign key or a length check on them has nothing to refuse);
--   * cards.last_entry_number (default 0, check >= 0);
--   * one unique constraint on card_stage_changes (card_id, id), true for any row because
--     id is already unique.
-- Nothing is dropped, renamed or retyped.
--
-- Same conventions as the first two migrations: named constraints, composite foreign keys
-- that keep rows inside one project, an index for every foreign key, row-level security
-- enabled with no policies, no rights for the API roles.

-- The CLI applies this file in one transaction. Give up after 5 seconds instead of queueing
-- behind a long lock (it would block the app's queries meanwhile).
set local lock_timeout = '5s';

-- 1. The role that acts in each stage. Null: nobody acts there (In review, Done).
alter table public.project_stages add column acting_role_id uuid;
alter table public.project_stages
  add constraint project_stages_acting_role_fkey
  foreign key (project_id, acting_role_id) references public.project_roles (project_id, id) on delete restrict;
create index project_stages_acting_role_idx on public.project_stages (project_id, acting_role_id) where acting_role_id is not null;

-- 2. The fields of a handoff, next to the existing note (its summary), and the two roles.
alter table public.card_stage_changes
  add column verified text,
  add column not_verified text,
  add column changes_made text,
  add column next_step text,
  add column from_role_id uuid,
  add column to_role_id uuid;
alter table public.card_stage_changes
  add constraint card_stage_changes_verified_check check (verified is null or char_length(verified) <= 5000),
  add constraint card_stage_changes_not_verified_check check (not_verified is null or char_length(not_verified) <= 5000),
  add constraint card_stage_changes_changes_made_check check (changes_made is null or char_length(changes_made) <= 5000),
  add constraint card_stage_changes_next_step_check check (next_step is null or char_length(next_step) <= 5000),
  add constraint card_stage_changes_from_role_fkey
    foreign key (project_id, from_role_id) references public.project_roles (project_id, id) on delete restrict,
  add constraint card_stage_changes_to_role_fkey
    foreign key (project_id, to_role_id) references public.project_roles (project_id, id) on delete restrict,
  -- Target of the composite foreign key from card_entries (an entry shows a stage change of its own card).
  add constraint card_stage_changes_card_id_id_key unique (card_id, id);
create index card_stage_changes_from_role_idx on public.card_stage_changes (project_id, from_role_id) where from_role_id is not null;
create index card_stage_changes_to_role_idx on public.card_stage_changes (project_id, to_role_id) where to_role_id is not null;

-- 3. The number of the latest entry of the card (the next entry gets this plus one).
alter table public.cards add column last_entry_number integer not null default 0;
alter table public.cards add constraint cards_last_entry_number_check check (last_entry_number >= 0);

-- 4. card_entries: one row per entry of a card's thread. Never deleted. The text of an entry is
-- removed by setting removed_at, removed_by_user_id and clearing body (the row stays).
create table public.card_entries (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null,
  card_id uuid not null,
  -- Per card, from 1, given from cards.last_entry_number inside the writing transaction.
  number integer not null,
  kind text not null,
  -- For an entry the app writes, the member whose action caused it.
  author_user_id uuid not null references public.users (id) on delete restrict,
  body text,
  -- Addressed to a user or to a role of the project, never both.
  addressed_user_id uuid references public.users (id) on delete restrict,
  addressed_role_id uuid,
  -- Answer: the question it answers.
  answers_entry_id uuid,
  -- Question: blocking, and how it was closed.
  blocking boolean not null default false,
  closed_at timestamptz,
  closed_by_user_id uuid references public.users (id) on delete restrict,
  closed_how text,
  closed_answer_entry_id uuid,
  -- Handoff: the stage change it shows (its text lives there).
  stage_change_id uuid,
  -- Event: its type and, where it applies, the version of the card after the change.
  event_type text,
  card_version integer,
  removed_at timestamptz,
  removed_by_user_id uuid references public.users (id) on delete restrict,
  created_at timestamptz not null default now(),
  constraint card_entries_card_fkey
    foreign key (project_id, card_id) references public.cards (project_id, id) on delete restrict,
  constraint card_entries_addressed_role_fkey
    foreign key (project_id, addressed_role_id) references public.project_roles (project_id, id) on delete restrict,
  constraint card_entries_card_number_key unique (card_id, number),
  -- Targets of the composite foreign keys below and of card_entry_tags.
  constraint card_entries_card_id_id_key unique (card_id, id),
  constraint card_entries_project_id_id_key unique (project_id, id),
  -- One answer per question; and the target of card_entries_closed_answer_fkey.
  constraint card_entries_answers_entry_id_key unique (answers_entry_id),
  constraint card_entries_answers_entry_id_id_key unique (answers_entry_id, id),
  -- One entry per stage change.
  constraint card_entries_stage_change_id_key unique (stage_change_id),
  constraint card_entries_answers_fkey
    foreign key (card_id, answers_entry_id) references public.card_entries (card_id, id) on delete restrict,
  -- The answer that closes a question is an answer TO that question.
  constraint card_entries_closed_answer_fkey
    foreign key (id, closed_answer_entry_id) references public.card_entries (answers_entry_id, id) on delete restrict,
  constraint card_entries_stage_change_fkey
    foreign key (card_id, stage_change_id) references public.card_stage_changes (card_id, id) on delete restrict,
  constraint card_entries_number_check check (number > 0),
  constraint card_entries_kind_check check (kind in ('comment', 'question', 'answer', 'decision', 'handoff', 'event')),
  constraint card_entries_body_check check (body is null or (char_length(body) <= 10000 and body ~ '[^[:space:]]')),
  -- A handoff has no body of its own: its text lives on the stage change.
  constraint card_entries_handoff_body_check check (kind <> 'handoff' or body is null),
  -- A message has text, unless the owner removed it.
  constraint card_entries_body_required_check check (
    kind not in ('comment', 'question', 'answer') or body is not null or removed_at is not null
  ),
  constraint card_entries_removed_check check ((removed_at is null) = (removed_by_user_id is null)),
  constraint card_entries_removed_body_check check (removed_at is null or body is null),
  -- Removing the text of a question also withdraws it (a Decision will be added by its task).
  constraint card_entries_removed_question_check check (kind <> 'question' or removed_at is null or closed_at is not null),
  constraint card_entries_addressee_check check (addressed_user_id is null or addressed_role_id is null),
  constraint card_entries_question_addressee_check check (
    kind <> 'question' or (addressed_user_id is null) <> (addressed_role_id is null)
  ),
  constraint card_entries_handoff_check check ((kind = 'handoff') = (stage_change_id is not null)),
  constraint card_entries_answer_check check ((kind = 'answer') = (answers_entry_id is not null)),
  constraint card_entries_blocking_check check (not blocking or kind in ('question', 'decision')),
  constraint card_entries_closed_kind_check check (closed_at is null or kind = 'question'),
  constraint card_entries_closed_check check (
    (closed_at is null) = (closed_by_user_id is null) and (closed_at is null) = (closed_how is null)
  ),
  constraint card_entries_closed_how_check check (closed_how is null or closed_how in ('answered', 'withdrawn')),
  constraint card_entries_closed_answer_check check ((closed_how is not distinct from 'answered') = (closed_answer_entry_id is not null)),
  constraint card_entries_event_type_check check (
    event_type is null or event_type in ('blocked', 'unblocked', 'archived', 'restored', 'card_changed')
  ),
  constraint card_entries_event_kind_check check ((kind = 'event') = (event_type is not null)),
  constraint card_entries_card_version_check check (card_version is null or (kind = 'event' and card_version >= 1)),
  constraint card_entries_card_changed_version_check check (event_type is distinct from 'card_changed' or card_version is not null)
);
-- A card's entries in number order: the index of card_entries_card_number_key (card_id, number).
-- A card's open blocking questions (and, later, Decisions).
create index card_entries_open_blocking_idx on public.card_entries (card_id, number)
  where blocking and closed_at is null and removed_at is null;
-- Indexes of the foreign keys.
create index card_entries_project_card_idx on public.card_entries (project_id, card_id);
create index card_entries_author_user_id_idx on public.card_entries (author_user_id);
create index card_entries_addressed_user_id_idx on public.card_entries (addressed_user_id) where addressed_user_id is not null;
create index card_entries_addressed_role_idx on public.card_entries (project_id, addressed_role_id) where addressed_role_id is not null;
create index card_entries_answers_idx on public.card_entries (card_id, answers_entry_id) where answers_entry_id is not null;
create index card_entries_closed_answer_idx on public.card_entries (id, closed_answer_entry_id) where closed_answer_entry_id is not null;
create index card_entries_closed_by_user_id_idx on public.card_entries (closed_by_user_id) where closed_by_user_id is not null;
create index card_entries_removed_by_user_id_idx on public.card_entries (removed_by_user_id) where removed_by_user_id is not null;
create index card_entries_stage_change_idx on public.card_entries (card_id, stage_change_id) where stage_change_id is not null;

-- 5. card_entry_tags: the user or role an entry tags.
create table public.card_entry_tags (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null,
  entry_id uuid not null,
  tagged_user_id uuid references public.users (id) on delete restrict,
  tagged_role_id uuid,
  created_at timestamptz not null default now(),
  constraint card_entry_tags_entry_fkey
    foreign key (project_id, entry_id) references public.card_entries (project_id, id) on delete restrict,
  constraint card_entry_tags_role_fkey
    foreign key (project_id, tagged_role_id) references public.project_roles (project_id, id) on delete restrict,
  -- Exactly one of the two.
  constraint card_entry_tags_target_check check ((tagged_user_id is null) <> (tagged_role_id is null)),
  -- No duplicates (a null never equals another, so each key only counts its own kind of tag).
  constraint card_entry_tags_entry_user_key unique (entry_id, tagged_user_id),
  constraint card_entry_tags_entry_role_key unique (entry_id, tagged_role_id)
);
create index card_entry_tags_entry_idx on public.card_entry_tags (project_id, entry_id);
create index card_entry_tags_user_idx on public.card_entry_tags (tagged_user_id) where tagged_user_id is not null;
create index card_entry_tags_role_idx on public.card_entry_tags (project_id, tagged_role_id) where tagged_role_id is not null;

-- 6. Triggers. The thread is never deleted from and never edited (decision 21). card_entries
-- accepts an UPDATE only of these kinds, each refused otherwise with SQLSTATE 23001
-- (restrict_violation) and a fixed message:
--   * every other column never changes, 'card_entries.<column> cannot be changed' (the first
--     differing column in table order). The rule names what MAY change (the columns below), so a
--     column added later is protected until a migration says otherwise;
--   * body: only from text to null, and only in the same update that sets removed_at and
--     removed_by_user_id: 'card_entries.body can only be removed together with removed_at';
--   * removed_at, removed_by_user_id: only from null to set, once: 'card_entries removal fields are
--     set once';
--   * closed_at, closed_by_user_id, closed_how, closed_answer_entry_id: only from null to set, once:
--     'card_entries closing fields are set once'.
create function public.guard_card_entry_update() returns trigger
language plpgsql
set search_path = ''
as $$
declare
  col text;
begin
  -- The columns that may change are the ones the three rules below govern; any other difference is refused.
  for col in
    select a.attname::text from pg_attribute a
    where a.attrelid = tg_relid and a.attnum > 0 and not a.attisdropped
    order by a.attnum
  loop
    if col <> all (array['body', 'removed_at', 'removed_by_user_id', 'closed_at', 'closed_by_user_id', 'closed_how', 'closed_answer_entry_id'])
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
          or new.closed_how is distinct from old.closed_how or new.closed_answer_entry_id is distinct from old.closed_answer_entry_id) then
    raise exception 'card_entries closing fields are set once' using errcode = 'restrict_violation';
  end if;
  return new;
end;
$$;
create trigger card_entries_guard_update before update on public.card_entries
  for each row execute function public.guard_card_entry_update();
create trigger card_entries_no_delete before delete on public.card_entries
  for each row execute function public.reject_row_delete('the thread is never deleted from');
create trigger card_entries_no_truncate before truncate on public.card_entries
  for each statement execute function public.reject_history_change();
-- A tag is never changed or deleted either.
create trigger card_entry_tags_no_change before update or delete on public.card_entry_tags
  for each row execute function public.reject_history_change();
create trigger card_entry_tags_no_truncate before truncate on public.card_entry_tags
  for each statement execute function public.reject_history_change();

-- 7. Row-level security: enabled, no policies, not forced; no rights for the API roles.
alter table public.card_entries enable row level security;
alter table public.card_entry_tags enable row level security;
revoke all on all tables in schema public from anon, authenticated, service_role;
revoke all on all sequences in schema public from anon, authenticated, service_role;
revoke all on all functions in schema public from public, anon, authenticated, service_role;

-- 8. The acting role of each stage, for every project that already exists (where the stage and
-- the role with those keys both exist and is not archived). lib/projects/data.ts (DEFAULT_STAGES)
-- gives new projects the same; tests/db/threads-migration.test.ts compares them. Safe to run twice.
update public.project_stages s
set acting_role_id = r.id
from (values
  ('backlog', 'product'),
  ('refining', 'product'),
  ('awaiting-approval', 'approver'),
  ('ready', 'developer'),
  ('in-development', 'developer'),
  ('qa-on-pre', 'qa')
) as m (stage_key, role_key)
join public.project_roles r on r.key = m.role_key and r.archived_at is null
where s.key = m.stage_key and r.project_id = s.project_id and s.acting_role_id is null;

-- 9. The "from" and "to" role of the stage changes that have no entry yet (all of them now; a later
-- pass that repeats steps 9 and 10 touches only the ones written since). card_stage_changes is append-only
-- (a trigger refuses every update), so the trigger is off for this one statement and on again
-- right after, inside this transaction. The same for the card's updated_at, which a counter
-- update must not touch.
alter table public.card_stage_changes disable trigger card_stage_changes_no_update;
update public.card_stage_changes c
set from_role_id = (select s.acting_role_id from public.project_stages s where s.project_id = c.project_id and s.id = c.from_stage_id),
    to_role_id = (select s.acting_role_id from public.project_stages s where s.project_id = c.project_id and s.id = c.to_stage_id)
where not exists (select 1 from public.card_entries e where e.stage_change_id = c.id);
alter table public.card_stage_changes enable trigger card_stage_changes_no_update;

-- 10. One handoff entry for every stage change that has none: per card in the order of
-- card_version, created_at, id (the version is the real order: created_at is the time the
-- transaction started, and the project lock lets a later one start earlier), numbered after the card's latest entry (from 1 for a card with none), by
-- the stage change's actor, at the stage change's time. Then the counters.
insert into public.card_entries (project_id, card_id, number, kind, author_user_id, stage_change_id, created_at)
select c.project_id, c.card_id,
       k.last_entry_number + row_number() over (partition by c.card_id order by c.card_version, c.created_at, c.id),
       'handoff', c.actor_user_id, c.id, c.created_at
from public.card_stage_changes c
join public.cards k on k.id = c.card_id
where not exists (select 1 from public.card_entries e where e.stage_change_id = c.id);

alter table public.cards disable trigger cards_set_updated_at;
update public.cards k
set last_entry_number = (select max(e.number) from public.card_entries e where e.card_id = k.id)
where exists (select 1 from public.card_entries e where e.card_id = k.id);
alter table public.cards enable trigger cards_set_updated_at;
