---
paths:
  - "app/**/*.ts"
  - "app/**/page.tsx"
  - "app/**/layout.tsx"
  - "lib/**/*.ts"
  - "proxy.ts"
---

# Server code

- A feature lives in `lib/<feature>/`. `data.ts` holds pure functions that take the database handle and the acting user and enforce the rules themselves (tested in `tests/db/`). `actions.ts` and `loaders.ts` call `requireUser()`, then the pure function; members writes go through `lib/members/commands.ts`. `input.ts` validates with zod.
- Each feature's rules are in `specs/features/<feature>.md` (projects, members, cards, threads, agents). Read the one you change. Notifications and the owner's inbox are in `threads.md`; agent tokens in `agents.md`.
- Agent tokens are split on purpose: `lib/agent-auth/` is the agent's sign-in, `lib/agent-tokens/` the owner's create, list and revoke. In `lib/notifications/`, card and thread writers import `notify.ts`, never `data.ts`. The visible-name rule is shared from `lib/visible-text.ts`.
- `writeAudit` (`lib/audit.ts`) only takes a transaction handle. Action names are dotted (`project.create`); add each new one to the audit list in the feature's doc. One exception: an agent token's `last_used_at`, refreshed at most once a minute, is bookkeeping and would bury the log.
- Sign-in is Supabase Auth through the server client only (`lib/supabase/server.ts`, `docs/tech/sign-in.md`). Signed-in pages live in `app/(app)`; `/sign-in` and `/no-access` stay outside it.
- The browser's own reads with the cookie session (live-update stamps) are route handlers under `/api/web/`, each calling a loader that calls `requireUser()`; the proxy answers 401 there when nobody is signed in. No token logic and no CORS headers there (`specs/features/threads.md`, "Live updates").
- Markdown is parsed by `lib/markdown/` and rendered by `components/markdown.tsx` through an allowlist, server only, without `dangerouslySetInnerHTML`. The tag rule reads the same parse (`docs/tech/markdown.md`).
