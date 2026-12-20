-- agents-board: agent tokens (milestone 4, task A3). Rules: docs/agents.md, "Tokens".
--
-- An agent signs in to the board's API with a bearer token. This file adds the table that holds them: one row per token,
-- scoped to ONE membership (a user in a project), so it can act in that project only. Only the SHA-256 of the token is
-- stored, never the token. At most two tokens are active for a membership, so a rotation can overlap.
--
-- ADDITIVE ONLY. This file is applied to production BEFORE the code that uses it is deployed, so the release that is live
-- at that moment must keep working against the migrated database. It only creates a new table, its indexes, two trigger
-- functions and their triggers. It touches no existing table, column, constraint, index or function, and the live release
-- never reads or writes `agent_tokens`. The only link to an existing table is a foreign key FROM the new table TO
-- `project_members` and `users`: adding it takes a SHARE ROW EXCLUSIVE lock on those two tables for the length of the
-- statement (the new table is empty), which waits for running writes and does not block reads.
--
-- LOCKS. The CLI applies this file in one transaction, so every lock is held to its end. `lock_timeout` below makes the file
-- give up (and roll back whole) after 5 seconds instead of queueing behind a long query, which would block the app's
-- queries meanwhile. Nothing is lost: the production build fails and the previous release keeps running; the next build
-- tries again.
--
-- It cannot be run twice by hand: the second run fails on `create table`, and the file is whole or nothing. The CLI
-- records it in its history, and runs each file once.
--
-- Same conventions as the earlier migrations: named constraints, a composite foreign key that keeps the member inside the
-- project, an index for every foreign key, row-level security enabled with no policies, no rights for the API roles.

set local lock_timeout = '5s';

-- 1. agent_tokens. Nothing in a row can be turned back into the token: `token_hash` is the SHA-256 of a 256-bit random
-- value (so no slow hash and no pepper are needed) and `display_prefix` is the first 12 characters of the token
-- ("aoa_" and 8 random ones: 48 of the 256 bits), for display and for a log search.
create table public.agent_tokens (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null,
  member_id uuid not null,
  -- 1 or 2: which of the membership's two places this token holds (up to two active at a time).
  slot smallint not null,
  -- Lowercase hex SHA-256 of the whole token string (UTF-8, "aoa_" included). The token itself is never stored.
  token_hash text not null,
  -- The first 12 characters of the token: "aoa_" and 8 random ones.
  display_prefix text not null,
  label text not null,
  created_by_user_id uuid not null references public.users (id) on delete restrict,
  created_at timestamptz not null default now(),
  -- Set by authentication at most once a minute. Bookkeeping: it is not audited.
  last_used_at timestamptz,
  -- No expiry by default; the column exists for later.
  expires_at timestamptz,
  revoked_at timestamptz,
  revoked_by_user_id uuid references public.users (id) on delete restrict,
  -- The member belongs to the project. Removing the membership removes its tokens.
  constraint agent_tokens_member_fkey
    foreign key (project_id, member_id) references public.project_members (project_id, id) on delete cascade,
  constraint agent_tokens_token_hash_key unique (token_hash),
  constraint agent_tokens_token_hash_check check (token_hash ~ '^[0-9a-f]{64}$'),
  constraint agent_tokens_display_prefix_check check (display_prefix ~ '^aoa_[A-Za-z0-9_-]{8}$'),
  constraint agent_tokens_slot_check check (slot in (1, 2)),
  constraint agent_tokens_label_check check (char_length(label) between 1 and 100 and label ~ '[^[:space:]]'),
  constraint agent_tokens_revoked_check check ((revoked_at is null) = (revoked_by_user_id is null)),
  constraint agent_tokens_expires_check check (expires_at is null or expires_at > created_at)
);

-- At most one active token per place, so at most two per membership. "Active" here means "not revoked": an expired token
-- keeps its place until it is revoked.
create unique index agent_tokens_active_slot_idx on public.agent_tokens (member_id, slot) where revoked_at is null;
-- Indexes for the foreign keys (tests/db/catalog.test.ts requires one for each).
create index agent_tokens_member_idx on public.agent_tokens (project_id, member_id);
create index agent_tokens_created_by_idx on public.agent_tokens (created_by_user_id);
create index agent_tokens_revoked_by_idx on public.agent_tokens (revoked_by_user_id);

-- 2. Tokens are for agents, never for a person. `users.kind` cannot change (users_immutable), so checking at insert is
-- enough. A membership that does not exist is left to the foreign key.
create function public.check_agent_token_member() returns trigger
language plpgsql
set search_path = ''
as $$
declare
  member_kind text;
begin
  select u.kind into member_kind
  from public.project_members m
  join public.users u on u.id = m.user_id
  where m.id = new.member_id;
  if found and member_kind <> 'agent' then
    raise exception 'agent_tokens: tokens are for agents only' using errcode = 'restrict_violation';
  end if;
  return new;
end;
$$;
create trigger agent_tokens_agents_only before insert on public.agent_tokens
  for each row execute function public.check_agent_token_member();

-- 3. What a token is never changes; only `last_used_at` and the revocation move.
create trigger agent_tokens_immutable before update on public.agent_tokens
  for each row execute function public.reject_column_change(
    'id', 'project_id', 'member_id', 'slot', 'token_hash', 'display_prefix', 'label', 'created_by_user_id', 'created_at', 'expires_at'
  );

-- 4. Once revoked, a token stays revoked, with the same time and the same person.
create function public.guard_agent_token_revoke() returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if old.revoked_at is not null
    and (new.revoked_at is distinct from old.revoked_at or new.revoked_by_user_id is distinct from old.revoked_by_user_id) then
    raise exception 'agent_tokens: a revoked token stays revoked' using errcode = 'restrict_violation';
  end if;
  return new;
end;
$$;
create trigger agent_tokens_revoke_once before update on public.agent_tokens
  for each row execute function public.guard_agent_token_revoke();

-- No delete trigger: removing a membership must be able to remove its tokens, and no function of the app deletes one.

-- 5. Row-level security: enabled, no policies, not forced; no rights for the API roles.
alter table public.agent_tokens enable row level security;
revoke all on all tables in schema public from anon, authenticated, service_role;
revoke all on all sequences in schema public from anon, authenticated, service_role;
revoke all on all functions in schema public from public, anon, authenticated, service_role;
