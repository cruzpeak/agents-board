-- agents-board: first migration (task M1-T3).
--
-- Access model
--   * The app reads and writes the database only on the server, as the table
--     owner (`postgres`), through Drizzle over postgres.js.
--   * Second lock: row-level security is ENABLED on every table with NO
--     policies, and the Supabase API roles hold no rights on `public`.
--     RLS is not FORCED, because the owner must keep working.
--   * Future objects start with no API-role rights ONLY when `postgres` creates
--     them. `pg_default_acl` also holds default grants set by `supabase_admin`
--     (to anon, authenticated and service_role), and `postgres` cannot change
--     those ("permission denied to change default privileges"). The rule is
--     therefore: objects in `public` are always created as `postgres`, through
--     migrations. A test checks that every object in `public` is owned by it.
--   * `service_role` is revoked too. It bypasses RLS, and the app never needs
--     it for `public`: the secret key is only for the Auth admin API, which
--     works on the `auth` schema.
--
-- Plain SET, not SET LOCAL, if one is ever added: the Supabase CLI does not
-- wrap a migration in a transaction.

-- 1. No default rights for the API roles, set BEFORE any object is created.
alter default privileges for role postgres in schema public revoke all on tables from anon, authenticated, service_role;
alter default privileges for role postgres in schema public revoke all on sequences from anon, authenticated, service_role;
alter default privileges for role postgres in schema public revoke all on functions from anon, authenticated, service_role;
-- PUBLIC's built-in EXECUTE on new functions is not schema-scoped: this applies
-- to functions `postgres` creates in any schema, not just `public`.
alter default privileges for role postgres revoke execute on functions from public;

-- 2. Helper functions (triggers).
create function public.set_updated_at() returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

-- Refuses an UPDATE that changes any of the columns named in the trigger
-- arguments. Used for slugs, role keys and ownership links.
create function public.reject_column_change() returns trigger
language plpgsql
set search_path = ''
as $$
declare
  col text;
begin
  foreach col in array tg_argv loop
    if to_jsonb(old) -> col is distinct from to_jsonb(new) -> col then
      raise exception '%.% cannot be changed', tg_table_name, col
        using errcode = 'restrict_violation';
    end if;
  end loop;
  return new;
end;
$$;

create function public.reject_row_delete() returns trigger
language plpgsql
set search_path = ''
as $$
begin
  raise exception '% rows cannot be deleted (%)', tg_table_name, tg_argv[0]
    using errcode = 'restrict_violation';
end;
$$;

create function public.reject_audit_change() returns trigger
language plpgsql
set search_path = ''
as $$
begin
  raise exception 'audit_log is append-only' using errcode = 'restrict_violation';
end;
$$;

-- 3. users: a person or an agent.
create table public.users (
  id uuid primary key default gen_random_uuid(),
  kind text not null,
  -- People only. Points at the Supabase Auth account that signs them in.
  -- A real foreign key (restrict): an Auth account cannot be deleted while a
  -- board user still uses it, and a person always has exactly one account.
  auth_user_id uuid unique references auth.users (id) on delete restrict,
  display_name text not null,
  handle text not null,
  -- Agents only: free text such as 'grok' or 'claude-code'.
  agent_kind text,
  is_owner boolean not null default false,
  disabled_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint users_kind_check check (kind in ('human', 'agent')),
  constraint users_display_name_check check (char_length(display_name) between 1 and 100 and display_name ~ '[^[:space:]]'),
  constraint users_handle_format_check check (handle ~ '^[a-z0-9][a-z0-9_-]{0,30}[a-z0-9]$'),
  constraint users_handle_reserved_check check (
    handle not in (
      'product', 'developer', 'qa', 'approver', 'tech-lead', 'security',
      'system', 'owner', 'admin', 'all', 'everyone', 'here', 'me'
    )
  ),
  constraint users_handle_key unique (handle),
  -- People have an Auth account; agents never do.
  constraint users_auth_user_id_kind_check check (
    (kind = 'human' and auth_user_id is not null)
    or (kind = 'agent' and auth_user_id is null)
  ),
  -- Agents have a kind; people never do.
  constraint users_agent_kind_check check (
    (kind = 'agent' and agent_kind is not null and char_length(agent_kind) between 1 and 40 and agent_kind ~ '[^[:space:]]')
    or (kind = 'human' and agent_kind is null)
  ),
  constraint users_owner_is_human_check check (not is_owner or kind = 'human')
);
-- At most one owner.
create unique index users_single_owner_idx on public.users ((true)) where is_owner;

