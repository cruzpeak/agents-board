# Projects

A project is a product the board works on: a name, a slug, a description, roles, stages and members (see `specs/SPEC.md`, sections 3 and 5). This milestone covers listing, creating and renaming. Members and roles are in `specs/features/members.md`.

## Who can do what

| Person | List and open | Create | Rename |
| --- | --- | --- | --- |
| Owner (`users.is_owner`) | every project | yes | yes |
| Other active user | only projects they are a member of | no | no |
| Disabled user, or no `users` row | nothing | no | no |

Archived projects (`archived_at` set) are left out of every list and answer "not found". There is no archive action yet.

The rules are enforced in `lib/projects/data.ts`, which reads the acting user's row again (`is_owner`, `disabled_at`), so a stale user object cannot give access. Pages, server actions and loaders call `requireUser()` first and pass the user in. `app/(app)/error.tsx` (its "Try again" uses `retry`, which re-fetches; `reset` would not recover), `not-found.tsx` and the catch-all `[...rest]` page keep the shell around failures and unknown addresses (the catch-all checks sign-in first, so a signed-out visitor learns nothing). A project the person cannot see answers with the not-found page, after the sign-in check.

## Pages

- `/` redirects to `/projects`.
- `/projects`: the list, an empty state, and "New project" for the owner.
- `/projects/new`: name, slug (suggested from the name, editable before creating, never afterwards) and description.
- `/projects/[slug]`: name, slug, description, the Overview and Members tabs (`specs/features/members.md`) and, for the owner, the rename form (name and description; the slug is shown and cannot change).

Forms are native forms posting to server actions, so they submit without JavaScript. Their fields are uncontrolled, so text typed before the page hydrates is kept; the slug suggestion reads the name field's current value and stops once the person edits the slug (a slug already present counts as edited). Server errors and "Saved." disappear when the field is edited. What needs JavaScript: the slug suggestion while typing (without it, an empty slug is filled from the name on the server), the focus move to the first invalid field, and the project switcher menu in the header (without JavaScript use the "Agents Board" link or the "New project" link to reach the list).

## Rules for the input

Checked with zod on the server (`lib/projects/input.ts`), with the limits the database enforces (`lib/projects/limits.ts`): name 1 to 100 characters, not blank, no control characters; slug lowercase letters, numbers and single hyphens, at most 40; description at most 2000 characters. Lengths count characters, as Postgres does. Descriptions are stored with `\n` line breaks (`\r\n` and lone `\r` from browsers are converted before trimming and counting) and shown as typed; the list clamps them to three lines. Names and descriptions are laid out with `dir="auto"`. While a submit is in flight the fields are read-only (not disabled, so they are still submitted). Names need at least one letter, number, punctuation or symbol (emoji count); a lone variation selector or combining marks are refused. Names refuse characters that draw nothing (zero-width space, Braille blank, Hangul fillers, anything with no visible character), format characters such as the bidi overrides, and line or paragraph separators. ZWJ and ZWNJ are allowed because emoji sequences and Persian or Indic spelling need them; tag characters (subdivision flags) are refused.

The slug `new` is reserved **in the app only**: `/projects/new` is the create page, so the form refuses it. The database does not (no schema change), so a row with that slug inserted another way would exist and show in lists, but its address `/projects/new` would open the create page, not the project. Rename it or archive it by hand to fix that.

A taken slug is not checked beforehand. The insert runs and the unique constraint (`projects_slug_key`, SQLSTATE 23505) decides; the form shows "That slug is already taken" on the slug field.

## What creating a project does

One transaction (`createProject`), in this order:

1. insert the project;
2. insert the four default roles, kind `participant`: `product` Product (position 0), `developer` Developer (1), `qa` QA (2), `approver` Approver (3);
3. insert the eight default stages (`DEFAULT_STAGES` in `lib/projects/data.ts`): `backlog` Backlog (position 0), `refining` Refining (1, work-in-progress limit 3), `awaiting-approval` Awaiting approval (2), `ready` Ready (3), `in-development` In development (4), `in-review` In review (5), `qa-on-pre` QA on PRE (6), `done` Done (7); no limit except on `refining`; each stage also gets its acting role (`project_stages.acting_role_id`: Backlog and Refining Product, Awaiting approval Approver, Ready and In development Developer, QA on PRE QA, In review and Done none; `specs/features/threads.md`), in the same transaction;
4. insert the creator as a member;
5. give that member the Approver role;
6. write the `project.create` audit row.

If any step fails, nothing is left behind. An unexpected failure in the create or rename action is logged as one redacted line and the form shows "Could not save. Try again." with what was typed kept. Renaming (`renameProject`) locks the project row, updates it and writes `project.rename` in the same transaction. Saving the values it already has changes nothing and writes no audit row.

## Audit actions

| Action | Target | Details |
| --- | --- | --- |
| `project.create` | `project`, the new project's id | `slug`, `name`, `roles` (the default role keys), `stages` (the default stage keys) |
| `project.rename` | `project`, the project's id | `changes`: for each changed field (`name`, `description`), `{ from, to }` |

Both rows carry the project's id in `project_id`. Write new rows with `writeAudit` (`lib/audit.ts`) inside the transaction of the change.

Listing and opening a project each take one query (plus the sign-in lookup): the visibility rule is in the SQL (`visibleTo` in `data.ts`).

## Tests

- `pnpm test:unit`: `lib/projects/input.test.ts` (validation, slug suggestion, line breaks, invisible characters).
- `pnpm test:db`: `tests/db/projects.test.ts` (create, forced failure leaves nothing, rename, taken slug, who is refused, listing rules, archived projects). Failures are forced with a trigger created inside the test's rolled-back transaction.
- `pnpm test:e2e`: `e2e/projects.spec.ts` (including typing before hydration with the scripts delayed, long names at phone width, and an account with no access).

Projects that existed when the board migration ran got the same eight stages from the migration itself; `tests/db/stages-backfill.test.ts` checks that it and `DEFAULT_STAGES` agree. Stages are never deleted, only archived. There is no screen or function to change them yet.
