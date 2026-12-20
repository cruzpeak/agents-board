-- agents-board: the board's tables (milestone 2, task T2).
--
-- ADDITIVE ONLY. This file is applied to production BEFORE the code that uses
-- it is deployed, so the app on main at that moment must keep working against
-- the migrated database. It therefore creates new tables, one new column with a
-- default on `projects`, and one new helper function. It renames, drops and
-- changes nothing that exists.
--
-- Same conventions as the first migration: named constraints, composite foreign
-- keys that keep rows inside one project, an index for every foreign key, row
-- level security enabled with no policies, no rights for the API roles. Objects
-- are created as `postgres`, so the default privileges of the first migration
-- apply to them.

-- The CLI applies this file in one transaction. Give up after 5 seconds instead of
-- queueing behind a long lock (it would block the app's queries meanwhile).
set local lock_timeout = '5s';

-- 1. Helper: history tables are append-only (the audit_log one names audit_log).
create function public.reject_history_change() returns trigger
language plpgsql
set search_path = ''
as $$
begin
  raise exception '% is append-only', tg_table_name using errcode = 'restrict_violation';
end;
$$;

-- 2. projects: the counter that gives each card its number (next task).
alter table public.projects
  add column last_card_number integer not null default 0;
alter table public.projects
  add constraint projects_last_card_number_check check (last_card_number >= 0);

-- 3. project_stages. Archived, never deleted.
create table public.project_stages (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references public.projects (id) on delete restrict,
  key text not null,
  name text not null,
  position integer not null default 0,
  -- At most this many cards in the stage at once; null means no limit.
  wip_limit integer,
  archived_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint project_stages_project_key_key unique (project_id, key),
  -- Target of the composite foreign keys from cards and card_stage_changes.
  constraint project_stages_project_id_id_key unique (project_id, id),
  constraint project_stages_key_check check (key ~ '^[a-z0-9]+(-[a-z0-9]+)*$' and char_length(key) <= 40),
  constraint project_stages_name_check check (char_length(name) between 1 and 100 and name ~ '[^[:space:]]'),
  constraint project_stages_position_check check (position >= 0),
  constraint project_stages_wip_limit_check check (wip_limit is null or wip_limit > 0)
);

-- 4. cards. Archived, never deleted. The stage is a composite foreign key, so a
-- stage of another project is refused.
create table public.cards (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references public.projects (id) on delete restrict,
  -- Per project, given from projects.last_card_number inside the creating transaction.
  number integer not null,
  title text not null,
  type text not null,
  priority text,
  problem text not null default '',
  technical_approach text not null default '',
  test_plan text not null default '',
  qa_plan text not null default '',
  release_notes text not null default '',
  design_notes text not null default '',
  touches_ui boolean not null default false,
  security_relevant boolean not null default false,
  stage_id uuid not null,
  -- Order inside the stage.
  position integer not null default 0,
  -- "Blocked" is a flag with a reason, not a stage.
  blocked_reason text,
  blocked_at timestamptz,
  branch text,
  pr_url text,
  staging_url text,
  commit_sha text,
  -- Counts every change to the card (any column, its acceptance criteria, a stage move,
  -- block or unblock, archive), except a change of `position` alone (board layout, not
  -- card content). It never goes down (cards_version_no_decrease). Edits and approvals
  -- carry the version they were based on and are refused when it differs (enforced by
  -- the application, not here). card_stage_changes.card_version is the version AFTER the change.
  version integer not null default 1,
  approved_by_user_id uuid references public.users (id) on delete restrict,
  approved_at timestamptz,
  -- The version that was approved, kept as a record. Whether an approval still holds is
  -- decided by the stage, not by comparing versions.
  approved_version integer,
  -- Last acceptance criterion number given; numbers are never reused.
  last_criterion_number integer not null default 0,
  archived_at timestamptz,
  created_by_user_id uuid not null references public.users (id) on delete restrict,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint cards_project_number_key unique (project_id, number),
  -- Target of the composite foreign keys from card_stage_changes.
  constraint cards_project_id_id_key unique (project_id, id),
  constraint cards_stage_fkey
    foreign key (project_id, stage_id) references public.project_stages (project_id, id) on delete restrict,
  constraint cards_number_check check (number > 0),
  constraint cards_title_check check (char_length(title) between 1 and 200 and title ~ '[^[:space:]]'),
  constraint cards_type_check check (type in ('feature', 'bug', 'chore', 'content')),
  constraint cards_priority_check check (priority is null or priority in ('high', 'medium', 'low')),
  constraint cards_problem_check check (char_length(problem) <= 10000),
  constraint cards_technical_approach_check check (char_length(technical_approach) <= 10000),
  constraint cards_test_plan_check check (char_length(test_plan) <= 10000),
  constraint cards_qa_plan_check check (char_length(qa_plan) <= 10000),
  constraint cards_release_notes_check check (char_length(release_notes) <= 10000),
  constraint cards_design_notes_check check (char_length(design_notes) <= 10000),
  constraint cards_position_check check (position >= 0),
  constraint cards_blocked_reason_check check (
    blocked_reason is null or (char_length(blocked_reason) between 1 and 2000 and blocked_reason ~ '[^[:space:]]')
  ),
  -- A blocked card has both a reason and a time; an unblocked one has neither.
  constraint cards_blocked_check check ((blocked_reason is null) = (blocked_at is null)),
  constraint cards_branch_check check (branch is null or char_length(branch) between 1 and 255),
  constraint cards_pr_url_check check (pr_url is null or (char_length(pr_url) <= 2000 and pr_url ~ '^https?://[^[:space:]]+$')),
  constraint cards_staging_url_check check (staging_url is null or (char_length(staging_url) <= 2000 and staging_url ~ '^https?://[^[:space:]]+$')),
  constraint cards_commit_sha_check check (commit_sha is null or commit_sha ~ '^[0-9a-f]{7,40}$'),
  constraint cards_version_check check (version >= 1),
  -- The three approval columns are all null or all set.
  constraint cards_approval_check check (
    (approved_by_user_id is null and approved_at is null and approved_version is null)
    or (approved_by_user_id is not null and approved_at is not null and approved_version is not null)
  ),
  constraint cards_approved_version_check check (approved_version is null or (approved_version >= 1 and approved_version <= version)),
  constraint cards_last_criterion_number_check check (last_criterion_number >= 0)
);
-- Cards of a project by stage and position; also the index of cards_stage_fkey.
create index cards_stage_position_idx on public.cards (project_id, stage_id, position);
create index cards_created_by_user_id_idx on public.cards (created_by_user_id);
create index cards_approved_by_user_id_idx on public.cards (approved_by_user_id) where approved_by_user_id is not null;

-- 5. card_acceptance_criteria: shown as AC1, AC2. Rows may be deleted; their
-- numbers are not reused (cards.last_criterion_number).
create table public.card_acceptance_criteria (
  id uuid primary key default gen_random_uuid(),
  card_id uuid not null references public.cards (id) on delete restrict,
  number integer not null,
  text text not null,
  position integer not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint card_acceptance_criteria_card_number_key unique (card_id, number),
  constraint card_acceptance_criteria_number_check check (number > 0),
  constraint card_acceptance_criteria_text_check check (char_length(text) between 1 and 2000 and text ~ '[^[:space:]]'),
  constraint card_acceptance_criteria_position_check check (position >= 0)
);

-- 6. card_stage_changes: append-only history of a card's stage. The card and
-- both stages go through composite keys carrying project_id, so all three
-- belong to one project. from_stage_id is null only for the creation record.
create table public.card_stage_changes (
  id uuid primary key default gen_random_uuid(),
  card_id uuid not null,
  project_id uuid not null,
  from_stage_id uuid,
  to_stage_id uuid not null,
  actor_user_id uuid not null references public.users (id) on delete restrict,
  kind text not null,
  note text,
  card_version integer not null,
  created_at timestamptz not null default now(),
  constraint card_stage_changes_card_fkey
    foreign key (project_id, card_id) references public.cards (project_id, id) on delete restrict,
  constraint card_stage_changes_from_stage_fkey
    foreign key (project_id, from_stage_id) references public.project_stages (project_id, id) on delete restrict,
  constraint card_stage_changes_to_stage_fkey
    foreign key (project_id, to_stage_id) references public.project_stages (project_id, id) on delete restrict,
  constraint card_stage_changes_kind_check check (kind in ('create', 'move', 'approve', 'send_back', 'edit_return')),
  constraint card_stage_changes_from_stage_check check ((kind = 'create') = (from_stage_id is null)),
  constraint card_stage_changes_note_check check (note is null or char_length(note) <= 2000),
  constraint card_stage_changes_card_version_check check (card_version >= 1)
);
create index card_stage_changes_card_idx on public.card_stage_changes (project_id, card_id, created_at);
create index card_stage_changes_from_stage_idx on public.card_stage_changes (project_id, from_stage_id) where from_stage_id is not null;
create index card_stage_changes_to_stage_idx on public.card_stage_changes (project_id, to_stage_id);
create index card_stage_changes_actor_user_id_idx on public.card_stage_changes (actor_user_id);

-- 7. Triggers.
create trigger project_stages_set_updated_at before update on public.project_stages
  for each row execute function public.set_updated_at();
create trigger cards_set_updated_at before update on public.cards
  for each row execute function public.set_updated_at();
create trigger card_acceptance_criteria_set_updated_at before update on public.card_acceptance_criteria
  for each row execute function public.set_updated_at();

create trigger project_stages_key_immutable before update on public.project_stages
  for each row execute function public.reject_column_change('key', 'project_id');
create trigger cards_immutable before update on public.cards
  for each row execute function public.reject_column_change('project_id', 'number', 'created_by_user_id');
create trigger card_acceptance_criteria_immutable before update on public.card_acceptance_criteria
  for each row execute function public.reject_column_change('card_id', 'number');

create trigger project_stages_no_delete before delete on public.project_stages
  for each row execute function public.reject_row_delete('archive the stage instead');
create function public.reject_version_decrease() returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.version < old.version then
    raise exception 'cards.version cannot go down' using errcode = 'restrict_violation';
  end if;
  return new;
end;
$$;
create trigger cards_version_no_decrease before update on public.cards
  for each row execute function public.reject_version_decrease();
create trigger cards_no_delete before delete on public.cards
  for each row execute function public.reject_row_delete('archive the card instead');

create trigger card_stage_changes_no_update before update or delete on public.card_stage_changes
  for each row execute function public.reject_history_change();
create trigger card_stage_changes_no_truncate before truncate on public.card_stage_changes
  for each statement execute function public.reject_history_change();

-- 8. Row-level security: enabled, no policies, not forced.
alter table public.project_stages enable row level security;
alter table public.cards enable row level security;
alter table public.card_acceptance_criteria enable row level security;
alter table public.card_stage_changes enable row level security;

-- 9. Rights: nothing for the API roles (belt and braces next to the default privileges).
revoke all on all tables in schema public from anon, authenticated, service_role;
revoke all on all sequences in schema public from anon, authenticated, service_role;
revoke all on all functions in schema public from public, anon, authenticated, service_role;

-- 10. Default stages for every project that already exists. Safe to run twice:
-- a project that already has a stage with the key is left alone. lib/projects/data.ts
-- (DEFAULT_STAGES) seeds new projects with the same values; a test compares them.
insert into public.project_stages (project_id, key, name, position, wip_limit)
select p.id, s.key, s.name, s.position, s.wip_limit
from public.projects p
cross join (values
  ('backlog', 'Backlog', 0, null::integer),
  ('refining', 'Refining', 1, 3),
  ('awaiting-approval', 'Awaiting approval', 2, null),
  ('ready', 'Ready', 3, null),
  ('in-development', 'In development', 4, null),
  ('in-review', 'In review', 5, null),
  ('qa-on-pre', 'QA on PRE', 6, null),
  ('done', 'Done', 7, null)
) as s (key, name, position, wip_limit)
on conflict (project_id, key) do nothing;
