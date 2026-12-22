# agents-board

A board where one person and AI agents run software delivery. Design: [`specs/SPEC.md`](specs/SPEC.md) is the source of truth. Documents: [`docs/INDEX.md`](docs/INDEX.md).

## Commands

- `pnpm install` (pnpm only, even where the ui-sdk skill says npm), `pnpm dev` on port 3220. Ports 3000 to 3005 belong to other agents on this machine. Open `http://localhost:3220` or `http://127.0.0.1:3220`; `allowedDevOrigins` in `next.config.ts` makes the second one hydrate.
- Before a pull request: `pnpm typecheck`, `pnpm lint`, `pnpm test:unit`, `pnpm build`
- `pnpm exec supabase start` / `stop` / `db reset`: local database, ports 55320 to 55329, needs Docker. `pnpm test:db` runs against it (`docs/tech/database.md`)
- `pnpm test:e2e`: Playwright against a production build and the local stack; once, `pnpm exec playwright install chromium` (`docs/tech/browser-tests.md`)
- `pnpm create-user:local`: first owner on the local stack, asks on the terminal. `pnpm create-user` is the same without `.env.local` (`docs/tech/sign-in.md`)
- `pnpm db:tls-check`: owner only. It reads production URLs from the environment, so never run it in an agent session

## Workflow

- Branch before the first edit, one task per branch, draft pull request into `main`, Conventional Commits title with a lowercase subject. Agents never merge.
- A stacked pull request targets the branch below it and stays a draft. Merged as it is, it lands in that branch and not in `main`, and nothing on GitHub stops that. So the coordinator runs `gh pr edit <n> --base main` as soon as the one below is merged, and tells the owner not to merge a pull request whose base is not `main`.
- A task on a branch still under review takes that branch's fixes by merge commit, no rebase and no force push, and is tested again before it is called ready.
- After every merge the coordinator checks that it is live, and tells the owner if either fact is missing: the Vercel status on the merge commit and, for a migration, its row in `supabase_migrations.schema_migrations`. `/api/health` and CI on `main` do not show which release is live.

## Hard rules

- Secrets live only in env files, never committed or printed. `.env.example` lists names only. Env is read only in `lib/env.ts` (exception: `e2e/` and `playwright.config.ts`).
- Data access is server only. Every server action, page loader and data entry point calls `requireUser()` (`lib/auth/dal.ts`) itself or goes through a command or loader that does. `proxy.ts` is a convenience, not the control. Only `signIn` and `signOut` skip it.
- Every `/api/v1/` and `/api/mcp` handler is `export const GET = withAgent(...)`, and every write method is a `writeRoute`. The proxy does not run there, so that call is the only check.
- Every data change writes its audit row through `writeAudit` in the same transaction.
- Every table in `public` has row-level security on, no policies and no rights for the API roles.
- A merged migration reaches production by itself: the Vercel production build applies it. Agents never run `supabase link`, `login` or `db push`, never deploy with the Vercel CLI, and never hold the production connection string.
- Reading production is for the coordinator only (the main session, never an executor, supervisor or planner), through the connectors, structure and counts only (decision 44). The connectors enforce none of this.
  - Supabase: `list_tables`, `list_migrations`, and `execute_sql` with a single read-only `select` on `information_schema`, `pg_catalog`, `supabase_migrations.schema_migrations`, or a `count(*)` grouped only by a column that is not text. Never a column value from `public` or `auth`, the connector's logs, or a tool that writes.
  - Vercel: the deployment list, a deployment's status and its build logs. Never runtime logs or environment variables.
- `spike/` is throwaway: do not change it or import from it.

## Before you change an area

Read its rule file (Claude Code loads it by path): database and migrations `.claude/rules/database.md`; server code, sign-in and feature folders `.claude/rules/server.md`; agent API and MCP `.claude/rules/agent-api.md`; screens and styles `.claude/rules/ui.md`. Reviewing: [`REVIEW.md`](REVIEW.md).

<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->
