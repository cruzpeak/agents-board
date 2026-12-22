# Review instructions

**Important** (blocks): wrong behaviour, a missing test, a security or personal-data issue, a screen that breaks `DESIGN.md`, a document (`specs/`, `docs/`) the change left out of date, anything under "Hard rules" in `AGENTS.md`.

**Nit** (never blocks, say "nit:"): naming, style, small refactors. At most five per review.

Say what was deliberately deferred, and where it is tracked.

## Do not report

- What CI checks: typecheck, lint, unit, database and browser tests, the pull request title
- `pnpm-lock.yaml`, `spike/`, `.agents/skills/ui-sdk/`, the Next.js block in `AGENTS.md`

## Always check

- `requireUser()` is reached before any data, also in a new loader or `/api/web/` route
- A new agent route uses `withAgent`, a write uses `writeRoute`, and neither reads a cookie
- Each change to data writes its audit row in the same transaction, and a new action name is in the feature's audit list
- A migration keeps the previous release working, turns row-level security on for a new table, and matches `lib/db/schema.ts`
- No action is bound in a component that calls `useActionState`
- The base branch is `main`, or the pull request says it is stacked
