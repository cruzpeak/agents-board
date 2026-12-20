-- agents-board: notifications, the inbox of every member (milestone 4, task A8). Rules: docs/threads.md, "Notifications".
--
-- One row per member told about one entry: who (a member of the project), which card and entry, why (`cause`), through which
-- role when it reached the member through a role, and when it closed and how. Written by lib/notifications/notify.ts in the
-- transaction of the change that caused it, after that transaction took the project lock; closed in the transaction of the
-- change that closes it, or by the member's dismiss. Never the text of anything: the entry holds the text.
--
-- The member is referenced through project_members (project_id, user_id), so only a member of the project can hold a row, and
-- removing a membership (no such operation yet) deletes that member's rows by cascade. Cards and entries are never deleted.
--
-- ADDITIVE ONLY. This file is applied to production BEFORE the code that uses it is deployed, so the release that is live at
-- that moment must keep working against the migrated database. It only creates a new table, its indexes, one trigger function
-- and its triggers. It touches no existing table, column, constraint, index or function, and the live release never reads or
-- writes notifications. The foreign keys FROM the new table TO project_members, cards, card_entries and project_roles take a
-- SHARE ROW EXCLUSIVE lock on those four tables for the length of the statement (the new table is empty), which waits for
-- running writes and does not block reads. lock_timeout makes the file give up (and roll back whole) after 5 seconds.
--
-- It cannot be run twice by hand: the second run fails on `create table`. Same conventions as the earlier migrations: named
-- constraints, an index for every foreign key, row-level security enabled with no policies, no rights for the API roles.

set local lock_timeout = '5s';

create table public.notifications (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null,
  -- The member told (users.id of a project member).
  user_id uuid not null,
  card_id uuid not null,
  -- The entry it is about: the question, the answer, the handoff, the tagging message or the Decision that was picked.
  entry_id uuid not null,
  -- question: a question addressed to the member or a role it holds. handoff: the card entered a stage whose acting role the
  -- member holds. tag: the member or a role it holds was tagged. answer: the member's own question was answered.
  -- decision_picked: an option of the member's own Decision was picked.
  cause text not null,
  -- The role it reached the member through; null when the member was addressed, tagged or asked by name.
  via_role_id uuid,
  created_at timestamptz not null default now(),
  closed_at timestamptz,
  -- acted: the member did what closes it (answered the question, moved the card on). dismissed: the member dismissed it.
  -- obsolete: something else closed it (another member answered, the question was withdrawn, the card left the stage, the
  -- entry's text was removed).
  closed_how text,
  constraint notifications_member_fkey
    foreign key (project_id, user_id) references public.project_members (project_id, user_id) on delete cascade,
  constraint notifications_card_fkey
    foreign key (project_id, card_id) references public.cards (project_id, id) on delete restrict,
  constraint notifications_entry_fkey
    foreign key (card_id, entry_id) references public.card_entries (card_id, id) on delete restrict,
  constraint notifications_via_role_fkey
    foreign key (project_id, via_role_id) references public.project_roles (project_id, id) on delete restrict,
  -- One row per member per entry: several reasons on one entry (addressed and tagged) give one row.
  constraint notifications_user_entry_key unique (user_id, entry_id),
  constraint notifications_cause_check check (cause in ('question', 'handoff', 'tag', 'answer', 'decision_picked')),
  constraint notifications_closed_how_check check (closed_how is null or closed_how in ('acted', 'dismissed', 'obsolete')),
  constraint notifications_closed_check check ((closed_at is null) = (closed_how is null)),
  constraint notifications_via_role_check check (via_role_id is null or cause in ('question', 'handoff', 'tag')),
  constraint notifications_handoff_via_check check (cause <> 'handoff' or via_role_id is not null)
);

-- The inbox: a member's open items in one project, oldest first (and the count A11 sends).
create index notifications_user_open_idx on public.notifications (user_id, project_id, created_at) where closed_at is null;
-- At most one open tag item and one open handoff item per member per card (the fan-out bound of docs/threads.md).
create unique index notifications_open_tag_key on public.notifications (user_id, card_id)
  where cause = 'tag' and closed_at is null;
create unique index notifications_open_handoff_key on public.notifications (user_id, card_id)
  where cause = 'handoff' and closed_at is null;
-- Indexes for the foreign keys (tests/db/catalog.test.ts requires one for each), also the closings' lookups: by card (a stage
-- change closes the card's open handoff items) and by entry (a question closed, an entry's text removed).
create index notifications_member_idx on public.notifications (project_id, user_id);
create index notifications_card_idx on public.notifications (project_id, card_id);
create index notifications_entry_idx on public.notifications (card_id, entry_id);
create index notifications_via_role_idx on public.notifications (project_id, via_role_id) where via_role_id is not null;

-- Who, what and why never change; the closing is set once.
create trigger notifications_immutable before update on public.notifications
  for each row execute function public.reject_column_change(
    'id', 'project_id', 'user_id', 'card_id', 'entry_id', 'cause', 'via_role_id', 'created_at'
  );

create function public.guard_notification_close() returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if old.closed_at is not null
    and (new.closed_at is distinct from old.closed_at or new.closed_how is distinct from old.closed_how) then
    raise exception 'notifications closing fields are set once' using errcode = 'restrict_violation';
  end if;
  return new;
end;
$$;
create trigger notifications_close_once before update on public.notifications
  for each row execute function public.guard_notification_close();

-- No delete trigger: the cascade from project_members must be able to delete, and a later task may prune closed rows.

-- Row-level security: enabled, no policies, not forced; no rights for the API roles.
alter table public.notifications enable row level security;
revoke all on all tables in schema public from anon, authenticated, service_role;
revoke all on all sequences in schema public from anon, authenticated, service_role;
revoke all on all functions in schema public from public, anon, authenticated, service_role;
