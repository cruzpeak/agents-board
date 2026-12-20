---
type: architecture
status: active
owner: tech-lead
updated: 2026-12-19
---

# Database

Supabase Postgres, reached only from the server through Drizzle over postgres.js. The browser never talks to the database.

## Access model

- Every table in `public` has row-level security enabled with no policies (not forced: the app connects as the table owner).
- `anon`, `authenticated` and `service_role` hold no rights on `public` objects. `service_role` is included because it bypasses RLS and the app never needs it for `public`; the secret key is only for the Auth admin API, which works on the `auth` schema.
- Default privileges are altered so new objects start with no rights for those roles, **but only for objects created by `postgres`**. `pg_default_acl` also holds default grants set by `supabase_admin` (to `anon`, `authenticated` and `service_role`), and `postgres` cannot change them ("permission denied to change default privileges"). The rule is therefore: **objects in `public` are always created as `postgres`, through migrations.** `tests/db/access.test.ts` fails if any table, sequence or function in `public` has another owner.
- The `execute` revoke from PUBLIC on new functions applies to functions `postgres` creates in any schema, not just `public`.
- `public` is not exposed through the Data API (`[api] schemas = ["graphql_public"]` locally; in the hosted dashboard, Project Settings, Data API, Exposed schemas).
- `audit_log` is append-only: triggers refuse UPDATE, DELETE and TRUNCATE. A table owner could still drop the triggers, so this stops mistakes, not an attacker with owner rights. `set session_replication_role = replica` also switches off these triggers and the foreign-key checks for the session, for `audit_log`, `card_stage_changes` and `card_entries` alike; the app never issues it.
- `card_stage_changes` (the history of a card's stage, `specs/features/cards.md`) is append-only in the same way: triggers refuse DELETE and TRUNCATE (`public.reject_history_change`) and every UPDATE except clearing one of its five text fields (`public.guard_card_stage_change_update`, `specs/features/threads.md`).

## People, Auth accounts and the owner

- `users.auth_user_id` is a real foreign key to `auth.users(id)` (restrict). People have one; agents never do. A trigger refuses any change to `users.kind` and `users.auth_user_id`.
- **Recovering the owner's login:** use the Auth admin API (with the secret key, from a script run by Juan). Email and password of the same Auth account can change, so the board user stays linked. The Auth account cannot be deleted while a board user points at it; the delete fails with SQLSTATE 23503.
- **Disabling a person:** set `users.disabled_at` and ban the Auth account. Never delete either.
- **Break-glass: moving a person to a different Auth account.** Only when the old account is truly lost. Run as `postgres`, in one transaction, and write the audit row yourself:

  ```sql
  begin;
  alter table public.users disable trigger users_immutable;
  update public.users set auth_user_id = '<new auth user id>' where id = '<board user id>';
  alter table public.users enable trigger users_immutable;
  insert into public.audit_log (actor_user_id, action, target_type, target_id, details)
  values ('<owner id>', 'user.relink_auth', 'user', '<board user id>', '{"reason":"..."}');
  commit;
  ```

- **First owner.** `audit_log.actor_user_id` is NOT NULL, so the first owner is its own actor. One statement does both (tested in `tests/db/rules.test.ts`):

  ```sql
  with new_owner as (
    insert into public.users (kind, auth_user_id, display_name, handle, is_owner)
    values ('human', $1, $2, $3, true)
    returning id
  )
  insert into public.audit_log (actor_user_id, action, target_type, target_id, details)
  select id, 'user.bootstrap_owner', 'user', id, '{}'::jsonb from new_owner;
  ```

## Tables of the board

The second migration (`*_board.sql`) adds `project_stages`, `cards`, `card_acceptance_criteria` and `card_stage_changes`, and the column `projects.last_card_number`. Their columns and rules are in `specs/features/cards.md`; stages are also in `specs/features/projects.md`. They follow the rules of the first migration: named constraints, composite foreign keys that carry `project_id` (a card's stage, and the card and both stages of a stage change, must belong to one project), an index for every foreign key, RLS on with no policies, no rights for the API roles. Stages and cards are never deleted (a trigger refuses it); acceptance criteria may be deleted; `card_stage_changes` is append-only.

**This migration is additive and was applied to production by hand before the code that uses it was deployed (since then the production build applies migrations, see "Production").** The app on `main` at that moment must keep working against the migrated database, so it only creates new tables, one new column with a default (`projects.last_card_number`, default 0) and one new function. Nothing is renamed, dropped or changed on existing columns. Projects made by the old code between the migration and the deploy have no stages (the migration seeded the projects that existed when it ran); the new `createProject` seeds them for new projects only. Do the same in later migrations that run ahead of their code: add, do not change.

The third migration (`*_thread_entries.sql`, `specs/features/threads.md`) adds `card_entries` and `card_entry_tags`, `project_stages.acting_role_id`, the handoff columns of `card_stage_changes` and `cards.last_entry_number`, and writes a handoff entry for every existing stage change. It is the one migration that touches data: it switches the append-only trigger of `card_stage_changes` and the `updated_at` trigger of `cards` off for one statement each and on again, inside its own transaction. The tests in `tests/db/threads-*.test.ts` cover its data steps (`threads-migration.test.ts`), every constraint by name (`threads-constraints.test.ts`), the handoff of each stage change (`threads-handoff.test.ts`) and the numbering under races (`threads-race.test.ts`).

The fourth migration (`*_decisions.sql`, `specs/features/threads.md`, "Decisions") adds `card_decision_options` and `card_entries.closed_option_id`, widens four checks of `card_entries` for the kind `decision` (dropped and added again under the same names) and adds five, and replaces the guard trigger function of `card_entries` with `closed_option_id` among the closing columns. The previous release writes none of it, so every statement of it still works (`tests/db/decisions-migration.test.ts` runs them against the migrated schema and applies the file to a database that holds a thread). Its locks: `drop constraint` and `add constraint ... check` on `card_entries` take ACCESS EXCLUSIVE and the add scans the table once; they are in one transaction with `set local lock_timeout = '5s'`, so the file gives up whole instead of queueing behind a long query (also tested). The file cannot be run twice by hand; the CLI records it. A second file, `*_decision_options_fixed.sql`, only replaces the function of the deferred trigger `card_decision_options_shape` (`create or replace`, no table locked) so that options can be added only to an open Decision written by the same transaction; the previous release never writes that table. `tests/db/decisions-migration.test.ts` applies both files and runs the previous release's writes against both.

The agent tokens migration (`*_agent_tokens.sql`, `specs/features/agents.md`) adds `agent_tokens`: one row per agent token, scoped to one membership through a composite foreign key to `project_members` that cascades (removing a membership removes its tokens). Only the SHA-256 of a token and its 12-character prefix are stored. A partial unique index on `(member_id, slot) where revoked_at is null` holds each membership to two active tokens, and the checks hold the hash, prefix, slot, label, revocation pair and expiry to their shape. Three triggers: tokens are for agents only (on insert), the identity columns never change, and a revoked token stays revoked. There is no delete trigger, because the cascade must be able to delete. These triggers (like the others in this schema) guard against mistakes in application code, not against someone who can run SQL as the app's database role, who can disable them. RLS is on with no policies and the API roles have no rights, as for every table. **It is safe for the previous release:** the file only creates the new table, its indexes, two trigger functions and their triggers, and touches no existing table, column, constraint or function; the live release never reads or writes `agent_tokens`. The foreign keys from the new table to `project_members` and `users` take a SHARE ROW EXCLUSIVE lock on those two tables for the length of the statement (the new table is empty); the file starts with `set local lock_timeout = '5s'`. `tests/db/agent-tokens-migration.test.ts` applies it to a database that holds a project, members and a card, checks no existing row changed, and runs the previous release's writes (`addAgent`, a card create) against the migrated schema.

The agent API writes migration (`*_agent_api_writes.sql`, `specs/features/agents.md`, "The call log and the lock order") adds `agent_api_writes`: one row per write call that reached the write transaction (the project, the agent, the operation, the status, the card and entry numbers) and, for 24 hours, the idempotency key with a SHA-256 of the request and the answer given. It never holds a request body, a header, a token or its hash. A partial unique index on `(member_id, idempotency_key)` holds one live use of a key per membership; another index on `(token_id, created_at)` serves the rate limit; every foreign key has an index. It has **no foreign key to `agent_tokens` or `project_members`** (`token_id` and `member_id` are plain uuids), because removing a membership deletes its tokens and must neither be blocked by the log nor lose its rows; the foreign keys to `projects` and `users` restrict deletes, which the app never does. Triggers: `agent_api_writes_immutable` (every column but the idempotency ones never changes), `agent_api_writes_expiry_only` (a stored key, hash or answer is never changed, only cleared, all three together) and `agent_api_writes_no_delete` (the call log is kept). RLS is on with no policies and the API roles have no rights. **It is safe for the previous release:** the file only creates the new table, its indexes, one trigger function and its triggers, and touches no existing table, column, constraint or function; the live release never reads or writes it. The foreign keys to `projects` and `users` take a SHARE ROW EXCLUSIVE lock on those two tables for the length of the statement (the new table is empty), and the file starts with `set local lock_timeout = '5s'`. `tests/db/agent-api-writes-migration.test.ts` applies it to a populated database, checks no existing row changed, shows it gives up whole when `projects` is held by a writer, and runs the previous release's writes against the migrated schema.

The notifications migration (`*_notifications.sql`, `specs/features/threads.md`, "Notifications") adds `notifications`: one row per member told about one entry (the project, the member, the card, the entry, the cause, the role it came through, and when and how it closed). Never the text of anything. The member is a composite foreign key to `project_members` that cascades (only a member can hold a row, and removing a membership removes its rows); the card, entry and role keys restrict, since cards, entries and roles are never deleted. Constraints: one row per member per entry (`notifications_user_entry_key`), the five causes, the three closings, `closed_at` and `closed_how` set together, a role only for a question, a handoff or a tag, and a handoff always has one. Two partial unique indexes (`notifications_open_tag_key`, `notifications_open_handoff_key`) hold at most one open tag item and one open handoff item per member per card, which is what bounds the fan-out; `notifications_user_open_idx` serves the inbox; every foreign key has an index. Triggers: `notifications_immutable` (who, what and why never change) and `notifications_close_once` (the closing is set once). No delete trigger, so the cascade can delete and a later task can prune. RLS is on with no policies and the API roles have no rights. **It is safe for the previous release:** the file only creates the new table, its indexes, one trigger function and its triggers, and touches no existing table, column, constraint, index or function; the live release never reads or writes `notifications`, and a rollback runs it against the table with its writes creating no notification (a delay, not wrong data). The four foreign keys take a SHARE ROW EXCLUSIVE lock on `project_members`, `cards`, `card_entries` and `project_roles` for the length of the statement (the new table is empty), and the file starts with `set local lock_timeout = '5s'`. There is no backfill: questions open on production when it deploys get no item. `tests/db/notifications-migration.test.ts` applies it to a populated database, checks no existing row changed, shows it gives up whole when `card_entries` is held by a writer, runs the previous release's writes (raw SQL, statement for statement) against the migrated schema, and removes a membership to show the cascade. Since the table references `cards`, `card_entries` and `project_roles`, a `truncate` of a card table must name `notifications` too to reach the append-only triggers (four existing tests do).

The owner's inbox migration (`*_notifications_user_open_recent.sql`, task A9) adds one index, `notifications_user_open_recent_idx (user_id, created_at desc, id desc) where closed_at is null`, so the newest-first page reads the owner's open rows already in order instead of sorting all of them (`specs/features/threads.md`, "The owner's inbox"). It was added after review: the first version had no index for that order. **It is safe for the previous release:** an index only; the release in production never depends on it. A plain `create index` takes a SHARE lock on `notifications` for the build (it waits for writers of notifications and blocks new ones until done; milliseconds at the pilot's size), so the file starts with `set local lock_timeout = '5s'` and gives up whole, leaving no index, after five seconds (the build then fails and the previous release keeps serving). It is transactional (no `concurrently`). `tests/db/notifications-recent-index-migration.test.ts` applies it, checks the definition, and shows it gives up whole when the table is held.

The withdrawn migration (`*_notifications_withdrawn.sql`, task A8e, decision 49) only widens `notifications_cause_check` to allow the cause `withdrawn` (drop the check, add the wider one `not valid`, validate it; the name is kept). **The lock:** `DROP CONSTRAINT` and `ADD CONSTRAINT ... CHECK` take ACCESS EXCLUSIVE on `notifications`, held until the file's transaction commits, so every statement on that table (the inbox reads, a dismiss, every write that notifies or closes an item) waits while the file waits for the lock (at most 5 seconds: it starts with `set local lock_timeout = '5s'`, and then gives up and rolls back whole, so the build fails and the previous release keeps serving) and while it holds it. The separate `not valid` and `validate` steps do not shorten that lock inside one transaction: the validation scan runs under the lock already held. The scan reads every row; at the pilot's size that is milliseconds, and the coordinator counts the production rows (`select count(*) from public.notifications`, decision 44) before the merge: over about 100,000, split it into two files (drop and add `not valid`; then validate under a weaker lock). No other table is locked. **Safe for the previous release:** the new check is the old one plus one value, so every row the live release writes still passes, and it never writes `withdrawn`; after an instant rollback `withdrawn` rows stay, and the previous release lists, counts and dismisses them like any item (no release has a `switch`, enum or parser over causes; the A8b answer then lacks `withdrawnBy`, and an agent sees a cause its docs do not list, which it can dismiss). It can be run a second time by hand (it does the same again). `tests/db/notifications-withdrawn-migration.test.ts` applies it on a throwaway database with an item of every old cause, open and closed: it gives up with `55P03` after about 5 seconds when `notifications` is held, takes ACCESS EXCLUSIVE on `notifications` and on no other table of `public`, changes no row, leaves exactly six validated causes under the same name, and accepts the previous release's writes, `withdrawn` with no role, and refuses it with a role and any other cause.

## Connection string

`POSTGRES_URL` (transaction pooler) is used by the app; `POSTGRES_URL_NON_POOLING` for migrations (the production build, `scripts/migrate-production.ts`) and for the owner script (`scripts/create-user.ts`). postgres.js sends every unknown URL query parameter to the server as a startup parameter, and the Vercel and Supabase URL ends in something like `?sslmode=require&supa=base-pooler.x`. `lib/db/connection.ts` therefore drops the whole query string and decides TLS itself: required for every remote host, off for localhost unless `sslmode` asks for it. Unit tests cover this without a database. `ssl: 'require'` in postgres.js encrypts but does not verify the server certificate. With `DB_TLS_VERIFY=1` the certificate is verified instead; see "Certificate check" below. It is off by default.

`GET /api/health` answers `{"ok":false}` with no details on failure. The server log gets one line, `health check failed: name=... code=... message=...`, with the host, user, password (also in percent-encoded form) and IP addresses removed. Secrets shorter than 4 characters are not replaced (they would garble the message), and if `POSTGRES_URL` cannot be parsed the line carries only `name` and `code`.

## Certificate check (`DB_TLS_VERIFY`)

Without the switch, every connection to a remote host is encrypted but the server's certificate is not verified (`ssl: 'require'`, and `sslmode=require` for the Supabase CLI). `DB_TLS_VERIFY` turns verification on.

- **Values.** Unset, empty or `0`: off, exactly as before. `1`: on. Anything else (`true`, `yes`, ` 1`, `01`) is an error that names the variable and never the value: the production build stops (before the preview skip, so no release carries a bad value) and at runtime `getDatabaseEnv()` throws, so `/api/health` answers 503. The parser is `parseTlsSwitch` in `lib/db/connection.ts`; `lib/env.ts` and `decideMigration` both use it.
- **What on means.** Every connection checks the certificate chain against the Supabase roots committed in `lib/db/supabase-ca.ts` (and as a file for the CLI, `lib/db/supabase-ca.crt`) and the host name against the certificate's names. A failure is a hard failure: no retry without verification, no fallback to `require`, no plain-text fallback (a server that answers "no TLS" makes postgres.js throw `SSL_NOT_SUPPORTED`). With it on, nothing can turn checking off: the URL's query string is dropped before the driver sees it, the `ssl` option given in code wins over `PGSSLMODE` and the URL (`postgres/src/index.js`), and for the CLI the build gives `sslmode=verify-full&sslrootcert=<lib/db/supabase-ca.crt>` whatever the variable said and removes `PG*`, `NODE_TLS_REJECT_UNAUTHORIZED`, `NODE_EXTRA_CA_CERTS`, `SSL_CERT_FILE`, `SSL_CERT_DIR`, `SUPABASE_CA_SKIP_VERIFY` and `SUPABASE_SSL_DEBUG` from its environment, and runs the CLI in a fresh empty working directory (the CLI is a Bun binary that reads `.env` files and `bunfig.toml` from its working directory; `--workdir` still points at the repository). While the switch is off these removals matter only when the URL says `verify-ca` or `verify-full`: the CLI then verifies against the system authorities and Bun honours `NODE_EXTRA_CA_CERTS`; with `require` they change nothing. Local hosts are verified too when it is on; the local stack and its tests never set it.
- **Where it applies.** The app pool (`lib/db/client.ts`, which `/api/health` uses), the build's own connections in `lib/db/migration-runner.ts` (server time, history, ending the CLI's sessions, the migration lock), the Supabase CLI child process, and `scripts/create-user.ts`. `tests/db/**` and `e2e/**` connect only to the local stack and are not affected. Supabase Auth over HTTPS uses the system's authorities and is not affected.
- **The build proves the runtime first.** When on, `scripts/migrate-production.ts` connects to `POSTGRES_URL` (the app's transaction pooler) with verification and runs `select 1` before taking the lock. If that fails, or `POSTGRES_URL` is missing, the build stops and the previous release keeps serving. So turning the switch on cannot take production down: the worst case is a failed build.
- **The roots.** Two certificates, both named "Supabase Root 2021 CA": the 2021 root (valid 2021-04-28 to 2031-04-26, SHA-256 `80:70:25:AD:50:D4:ED:21:9D:2C:9C:7D:29:9C:00:4F:82:4E:B0:0C:F7:F6:5A:FE:F6:07:D0:7B:72:E6:CA:FA`) and a second root with the same subject and a new key (valid 2025-09-03 to 2035-09-01, `5F:9B:77:95:1A:7A:A1:30:3F:9B:58:EE:A9:BF:A8:9E:35:8C:FD:C1:5F:97:86:FF:10:D4:93:0A:72:2C:9A:E2`). They were taken from the Supabase CLI 3.3.0 pinned in this repository, which trusts the same two. The staging root is not included. The dashboard's download (Project Settings, Database, SSL Configuration, "Download certificate") should match one of them: `openssl x509 -in prod-ca-2021.crt -noout -fingerprint -sha256`. Which root signs this project's certificates is not known to the repository; `pnpm db:tls-check` tells you. `lib/db/supabase-ca.test.ts` keeps the `.ts` constant and the `.crt` file equal, checks the fingerprints, and goes red when the newest root is within 180 days of expiry (an older root only prints a warning).
- **When the expiry test fires.** `lib/db/supabase-ca.test.ts` fails because the newest committed root expires within 180 days. Get the next root from Supabase (dashboard, Project Settings, Database, SSL Configuration, and the Supabase announcement), add it as described under Rotation, and run `pnpm db:tls-check`. If the warning for an older root appears instead, nothing is red: remove that root only after it has expired.
- **Rotation.** When Supabase announces a new root: add it to the `.crt`, the `.ts` and the fingerprint list (keep the old one), open a pull request, run `pnpm db:tls-check` against production, merge. Remove the old root only after it expires or Supabase retires it.
- **`pnpm db:tls-check`** (owner only, in your own shell; never put a production URL into an agent session). Takes no arguments. It reads `POSTGRES_URL` and `POSTGRES_URL_NON_POOLING` from the environment (`read -rs POSTGRES_URL; export POSTGRES_URL`) and, for each one that is set, reads the certificate the server presents (it sends only the SSLRequest on that socket, never a user name or password), reports which committed root the chain verifies against and whether the host name matches the certificate, then connects the way the app does and runs `select 1`. Output is `<VARIABLE>: verified` or `<VARIABLE>: NOT verified: chain=<ok|fails> hostname=<ok|mismatch> error=...`. It never prints the URL, user, password, host or port. Exit code 0 only if every variable that is set verified. It tests postgres.js; the CLI's path is covered by `tests/db/migration-tls.test.ts` and by the build itself.
- **Before merging (the real anchor of trust).** The committed roots were taken from the Supabase CLI package on npm. Download `prod-ca-2021.crt` from the dashboard (Project Settings, Database, SSL Configuration) and run `openssl x509 -in prod-ca-2021.crt -noout -fingerprint -sha256`; it must equal one of the two fingerprints above. Record the result in the pull request.
- **Rollout.** (1) Merge with the switch unset: the build log says `Database certificate check: off`. (2) Run `pnpm db:tls-check` with both production URLs; every variable must say `verified`. If the pooler says `hostname=mismatch`, stop and bring the output back (it holds no secrets): accepting chain-only checking is a separate decision. (3) In Vercel, set `DB_TLS_VERIFY` to `1` in every environment that holds the production database URLs (Production, and any other that has them). (4) Redeploy, by merging a pull request or with the dashboard's Redeploy on the latest production deployment: the dashboard's Redeploy keeps the build on `main`, so the migration step runs (seen on 2026-12-10 at `88116a2`). The log must show `Database certificate check: on` and `The app database connection (POSTGRES_URL) verified.` (5) `/api/health` answers `{"ok":true}`. `/api/health` deliberately does not report the switch.
- **Rollback.** Set `DB_TLS_VERIFY=0` and redeploy. Instant Rollback is an alternative (the old deployment should keep its build-time environment; unverified), but Vercel then stops assigning production domains to new deployments automatically until the rollback is undone. A build that failed on the check needs no rollback, only the switch back to `0`.
- **A trap that exists with the switch off.** A `POSTGRES_URL_NON_POOLING` that itself says `sslmode=verify-full` makes the CLI check against the system's authorities, which do not hold Supabase's private CA, and fail. Leave it out, or turn the switch on (which replaces the URL's mode).

## Rules for queries

- Do not pass a JavaScript `Date` inside a raw `sql` template: the driver crashes with `ERR_INVALID_ARG_TYPE`. Pass an ISO string (`${date.toISOString()}::timestamptz`) or use Drizzle operators (`eq`, `gt`, ...), which convert dates for you.
- Write the audit row in the same transaction as the change it records.

## Local stack

It uses ports 55320 to 55329 (API 55321, database 55322, Studio 55323, mail 55324), so it runs beside other stacks on 54321/54322. Needs Docker.

```
pnpm exec supabase start      # first run pulls images; applies supabase/migrations
pnpm exec supabase status     # URLs and keys
pnpm exec supabase db reset   # rebuild from the migrations
pnpm exec supabase stop
```

Realtime, Storage, Edge Runtime, Analytics and seeding are switched off in `supabase/config.toml` because nothing uses them yet. Switch them on when a task needs them.

## Tests

```
pnpm test:db
```

Runs against the local stack (default `postgresql://postgres:postgres@127.0.0.1:55322/postgres`). `TEST_DATABASE_URL` may replace it, but it must pass the same guard as the browser tests (`tests/support/local-stack-check.ts`, shared with `e2e/support/local-stack.ts`): this project's database port from `supabase/config.toml`, host `127.0.0.1` or `localhost` as postgres.js itself resolves it, and no `?`, `#`, comma or second `@` (so `?host=elsewhere` and another product's stack on 54322 are refused). `tests/db/helpers.ts` exports the single resolved URL, `TEST_DATABASE_URL`, and every test file uses it.

Almost every test works inside a transaction that is rolled back, so runs leave nothing behind. The tests that must COMMIT, because they need real concurrent connections (the races in `tests/db/members-race.test.ts`), never use the main database: `tests/db/throwaway.ts` creates `agents_board_race_<pid>_<time>` in the same Postgres, creates the minimum stubs for Supabase (an `auth.users` table; the roles exist cluster-wide), applies `supabase/migrations/*.sql`, and drops the database with `drop database ... with (force)` when the file ends. A run that is killed leaves its throwaway database (and nothing else); a later run drops it first, but only once it is more than ten minutes old (the name carries its creation time), so two runs at once leave each other's database alone. The prefix is matched literally (`_` is a wildcard in `like`; `tests/db/throwaway.test.ts` checks that look-alike names survive) and names are quoted by Postgres with `format('%I')`. The thread migration itself switches a protection trigger off for one statement and `tests/db/threads-migration.test.ts` runs those steps again, only in throwaway databases; no test does it in the main database. Still, two `pnpm test:db` at once share the main database and the one owner, so run one at a time. `pnpm test:unit` needs no database.

`tests/db/migration-runner.test.ts` runs the production build's CLI step (`lib/db/migration-runner.ts`: dry run, then `supabase db push --remote=<url> --yes`, with stdin closed) against a throwaway database that holds only the Supabase stubs, so the CLI itself applies all the migrations: it checks the history table, a second run that applies nothing, file names the CLI accepts but a 14-digit pattern would not, a CLI that exits 0 without recording a file, a failing statement, a database that is ahead, an unreachable host, a refused password, the time limit and a cancel during a running migration (the session is ended and the migration does not commit), the CLI's environment and URL, the advisory lock, and that no password reaches the output even when the CLI itself prints its arguments. The production gate (`decideMigration`) refuses a local URL by design, so it is covered by unit tests (`lib/db/production-migrate.test.ts`), and the step's wiring (skip, fail closed, lock, exit code) by `lib/db/production-step.test.ts`, which also starts the script as a process for the paths that need no database. The script with a valid production environment is not run anywhere before the first production build.

The rule tests name the exact constraint that must refuse (`tests/db/rules.test.ts`), so dropping a rule from the migration turns a test red. The backfill of default stages in the second migration is checked against `DEFAULT_STAGES` by `tests/db/stages-backfill.test.ts`: it applies only the first migration in a throwaway database (`createThrowawayDatabase` takes the list of migration files to apply), inserts projects, applies the second and compares the stages field by field. Known gaps: `users_kind_check` is redundant with two other checks that also list `human|agent`, and `audit_log_target_idx` is a query-speed index no test can see.

## Adding a migration

The Supabase CLI applies each migration file in one transaction, so a statement that fails leaves nothing of that file behind (the comment near the top of the first migration says otherwise; it is wrong, and the file is left as it is). The board migration starts with `set local lock_timeout = '5s'`, which ends with its transaction.

Migrations are plain SQL files. The Drizzle schema in `lib/db/schema.ts` is kept by hand and checked by `tests/db/schema-parity.test.ts` (tables, columns, types from `format_type`, nullability, and whether a default exists; default text is not compared because Drizzle and Postgres spell it differently).

1. `pnpm exec supabase migration new <name>`, then write the SQL. Never edit a migration that is already on `main`: write a new one.
2. Update `lib/db/schema.ts` to match.
3. `pnpm exec supabase db reset` and `pnpm test:db`.
4. Make it safe for the release that is live: add first, remove in a later release (see "Production"). The build applies it before the new code is built, and a rollback runs the old code against it.
5. For every new table: `alter table ... enable row level security;`, a primary key, an index for each foreign key, and a test for each rule. Do not grant anything to the API roles.

## Production

The production build applies the migrations. A migration reaches production only when the pull request that carries it is merged to `main`; nobody applies it by hand, and no agent ever holds the production connection string.

### How it works

`vercel.json` sets `buildCommand` to `pnpm migrate:production && pnpm build`. It is in the repository, so a change to it is reviewed like code, and Vercel documents that it overrides the Build Command in the project settings. (The alternative, a `build` script that runs the migration, was rejected: `pnpm build` must stay exactly `next build` so local builds, CI and the browser tests never touch a database.)

`scripts/migrate-production.ts` (run with Node, as `create-user` is) decides from the environment, with a pure function tested in `lib/db/production-migrate.test.ts`. It fails closed:

- `VERCEL_ENV` exactly `preview` or `development`: it prints one line saying it skipped, and the build goes on.
- `VERCEL_ENV` exactly `production`: it runs.
- Anything else, including unset, empty or `Production`: the build fails. Vercel sets `VERCEL_ENV` only when system environment variables are exposed to the project, so an unset value means the project setting is off (see the owner's checklist) and the build cannot tell what it is.
- A production build must report `main` (`VERCEL_GIT_COMMIT_REF` is `main` and `VERCEL_GIT_COMMIT_SHA` is set). This stops production builds of other branches. It does not stop a `vercel deploy --prod` from a laptop checkout that is on `main`, even with uncommitted changes: the Vercel CLI reads that Git metadata from the local checkout, so such a deploy would very likely pass this check and apply whatever migration files are on disk. The protection against that is the owner's rule below: never run `vercel deploy --prod`; production is built only by merging to `main`.
- `POSTGRES_URL_NON_POOLING` or `NEXT_PUBLIC_SUPABASE_URL` missing or empty: the build fails.
- The project is pinned in the repository: `EXPECTED_PROJECT_REF` in `lib/db/production-migrate.ts` (not a secret). `NEXT_PUBLIC_SUPABASE_URL` must be exactly `https://<ref>.supabase.co`, and `POSTGRES_URL_NON_POOLING` must have one of two shapes: the host `db.<ref>.supabase.co`, or a host under `pooler.supabase.com` with a user name whose last dot-separated label is the ref (`postgres.<ref>`). Anything else fails, as do other schemes and port 6543 (the transaction pooler). This is what stops a mis-set variable from migrating another product's database.

The CLI is not given the variable. The script builds the CLI's URL from the parts: scheme, user, password, host, port and database, plus `sslmode=require` (or `verify-ca` / `verify-full` when the variable asks for that; with `DB_TLS_VERIFY=1` always `sslmode=verify-full&sslrootcert=<absolute path of lib/db/supabase-ca.crt>`, whatever the variable asks, and `assertCliUrl` then allows `sslrootcert` only with exactly that path; `disable`, `allow` and `prefer` never reach the CLI). Every other query parameter is dropped: the pinned CLI (3.3.0, a compiled binary with its own libpq-style URL parser) obeys `host`, `hostaddr`, `port`, `dbname`, `user`, `password`, `passfile`, `service`, `servicefile`, `options` and `sslrootcert` from the query string and sends any unknown parameter (the `supa=base-pooler.x` of a Supabase URL) to the server as a startup parameter, which the server refuses. The CLI's environment has every `PG*` variable and the app's `POSTGRES_*` variables removed (it falls back to `PGSSLMODE`, `PGPASSWORD`, `PGSERVICE`), and telemetry is switched off (`SUPABASE_TELEMETRY_DISABLED=1`, `DO_NOT_TRACK=1`). `lib/db/migration-runner.ts` also refuses, before any CLI call, a URL that has a query other than `sslmode` or a remote host without `sslmode=require` or stricter; the local database tests reach the runner with their own plain URL to `127.0.0.1`, and nothing in production can: the only caller there is the script, which passes what the gate built.

Then, in production, it first checks `supabase/migrations/` and fails the build, before anything runs, on any entry that does not match the CLI's own file pattern (`^([0-9]+)_(.*)\.sql$`, case-sensitive; the name may be empty) and on two files with one version. The CLI skips such an entry without an error, so a typo (`-` instead of `_`, `.SQL`, a missing name) would otherwise deploy code without its migration; no other entry, not even a placeholder, is allowed in that folder. It then takes an advisory lock on the target database (see "Two production builds at once"), reads the history table, runs a dry run (`supabase db push --dry-run --remote=<url> --yes`) and logs the names of the migrations it lists, and then **always** runs `supabase db push --remote=<url> --yes` with the repository's `supabase/` folder (a no-op when nothing is pending). What is pending is never decided by reading the CLI's text. Afterwards it reads `supabase_migrations.schema_migrations` over its own connection and fails the build unless every file is listed with its version **and** its name (the CLI stores the digits before the first underscore as `version` and the rest up to `.sql` as `name`, which I checked against the pinned CLI), so a file renamed or reused under an already recorded version fails too. A migration the CLI silently skipped (for example `[db.migrations] enabled = false` in `supabase/config.toml`) therefore stops the build instead of deploying code against a schema that lacks it.

The CLI is started without a shell, with its input closed (no prompt can hang the build), in its own process group, with a time limit (2 minutes for the dry run, 5 for the push). The CLI's exit code and the history check decide. The CLI applies each migration file in one transaction, together with its row in the history table.

`supabase/config.toml` therefore affects production now: `[db.migrations]` and `[db.vault]` (the push also updates vault secrets from the config unless skipped) are read by the production build. Review changes to that file like a migration.

The connection string and its password are never printed: the command is not echoed, the CLI's output is captured, and the URL (as set and as built), the user-info, a user name that carries the project reference and the password (also percent-encoded) are removed from it before it is printed. The log carries only host and port.

### What the build log shows

```
Production build: applying migrations to the database at aws-0-....pooler.supabase.com:5432 (project <ref>).
Database certificate check: off (DB_TLS_VERIFY is not 1; encrypted, certificate not verified).
Taking the migration lock (waits if another production build is migrating).
Checking pending migrations on <host>:5432 (dry run, for the log only).
Pending migrations (1):
  20261201090000_something.sql
Running db push.
Applied migrations (1):
  20261201090000_something.sql
Migrations done. Continuing with the build.
```

With `DB_TLS_VERIFY=1` the second line reads `Database certificate check: on (verify-full against lib/db/supabase-ca.crt).`, followed by `The app database connection (POSTGRES_URL) verified.` With nothing to apply: `No pending migrations according to the history table and the dry run.`, `Running db push.`, `Nothing was applied. Every migration file of this commit is in the history.` In a preview build: `Migrations skipped: VERCEL_ENV is "preview", not "production". ...` Promoting or rolling back a deployment does not build again, so it runs nothing. The first production build after this change must show the first line (`Production build: applying migrations to the database at ...`), not a skip or a failure.

### Every migration must be safe for the previous release

The migration runs before the new code is built and deployed, and if the build then fails, the previous release keeps serving against the migrated database. So a migration must work with the code that is live now: **add first, remove in a later release.** New tables, new nullable or defaulted columns and new functions are fine. Renaming or dropping a column, table or function, tightening a constraint the old code can violate, or changing a column's type waits until no running release uses it: first a release that stops using it, then a migration that removes it. Rolling back (below) puts the previous release back against the newest schema, so the same rule is what makes a rollback safe.

### When the build fails

The previous release keeps serving; nothing is half-applied inside one migration file (each file is one transaction). Read the lines above the failure in the build log:

| Message | Meaning and action |
| --- | --- |
| `VERCEL_ENV is not set to "production", "preview" or "development"` | The project does not expose system environment variables. Enable them (checklist below) and redeploy. |
| `not a Git build of the main branch` | A production build of a branch or a CLI deploy. Deploy `main` from Git. |
| `Migrations cannot run: ... missing or empty` | A variable is not set for the Production environment. Set it in the Vercel project and redeploy. |
| `Migrations refused: ...` | The URL failed a check (project, shape, port 6543, scheme). Fix `POSTGRES_URL_NON_POOLING` or `NEXT_PUBLIC_SUPABASE_URL`. |
| `could not connect to the database at <host>:<port>` | A host of the form `db.<ref>.supabase.co` is IPv6 only without the IPv4 add-on, and Vercel builds are IPv4: use the session pooler address (`aws-...pooler.supabase.com`, port 5432, user `postgres.<ref>`). Otherwise check host, port, that the database is up, and that Supabase network restrictions are off for the build. |
| `did not present a certificate that verifies against the Supabase CA` | `DB_TLS_VERIFY=1` and the check failed (chain, host name, expiry, or a server that offers no TLS). Nothing was changed. Run `pnpm db:tls-check` locally to see why; to deploy without the check set `DB_TLS_VERIFY=0` in Vercel Production and redeploy. |
| `Build refused: POSTGRES_URL (the app's transaction pooler)` | `DB_TLS_VERIFY=1` and the app's own URL did not verify (or is missing). Same action as the row above. |
| `DB_TLS_VERIFY must be unset, empty, "0" or "1"` | The variable has another value. Fix it in Vercel and redeploy. |
| `refused the user name or password` | The database password changed; update the variable and redeploy. |
| `has migrations that this commit does not have` | Cause 1: an old commit is being rebuilt after newer migrations were applied: do not rebuild it, promote the previous deployment. Cause 2: a migration was applied outside the repository (the Supabase dashboard or a connector): promoting does not help; add that file to the repository, or repair the history by hand (`supabase migration repair`, with the dry run first). |
| `a migration older than the newest one already applied` | Two pull requests carried migrations and merged in the other order. Rename the later-merged file with a newer timestamp in a new pull request. |
| `a migration statement was refused` | The CLI's own error follows (scrubbed). The file left nothing behind. Fix it in a new pull request; never edit an applied file. |
| `finished without an error, but ... does not list every migration file` | The CLI did not record a file under its version and name (config, a renamed or reused version). The build stops so no code deploys against a missing migration. |
| `supabase/migrations holds an entry the CLI would ignore, or two files with one version` | A file name that does not match `<digits>_<name>.sql`, a stray file, or a duplicate version. Rename or remove it in a new pull request. Nothing ran. |
| `another session holds the migration lock` | Waited 6 minutes for the lock. Another production build is still migrating, or a session of a killed build is left; see the next section. |
| `did not finish in time` / `the build was cancelled` | The CLI was stopped. **The migration may still complete on the server**: stopping the CLI does not cancel a statement the database is running. The build then tries to end the CLI's database sessions, and logs how many it ended and which migration files the history lists afterwards. Check the history before redeploying. |
| `the Supabase CLI could not be started` | The CLI's binary package is missing in the build (a platform optional dependency of `supabase`). Check the install step, and that no `NODE_ENV=production` variable is set on Vercel (it would skip dev dependencies, and `supabase` is one). |

A pending migration that fails blocks every later production build until it is fixed. Merge a fix, or revert the pull request that carried it. If the step itself cannot work on Vercel (the CLI cannot start there, say), the recovery is a pull request that sets `buildCommand` in `vercel.json` back to `pnpm build`; the by-hand fallback below does not unblock the build.

### Two production builds at once

Vercel can run builds of one project at the same time (on-demand concurrent builds are on by default on paid plans). The script takes a session-level advisory lock (`pg_advisory_lock`) on the target database before anything else and holds it until the CLI is done, so the second build waits (up to 6 minutes, then fails with the lock message) and then finds nothing to apply. The lock is released when the connection closes, also if the build is killed. The lock's session has `application_name` `ao-migrate-lock`; if a build died and left it, end that session. Without the lock, the second CLI would block on the first one's table locks and then fail on the duplicate history row, which is safe but noisy. The lock is checked in `tests/db/migration-runner.test.ts`; two real concurrent builds have not been seen.

### Time-outs and cancelled builds

When the time limit passes, or the build gets SIGTERM or SIGINT (a cancel), the script stops the CLI's process group and then ends the CLI's database sessions. The CLI names its own sessions `@effect/sql-pg` (it replaces any `application_name` in the URL, so they cannot be tagged), so the script lists the sessions with that name, in the same database, of the same role as its own connection, opened after the run began, and ends each in its own call: one that cannot be ended is counted and does not stop the others, and the log says how many were ended and how many could not be. Ending the session makes the server roll the running transaction back. This is best effort: through Supabase's session pooler the server may see the pooler's session rather than the CLI's, and then no session is found (the log says so) and the migration may still commit. A build killed outright (SIGKILL) cannot do any of this. In every case the log ends with what the history table shows (by version and name), and the owner checks it before redeploying. The signal handling (`lib/db/cancel.ts`) is tested with a real SIGTERM against a slow migration on a throwaway database: the process exits with code 1, no CLI process is left and the migration does not commit.

### Rolling back

A deployment is rolled back by promoting the previous deployment in Vercel (Deployments, the previous production deployment, Promote to Production). No build runs, so no migration runs, and the database stays as it is, which is why every migration must be safe for the previous release. A migration is never rolled back by editing it: write a new migration that undoes it.

### By hand (fallback)

If a migration has to be applied outside a build, the owner can do it himself from a trusted machine, from a checkout of the exact `main` commit, with the same non-pooling URL, typed so that nothing lands in shell history:

```
read -rs POSTGRES_URL_NON_POOLING; export POSTGRES_URL_NON_POOLING
pnpm exec supabase db push --dry-run --remote="$POSTGRES_URL_NON_POOLING"
pnpm exec supabase db push --remote="$POSTGRES_URL_NON_POOLING"
```

Look at the dry run first. In the pinned CLI (3.3.0) `db push` has no `--db-url` flag; the direct connection string goes to `--remote=<url>`. Use the non-pooling URL, never the transaction pooler, and drop `?supa=...` from it (the CLI sends it to the server as a startup parameter and the server refuses it). Then merge, so the build finds nothing to apply. This is not for agents, and it does not unblock a build whose step cannot run (see above).

### Settings only the owner can check (Vercel project)

- Settings, Environment Variables, "Automatically expose System Environment Variables" is on (Vercel's current documentation calls the checkbox "Enable access to System Environment Variables"). Without it `VERCEL_ENV` is not set in the build, and the build fails with the message in the table above.
- `POSTGRES_URL_NON_POOLING` and `NEXT_PUBLIC_SUPABASE_URL` have the Production environment ticked (build time, not only runtime). The first points at the session pooler (`aws-...pooler.supabase.com`, port 5432, user `postgres.<ref>`) or at `db.<ref>.supabase.co` with the IPv4 add-on; both must be the production project in `EXPECTED_PROJECT_REF`.
- `DB_TLS_VERIFY` is unset, `0` or `1` (see Certificate check). Anything else fails every build.
- No `NODE_ENV` variable is set on Vercel (it would make the install skip dev dependencies, and the CLI is one).
- Supabase network restrictions (Database settings) do not block Vercel's build machines (they have no fixed addresses; keep restrictions off or allow all).
- `vercel.json` limits Git deployments to `main`. Never run `vercel deploy --prod` (or `vercel --prod`): production is built only by merging to `main`. The `main` check in the step cannot tell a laptop checkout on `main` from a Git build.
- Before the first merge, in the Supabase SQL editor of the production project, run `select version, name from supabase_migrations.schema_migrations order by version;`. Two states are acceptable. (1) Both `20261124120000` and `20261128155319` are listed: the first build applies nothing. (2) Only `20261124120000` is listed **and** there is no `public.project_stages` table: the first build applies the board migration. Any other state, in particular the board tables existing without their version in the list (or a version in the list that the repository does not have), must be repaired by hand before merging (`supabase migration repair`, dry run first), because the build would try to apply the migration again and fail, or refuse because the database is ahead.
- The Build Command override in Build and Deployment settings needs no change: `buildCommand` in `vercel.json` wins.
- The first production build after merging shows `Production build: applying migrations to the database at <host>:<port> (project <ref>).`, then `Taking the migration lock`, the dry run lines, `Running db push.`, and ends with `Migrations done. Continuing with the build.` (or `Nothing was applied.` before it, when the production history already matches the repository).

### Board migration: the stages backfill (history)

The board migration (`*_board.sql`) was applied by hand before this step existed, ahead of the code that uses it. Projects created by the old code between that migration and its deploy have no stages; the backfill below is idempotent and is run as `postgres` in the Supabase SQL editor, by the owner. It is section 10 of the migration, complete (keep it in step with that file; `tests/db/stages-backfill.test.ts` runs the migration's own copy):

```sql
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
```