-- 4. projects.
create table public.projects (
  id uuid primary key default gen_random_uuid(),
  slug text not null,
  name text not null,
  description text not null default '',
  archived_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint projects_slug_key unique (slug),
  constraint projects_slug_check check (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$' and char_length(slug) <= 40),
  constraint projects_description_check check (char_length(description) <= 2000),
  constraint projects_name_check check (char_length(name) between 1 and 100 and name ~ '[^[:space:]]')
);

-- 5. project_roles. Archived, never deleted.
create table public.project_roles (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references public.projects (id) on delete restrict,
  key text not null,
  name text not null,
  kind text not null,
  position integer not null default 0,
  archived_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint project_roles_project_key_key unique (project_id, key),
  -- Target of the composite foreign key from project_member_roles.
  constraint project_roles_project_id_id_key unique (project_id, id),
  constraint project_roles_key_check check (key ~ '^[a-z0-9]+(-[a-z0-9]+)*$' and char_length(key) <= 40),
  constraint project_roles_name_check check (char_length(name) between 1 and 100 and name ~ '[^[:space:]]'),
  constraint project_roles_kind_check check (kind in ('participant', 'reviewer', 'automation')),
  constraint project_roles_position_check check (position >= 0)
);

-- 6. project_members: one row per user per project.
create table public.project_members (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references public.projects (id) on delete restrict,
  user_id uuid not null references public.users (id) on delete restrict,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint project_members_project_user_key unique (project_id, user_id),
  -- Target of the composite foreign key from project_member_roles.
  constraint project_members_project_id_id_key unique (project_id, id)
);
create index project_members_user_id_idx on public.project_members (user_id);

-- 7. project_member_roles: the roles a member holds. Both composite foreign
-- keys carry project_id, so a role from another project is refused.
create table public.project_member_roles (
  member_id uuid not null,
  role_id uuid not null,
  project_id uuid not null,
  created_at timestamptz not null default now(),
  primary key (member_id, role_id),
  constraint project_member_roles_member_fkey
    foreign key (project_id, member_id) references public.project_members (project_id, id) on delete cascade,
  constraint project_member_roles_role_fkey
    foreign key (project_id, role_id) references public.project_roles (project_id, id) on delete restrict
);
create index project_member_roles_role_idx on public.project_member_roles (project_id, role_id);

-- 8. audit_log: append-only. Written in the same transaction as each change.
create table public.audit_log (
  id uuid primary key default gen_random_uuid(),
  actor_user_id uuid not null references public.users (id) on delete restrict,
  action text not null,
  target_type text not null,
  target_id uuid,
  project_id uuid references public.projects (id) on delete restrict,
  details jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  constraint audit_log_action_check check (char_length(action) between 1 and 100 and action ~ '[^[:space:]]'),
  constraint audit_log_target_type_check check (char_length(target_type) between 1 and 100 and target_type ~ '[^[:space:]]'),
  constraint audit_log_details_check check (jsonb_typeof(details) = 'object')
);
create index audit_log_actor_user_id_idx on public.audit_log (actor_user_id, created_at desc);
create index audit_log_project_id_idx on public.audit_log (project_id, created_at desc) where project_id is not null;
create index audit_log_target_idx on public.audit_log (target_type, target_id, created_at desc);

-- 9. Triggers.
create trigger users_set_updated_at before update on public.users
  for each row execute function public.set_updated_at();
create trigger projects_set_updated_at before update on public.projects
  for each row execute function public.set_updated_at();
create trigger project_roles_set_updated_at before update on public.project_roles
  for each row execute function public.set_updated_at();
create trigger project_members_set_updated_at before update on public.project_members
  for each row execute function public.set_updated_at();

create trigger users_immutable before update on public.users
  for each row execute function public.reject_column_change('kind', 'auth_user_id');
create trigger projects_slug_immutable before update on public.projects
  for each row execute function public.reject_column_change('slug');
create trigger project_roles_key_immutable before update on public.project_roles
  for each row execute function public.reject_column_change('key', 'project_id');
create trigger project_members_immutable before update on public.project_members
  for each row execute function public.reject_column_change('project_id', 'user_id');
create trigger project_roles_no_delete before delete on public.project_roles
  for each row execute function public.reject_row_delete('archive the role instead');

create trigger audit_log_no_update before update or delete on public.audit_log
  for each row execute function public.reject_audit_change();
create trigger audit_log_no_truncate before truncate on public.audit_log
  for each statement execute function public.reject_audit_change();

-- 10. Row-level security: enabled, no policies, not forced.
alter table public.users enable row level security;
alter table public.projects enable row level security;
alter table public.project_roles enable row level security;
alter table public.project_members enable row level security;
alter table public.project_member_roles enable row level security;
alter table public.audit_log enable row level security;

-- 11. Rights: nothing for the API roles (belt and braces next to step 1).
revoke all on all tables in schema public from anon, authenticated, service_role;
revoke all on all sequences in schema public from anon, authenticated, service_role;
revoke all on all functions in schema public from public, anon, authenticated, service_role;
