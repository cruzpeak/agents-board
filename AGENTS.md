# agents-board

A board where one person and AI agents run software delivery. It is a Next.js 16 App Router app on Vercel, using UI SDK for components. `specs/SPEC.md` is the source of truth for the design.

## Commands

- `pnpm install`
- `pnpm dev` (port 3220)
- `pnpm typecheck`, `pnpm lint`, `pnpm test:unit`, `pnpm build`
- `pnpm exec supabase start` / `stop` / `db reset`: local database on ports 55320 to 55329 (needs Docker)
- `pnpm test:db`: database tests against the local stack
- `pnpm test:e2e`: browser tests (Playwright, Chromium) against a production build and the local stack; needs `pnpm exec playwright install chromium` once. See `docs/tech/browser-tests.md`
- `pnpm create-user:local`: create the first owner on the local stack (asks on the terminal). `pnpm create-user` is the same without loading `.env.local`; see `docs/tech/sign-in.md`
- `pnpm db:tls-check`: owner only. Checks whether the production database certificates verify (`DB_TLS_VERIFY`, `docs/tech/database.md`). Reads URLs from the environment, takes no arguments; never run it with a production URL in an agent session
- Details in `docs/tech/database.md`

Run typecheck, lint, test:unit and build before opening a pull request.

## Workflow

- Create a branch before the first edit. Never commit on `main`.
- One task per branch. Open a draft pull request into `main`.
- Agents never merge.
- A merge to `main` counts as deployed only when a fact that only a deployment changes says so: the Vercel status on the merge commit, and for a migration its row in `supabase_migrations.schema_migrations`; `/api/health` and CI on `main` do not show which release is live. The coordinator checks both after every merge (the migration row through the Supabase connector, decision 44) and tells the owner if either is missing (`specs/SPEC.md`, section 12, "Deploying").
- PR titles follow Conventional Commits with a lowercase subject: `feat: ...`, `fix: ...`, `chore: ...`, `docs: ...`.
- A pull request stacked on another one targets that branch and stays a draft. A stacked pull request merged as it is lands in its parent branch, not in `main`, and branch protection is off, so nothing else stops it: the coordinator retargets it with `gh pr edit <n> --base main` as soon as the pull request below it is merged, and tells the owner not to merge a pull request whose base is not `main`.
- A task built on a branch that is still under review takes that branch's later fixes by a merge commit (no rebase, no force push) before it is called ready, and is tested again.

## Rules

