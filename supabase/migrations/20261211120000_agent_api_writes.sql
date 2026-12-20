-- agents-board: the agent API's call log and idempotency store (milestone 4, task A7). Rules: docs/agents.md, "Writes".
--
-- One row per write call that reached the write transaction: which token and agent made it, the operation, the answer's
-- status, and the card and entry numbers. Never the request body, a query value, a header, the token or its hash. While a
-- call's idempotency key is live (24 hours) the row also holds the key, a SHA-256 of the canonical request and the answer
-- that was given, so a retry with the same key gets the same answer and writes nothing; after that those three columns are
-- set to null by the app (lazily, on the membership's next write) and the rest stays as the log.
--
-- No foreign key to agent_tokens or project_members: removing a membership deletes its tokens (agent_tokens cascades), and
-- the log must neither block that nor lose its rows. token_id and member_id are kept as plain uuids. project_id and user_id
-- reference projects and users, which the app never deletes (audit_log already restricts both).
--
-- ADDITIVE ONLY. This file is applied to production BEFORE the code that uses it is deployed, so the release that is live
-- at that moment must keep working against the migrated database. It only creates a new table, its indexes, one trigger
-- function and its triggers. It touches no existing table, column, constraint, index or function, and the live release
-- never reads or writes agent_api_writes. The foreign keys FROM the new table TO projects and users take a SHARE ROW
-- EXCLUSIVE lock on those two tables for the length of the statement (the new table is empty), which waits for running
-- writes and does not block reads. lock_timeout makes the file give up (and roll back whole) after 5 seconds.
--
-- It cannot be run twice by hand: the second run fails on `create table`. Same conventions as the earlier migrations: named
-- constraints, an index for every foreign key, row-level security enabled with no policies, no rights for the API roles.

set local lock_timeout = '5s';

create table public.agent_api_writes (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references public.projects (id) on delete restrict,
  -- The agent (users.id) the token acted for: the actor of the data function's audit row.
  user_id uuid not null references public.users (id) on delete restrict,
  -- No foreign keys (see above). The membership is the idempotency scope; the token is the rate-limit scope.
  member_id uuid not null,
  token_id uuid not null,
  -- 'rest' now; 'mcp' from task A10.
  via text not null default 'rest',
  -- The operation's name, for example 'create-card' or 'post-comment' (lib/agent-api/errors.ts, Operation).
  operation text not null,
  -- The HTTP status of the answer that was given.
  status smallint not null,
  -- The card the call named or made, and the entry it wrote, when there is one.
  card_number integer,
  entry_number integer,
  -- Live for 24 hours, then set to null together (by the app). The key is the client's Idempotency-Key header.
  idempotency_key text,
  -- Lowercase hex SHA-256 of the canonical request (operation, path numbers, parsed body). Not the token's hash.
  request_hash text,
  -- The answer's JSON body as it was sent (numbers, versions, codes and messages; never member text).
  response jsonb,
  created_at timestamptz not null default now(),
  constraint agent_api_writes_via_check check (via in ('rest', 'mcp')),
  constraint agent_api_writes_operation_check check (char_length(operation) <= 40 and operation ~ '^[a-z]+(-[a-z]+)*$'),
  constraint agent_api_writes_status_check check (status between 200 and 599),
  constraint agent_api_writes_card_number_check check (card_number is null or card_number >= 1),
  constraint agent_api_writes_entry_number_check check (entry_number is null or entry_number >= 1),
  constraint agent_api_writes_key_check check (idempotency_key is null or idempotency_key ~ '^[A-Za-z0-9_.:-]{8,128}$'),
  constraint agent_api_writes_request_hash_check check (request_hash is null or request_hash ~ '^[0-9a-f]{64}$'),
  constraint agent_api_writes_response_check check (
    response is null or (jsonb_typeof(response) = 'object' and octet_length(response::text) <= 16384)
  ),
  -- The three idempotency columns are set together and cleared together.
  constraint agent_api_writes_key_set_check check (
    (idempotency_key is null) = (request_hash is null) and (idempotency_key is null) = (response is null)
  )
);

-- One live use of a key per membership (the idempotency scope). A key that was cleared after 24 hours is free again.
create unique index agent_api_writes_member_key_key on public.agent_api_writes (member_id, idempotency_key)
  where idempotency_key is not null;
-- The rate limit counts a token's rows of the last hour.
create index agent_api_writes_token_created_idx on public.agent_api_writes (token_id, created_at);
-- The lazy expiry finds a membership's live keys by age.
create index agent_api_writes_member_live_idx on public.agent_api_writes (member_id, created_at)
  where idempotency_key is not null;
-- Indexes for the foreign keys (tests/db/catalog.test.ts requires one for each), also the log's two natural reads.
create index agent_api_writes_project_created_idx on public.agent_api_writes (project_id, created_at);
create index agent_api_writes_user_created_idx on public.agent_api_writes (user_id, created_at);

-- A row is a record: nothing in it changes, except that the three idempotency columns may be set to null (all three at
-- once, which the key_set check enforces) when the key expires.
create trigger agent_api_writes_immutable before update on public.agent_api_writes
  for each row execute function public.reject_column_change(
    'id', 'project_id', 'user_id', 'member_id', 'token_id', 'via', 'operation', 'status', 'card_number', 'entry_number', 'created_at'
  );

create function public.guard_agent_api_write_expiry() returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.idempotency_key is not null
    and (new.idempotency_key is distinct from old.idempotency_key
      or new.request_hash is distinct from old.request_hash
      or new.response is distinct from old.response) then
    raise exception 'agent_api_writes: a stored answer is never changed, only cleared' using errcode = 'restrict_violation';
  end if;
  return new;
end;
$$;
create trigger agent_api_writes_expiry_only before update on public.agent_api_writes
  for each row execute function public.guard_agent_api_write_expiry();

create trigger agent_api_writes_no_delete before delete on public.agent_api_writes
  for each row execute function public.reject_row_delete('the call log is kept');

-- Row-level security: enabled, no policies, not forced; no rights for the API roles.
alter table public.agent_api_writes enable row level security;
revoke all on all tables in schema public from anon, authenticated, service_role;
revoke all on all sequences in schema public from anon, authenticated, service_role;
revoke all on all functions in schema public from public, anon, authenticated, service_role;