- Local dev runs on port 3220. Ports 3000 to 3005 are used by other agents on this machine. Open it at `http://localhost:3220` or `http://127.0.0.1:3220`; `allowedDevOrigins` in `next.config.ts` lets Next 16 hydrate the second one (it only applies in development).
- Secrets live only in env files that are never committed and never printed. `.env.example` lists variable names only.
- All data access happens on the server. No database access from the browser.
- Migrations are plain SQL files in `supabase/migrations`. The Drizzle schema (`lib/db/schema.ts`) is kept by hand and checked by a test. Change both together.
- Every table in `public` has row-level security enabled with no policies, and no rights for the API roles. Agents never run `supabase link`, `login` or `db push`, and never hold the production connection string: the Vercel production build applies pending migrations (`scripts/migrate-production.ts`, `docs/tech/database.md`), so a migration reaches production when its pull request is merged. Write every migration so the previous release still works against it (add first, remove later).
- The one exception (`docs/product/decisions.md`, decision 44): the coordinator, the main session and never an executor, supervisor or planner, may read production through the Supabase and Vercel connectors, structure and counts only: on Supabase `list_tables`, `list_migrations` and `execute_sql` with a single read-only `select` on `information_schema`, `pg_catalog`, `supabase_migrations.schema_migrations` or a `count(*)` (grouped only by a column that is not text), never a column value from `public` or `auth`, the connector's logs or a tool that writes; on Vercel the deployment list, a deployment's status and build logs, never runtime logs or environment variables. The connectors enforce none of this, so it is a rule the coordinator follows.
- Environment variables are read only in `lib/env.ts`. The one exception is test tooling under `e2e/` and `playwright.config.ts` (see `docs/tech/browser-tests.md`); lint stops app code from importing it.
- Sign-in is Supabase Auth through a server client only (`lib/supabase/server.ts`); the Supabase client is for Auth, never `.from()`. **Every server action, page loader and data entry point checks the signed-in user itself: it calls `requireUser()` (`lib/auth/dal.ts`) directly, or goes through a command or loader that does (the member actions call a command in `lib/members/commands.ts`).** The route guard in `proxy.ts` is a convenience, not the control. Only `signIn` and `signOut` skip it. Details in `docs/tech/sign-in.md`.
- From task A3: every method handler of every API and MCP route (`/api/v1/`, `/api/mcp`) is written as `export const GET = withAgent(...)` (`lib/agent-auth/with-agent.ts`), which calls `authenticateAgent` before the handler runs, and the route never reads a cookie (`specs/SPEC.md`, section 11); `lib/agent-api/frame.ts` wraps `withAgent` for REST (`agentRoute`), and the API's shared frame, commands and error table are in `lib/agent-api/` (`specs/features/agents.md`). `tests/agent-routes.test.ts` fails for a handler that is not wrapped, wherever under `app/` (a route group, a wildcard folder) it serves one of those addresses, and for any page there. The project uses the App Router in `app/` only; a test fails if a `pages/`, `src/pages` or `src/app` directory appears, because the check would not read it. The proxy does not run for those paths, so that call is the only check. Lint keeps the two sign-ins apart: API code (`app/api/v1`, `app/api/mcp`, `lib/agent-auth`) cannot import the cookie session in any spelling (alias, relative, dynamic) or read cookies, and the browser's code cannot import `lib/agent-auth` (`specs/features/agents.md`). Writes go through the write frame (`lib/agent-api/write-frame.ts`): one transaction that re-checks the token and logs the call in `agent_api_writes` (`specs/features/agents.md`, "Writes"). Every write route method is a `writeRoute` (a test enforces it).
- The browser's own reads with the cookie session (the card page's live-update stamp) are route handlers under `/api/web/`, each calling a loader that calls `requireUser()`; the proxy answers 401 there when nobody is signed in. No token logic and no CORS headers there: milestone 4's token API gets its own paths (`specs/features/threads.md`, "Live updates").
- Every change to the data writes its audit row in the same transaction as the change, through `writeAudit` (`lib/audit.ts`), which only accepts a transaction handle. Action names are dotted (`project.create`); add each new one to the audit list in the feature's doc (`specs/features/projects.md` for projects). The one exception is an agent token's `last_used_at`, which authentication refreshes at most once a minute: it is bookkeeping, not a change made by a person, and auditing it would bury the log (`specs/features/agents.md`).
- Feature code lives in `lib/<feature>/`: `data.ts` has pure functions that take the database handle and the acting user and enforce the rules themselves (tested in `tests/db/`); `actions.ts` (server actions) and `loaders.ts` (page loaders) call `requireUser()` and then the pure function; `input.ts` validates with zod. Projects are in `lib/projects/` (`specs/features/projects.md`); members, agents and roles in `lib/members/` (`specs/features/members.md`), whose writing wrappers are in `commands.ts`; cards in `lib/cards/` (`specs/features/cards.md`; their thread, with its entry numbering and the handoff written for every stage change, in `specs/features/threads.md`), agent tokens in two folders, the agent's sign-in in `lib/agent-auth/` and the owner's create, list and revoke in `lib/agent-tokens/` (`specs/features/agents.md`), whose server actions are `lib/agent-tokens/actions.ts` and whose screen is the Members page; the thread's messages, Decisions, tags, removal and reading in `lib/threads/` (`specs/features/threads.md`; the Decisions page is `app/(app)/decisions`); notifications in `lib/notifications/` (`specs/features/threads.md`, "Notifications"; `notify.ts` is imported by the card and thread writers, `data.ts` by nothing in them); the owner's inbox page is `app/(app)/inbox` with its loaders, command and action in `lib/notifications/` (`specs/features/threads.md`, "The owner's inbox"); the visible-name rule shared by both is `lib/visible-text.ts`. Markdown (card texts, criteria, handoff fields and the thread's messages) is parsed by `lib/markdown/` and rendered by `components/markdown.tsx` through an allowlist, server only, with no `dangerouslySetInnerHTML`; the tag rule reads the same parse (`docs/tech/markdown.md`). Signed-in pages live in the `app/(app)` route group, whose layout is the app shell; `/sign-in` and `/no-access` stay outside it.
- UI SDK is a pinned beta (`@ui-sdk/react` and `@ui-sdk/core`, same exact version, no caret). Before using a component, read `node_modules/@ui-sdk/react/docs/llms.txt` and the component page, and the `ui-sdk` skill in `.agents/skills/ui-sdk`. Import per component (`@ui-sdk/react/button`); there is no root import.
- The look follows `DESIGN.md`. Colours, spacing and radii are tokens in `app/globals.css`, used through Tailwind utilities (`bg-surface`, `text-ink-muted`) or our own classes, which are prefixed `ao-`; never write a raw colour in a component. A person is a round glyph, an agent a rounded square. `tests/contrast.test.ts` and `e2e/design.spec.ts` guard the palette, the cascade order and forced colours; extend them when you add a token or a control state.
- The action given to `useActionState` must keep its identity when the component re-renders. After a post without JavaScript the server render retries a component whose bound action is a new function on every render, forever (the request never finishes). So never bind (`action.bind(null, slug)`) in the component that calls `useActionState` or in a hook it calls; bind in a parent component or a Server Component and pass the bound action down as a prop (`specs/features/members.md`). Role lists in forms are native checkboxes, so forms work without scripts.
- `spike/` is throwaway. Do not change it or import from it.
- Always use pnpm, never npm or yarn, even where the ui-sdk skill's text says `npm i`.
- The ui-sdk skill asks for an agent-bridge test for every interface. This project does not want that in version 1 (the spec says the agent bridge is not used).
- Update the skill files only together with a UI SDK version bump, after comparing them with `node_modules/@ui-sdk/core/skills/ui-sdk`.

<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->
