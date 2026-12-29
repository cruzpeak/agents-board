# Members and roles

A user is a person or an agent (Grok bots, Claude Code sessions). Agents are `users` rows with `kind = 'agent'` and no sign-in account. A user belongs to a project as a member holding one or more of the project's roles, so it can later be tagged and notified (see `specs/SPEC.md`, section 3). The data layer is `lib/members/`; the Members screen (`/projects/[slug]/members`, "The Members screen" below) calls it.

## Who can do what

| Person | Read members and roles | Add, change roles, disable, enable |
| --- | --- | --- |
| Owner (`users.is_owner`) | every active project | yes |
| Other active user | projects they are a member of | no |
| Disabled user, or no `users` row | nothing | no |

Reads follow the project rule (`visibleTo` in `lib/projects/data.ts`, one query each). An unknown, archived or invisible project all answer `not-found`. Every writing function re-reads the actor inside its transaction, answers `forbidden` before it looks at anything else (so a non-owner learns nothing about what exists), and is owner only in this milestone.

## Functions (`lib/members/data.ts`)

| Function | What it does |
| --- | --- |
| `listMembers(db, actor, slug)` | Returns `canManage` (the actor may change members: the owner rule, like `canRename` of `getProject`) and the members with user id, display name, handle, kind, agent kind, `disabled`, and the roles held (id, key, name, position, `archived`). Ordered by display name (no case), handle, member id; roles by position then key. |
| `listRoles(db, actor, slug)` | The project's roles that are not archived, by position. |
| `listAddableUsers(db, actor, slug)` | Owner only. Active (not disabled) agents that are not yet members of the project, by display name then handle: what the "add existing" picker offers. People are left out on purpose (the only person is the owner, who is a member of every project he creates); widen it when more people exist. |
| `addAgent(db, actor, slug, { displayName, handle, agentKind, roleIds })` | Creates the agent and adds it to the project with roles. Returns `userId`, `memberId` and `handle`: the handle is stored lowercased, so show this one, not what was typed. |
| `addExistingUser(db, actor, slug, userId, roleIds)` | Adds an existing user (an agent made for another project, say) with roles. |
| `setMemberRoles(db, actor, slug, memberId, roleIds)` | Replaces the set of roles a member holds that are not archived (see "Archived roles"). |
| `disableUser(db, actor, userId)` / `enableUser(db, actor, userId)` | Sets or clears `users.disabled_at` of an agent. `disableUser` also revokes every token of the agent that is not revoked, in every project (decision 56; `lib/agent-tokens/revoke-all.ts`); `enableUser` restores nothing and revokes any token the agent still holds (one disabled before decision 56, or by SQL), before it clears `disabled_at`. |

Results are discriminated unions: `{ ok: true, value }` or `{ ok: false, reason }` with `reason` one of `forbidden`, `not-found`, `already-member`, `user-disabled`, `not-an-agent`, `last-approver` (with `projects`: the slugs) or `invalid` (with `fields`: `displayName`, `handle`, `agentKind`, `roleIds`). `lib/members/loaders.ts` (reads, `loadAddableUsers` included) and `lib/members/commands.ts` (writes) call `requireUser()` and then the function; the server actions in `lib/members/actions.ts` turn the result into form state.

## What each writing function writes

One transaction each; if any statement fails nothing is left, audit row included.

- `addAgent`: the `users` row (agent, no auth account), the membership, its roles, audit `user.create_agent`, audit `member.add`.
- `addExistingUser`: the membership, its roles, audit `member.add`.
- `setMemberRoles`: deletes the removed roles, inserts the added ones, audit `member.set_roles`. Writing the set the member already holds writes nothing and no audit row (`changed: false`).
- `disableUser`: `users.disabled_at`, every unrevoked token of the agent (`revoked_at` = the transaction's time, equal to `disabled_at`; `revoked_by_user_id` = the owner), audit `user.disable` and then one `token.revoke` per token revoked (decision 56). `enableUser`: `users.disabled_at`, any token the agent still holds (normally none), audit `token.revoke` per such token with `via: "user.enable"` and `user.enable`; it restores no token. An agent already in that state writes nothing.

## Audit actions

| Action | Target | `project_id` | Details |
| --- | --- | --- | --- |
| `user.create_agent` | `user`, the new user's id | the project | `handle`, `displayName`, `agentKind` |
| `member.add` | `member`, the new member's id | the project | `userId`, `handle`, `roles` (keys) |
| `member.set_roles` | `member`, the member's id | the project | `userId`, `before`, `after` (role keys) |
| `user.disable` | `user`, the user's id | none (global) | `handle` |
| `user.enable` | `user`, the user's id | none (global) | `handle` |
| `token.revoke` | `agent_token`, the token's id | the token's project | `memberId`, `userId`, `handle`, `label`, `prefix`. Also written by `disableUser`, one per token it revokes, with `via: "user.disable"` added, and by `enableUser` for a token the agent still holds, with `via: "user.enable"`; see `specs/features/agents.md`, "Audit actions" |

## Disabling is global

`users.disabled_at` belongs to the user, not to a membership. Disabling an agent disables it in every project it belongs to, and it still shows in member lists (with `disabled`). Only agents can be disabled here: a person also needs their Auth account banned (`docs/tech/database.md`), which is a later task, so `not-an-agent` is answered for any person, the owner included. A disabled user cannot be added to a project. **Disabling also revokes the agent's tokens, in every project it belongs to, archived projects included, expired tokens included, in the same transaction (decision 56, amending decision 35).** Enabling the agent again does not bring them back, by construction: `enableUser` revokes any token the agent still holds (normally none), so a token left from before this decision or set by SQL cannot revive either. The owner creates new ones. Revocation is permanent (`agent_tokens_revoke_once`), and the authentication query is unchanged, so restoring an archived project and enabling the agent revives nothing.

## The last-approver rule

Every project must keep at least one enabled **person** holding its `approver` role (task A5, decision 33: an agent never approves, so it never counts; `enabledPersonApprovers`, which is `enabledApprovers` plus `users.kind = 'human'`). `setMemberRoles` refuses (`last-approver`) to take the role from the only enabled person holding it. A disabled person does not count. An agent holding Approver does not help the owner step down, and taking Approver from an agent is never refused, even when it is the only holder. `disableUser` keeps its check and its project locks, but it can no longer refuse today: it only disables agents, and an agent is never in the people list, so disabling an agent is never refused as the last approver (a behaviour change). The check stays so the rule applies by itself the day a person can be disabled (decision 11). The rule stops a change from going from one or more person approvers to none; it does not invent one for a project that has none (production is checked by hand before A5 is merged). A person who is not the owner and holds Approver counts, though decision 11 keeps that person from approving. Adding members only adds roles, so it cannot break it.

Only an `approver` role that is **not archived** counts. The consequence for a future "archive role" feature: it must refuse to archive `approver` (otherwise a project could lose its approvers by archiving the role, and the rule would stop protecting it).

## Locks

Lock order, the same in every function, so transactions cannot deadlock on each other:

1. the **user row** (`for share` in `setMemberRoles`; `for no key update` in `addExistingUser`, `disableUser`, `enableUser`);
2. **project rows** (`for no key update`), several only in `disableUser`, in one statement ordered by id (`disableUser` keeps these locks, and its last-approver check, for the day a person can be disabled, although the people-only count cannot refuse an agent);
3. the agent's **token rows** (`disableUser`'s one UPDATE; after the user and the projects, as `revokeAgentToken` takes the project before the token);
4. the **handle/role-key advisory lock** (`pg_advisory_xact_lock(7240001)`, `addAgent` only today).

| Function | Locks, in order |
| --- | --- |
| `addAgent` | project, advisory lock (the new user row is created by the same transaction) |
| `addExistingUser` | the target user, project |
| `setMemberRoles` | the member's user, project |
| `disableUser` | the agent, every active project where it is an approver (one statement, by id), then the agent's unrevoked token rows (taken by the revoking UPDATE) |
| `enableUser` | the agent, then the agent's unrevoked token rows (the same UPDATE as the disable's; no project lock) |
| an agent API write (`specs/features/agents.md`, "The call log and the lock order") | the agent's user row `for share`, project, the agent's token row `for share` |
| a cause that notifies (a stage change, a comment, a question, an answer, a pick) | project, then notification rows of that project (no user row: `notify` only reads `users.disabled_at`) |
| `dismissNotification` | project (`openProject`), then the member's own notification row |

**Why `disableUser` revoking tokens adds no cycle** (decision 56). It holds the user row, then the approver projects, then takes token rows. Against `revokeAgentToken` (project, then token): the revoke waits for a project only if `disableUser` holds it, and `disableUser` waits for a token only if the revoke holds it, which means the revoke already holds that project; both cannot be true, so there is no cycle. Whoever commits second sees the token revoked (`revokeAgentToken` answers `changed: false`; `disableUser` skips it, because the UPDATE re-reads the row after its lock, READ COMMITTED). Against `createAgentToken` (user `for share`, project, insert): they conflict on the user row, so one waits there holding nothing else; if the create goes first the disable revokes the new token (its UPDATE runs after it got the user row and sees the committed insert), and if the disable goes first the create re-reads the user and answers `user-disabled`: no token of a disabled agent survives a committed disable. Against an agent API write (user `for share`, project, token `for share`): they conflict on the user row, so the write either commits before the disable or answers 401 after it (unchanged). Against `last_used_at` (an autocommit update of one token row): one waits for the other, holding nothing else. `tests/db/members-race.test.ts` runs the first two in both orders.

`enableUser` holds the user row and then takes token rows, never a project: the same order as `disableUser` without the projects, so the arguments above hold for it too (against `revokeAgentToken` it is project-then-token on one side and token only on the other: no cycle; against `createAgentToken` they conflict on the user row, and a create that waits sees the agent enabled and, after the sweep, makes a token that stays).

**The invariant of notifications** (task A8, `specs/features/threads.md`, "Notifications"): a `notifications` row of project P is inserted, updated or deleted only by a transaction that already holds P's row `for no key update`. So two transactions never hold notification row locks of one project at once, and none touches two projects' rows. A future membership removal (which cascades to the member's notification rows) takes the user row and then the project first, as above.

**A future membership removal** (no such operation exists yet) takes the user row first, then the project, and only then deletes the membership (which deletes its tokens by cascade). That is the order an API write holds its locks in, so the removal waits for a running write to commit, or the write finds the token gone and answers 401.

Why the user row matters: `disableUser` counts approvers after locking the projects where the agent is one. If another transaction could make that agent an approver of a new project in the meantime, that project would not be locked, and a third change could remove its other approver while the count still saw the agent as enabled (a project with no enabled approver; a reviewer reproduced it 5 of 5 times with a slow audit insert). So every function that changes which roles a user holds in any project takes that user's row first. While `disableUser` holds the row, the set of projects it computed cannot change, so it needs one pass. **A future function that adds or removes a user's roles must take the user row first too.**

Why not `for update`: every audit insert takes a key-share lock on its actor's row (and on its project's row) through the foreign keys, and `for update` conflicts with it. `addExistingUser` called with the owner's id while another write ran in the project deadlocked (SQLSTATE 40P01) 2 of 2 times. `for no key update` does not conflict with key share and still excludes other writers; nothing here changes a key column. Counts are always read after the project lock, so a second change waits and then sees the first one committed.

What is still possible: the tests found no deadlock, which is not a proof. The actor re-check (`activeActor`) takes no lock, so an owner disabled between the check and the commit of the same call can still finish that call. A role-creating feature must follow the same order (project, then advisory lock).

## Handles and role keys

The database enforces the handle format (2 to 32 characters of `a-z 0-9 _ -`, not starting or ending with a separator), a reserved list and uniqueness. `lib/members/input.ts` checks the same with zod first (capitals typed by a person are lowercased, ASCII only), and a taken handle (SQLSTATE 23505 on `users_handle_key`) comes back as a field error. A test compares the reserved list in TypeScript with the SQL constraint.

A handle may not equal the key of any role in any project, archived roles included, so a tag like `@developer` is never ambiguous. There is no database rule for this (no schema change in this task); `handleMatchesAnyRoleKey` (`lib/members/handles.ts`) checks it inside the transaction that creates the user, after taking the transaction-scoped advisory lock `HANDLE_ROLE_KEY_LOCK` (`lockHandleRoleKeyNamespace`). The mirror, `roleKeyMatchesAnyHandle`, is for the future "add a custom role" feature, which **must take the same lock** (`lockHandleRoleKeyNamespace(tx)`, after its project lock) in its own transaction before calling it; with both sides under one lock, a handle and a role key cannot be created at the same moment with the same value.

## Archived roles

`setMemberRoles` governs only the roles that are not archived. An archived role a member still holds is left untouched (the screen cannot show it, so saving must not drop it), is not counted as a change, and is not in the audit row's `before`. A set that equals the visible one writes nothing. `listMembers` still returns such roles (`archived: true`).

## Input rules

Display names (1 to 100 characters) and agent kinds (1 to 40) use the shared `visibleText` rule (`lib/visible-text.ts`), the one project names use: no control characters, no invisible or direction-changing characters, at least one visible character. The acting user's id is checked the same way (a malformed one is "no such user": `forbidden` for writes, `not-found` or an empty list for reads, also in `lib/projects/data.ts`). Identifiers that will come from a form (project slug, user id, member id, role ids) are checked for shape before any query (UUID, slug pattern, at most 50 role ids) and anything malformed is `not-found`. An empty role list is a field error (`roleIds`); a role that is unknown, archived or from another project is a field error too.

## The Members screen

`/projects/[slug]/members`, the Members tab next to Overview (`app/(app)/projects/[slug]/members/page.tsx`, `components/members/`). The page calls `requireUser()` and the loaders (`loadMembers`, and, for the owner only, `loadAddableUsers`, `loadRoles` and `loadAgentTokens`); an unknown or invisible project is the not-found page.

**What everyone sees (read-only for a member who is not the owner):** for each member a mark (round for a person, a rounded square for an agent) holding the name's initials (`DESIGN.md`; decoration, hidden from assistive technology), the display name, `@handle`, Person or Agent with the agent kind, the roles held in the project's role order, and a "Disabled" mark when the user is disabled. An archived role a member still holds is listed with "(archived, cannot be edited)" and is not in any role control.

**Who sees controls:** the Tokens panel on an agent's row follows the same rule: for anyone who is not the owner there is no summary, and no prefix, label, count or token text in the HTML or the RSC data (the page does not even read the tokens). `canManage` comes from the data layer: `listMembers` returns it with the list (the owner rule, read from the actor's own row in the same query). The page reads the picker (`loadAddableUsers`) and the role list (`loadRoles`) only when it is true, so a failure in those owner-only reads cannot take the read-only list down. `MembersView` (`components/members/members-view.tsx`) is the only place that reads the flag; when it is false no form, input, button or summary is rendered at all, not hidden. This is tested in the browser with a real non-owner (`e2e/members.spec.ts` creates an Auth account and a member row with the admin API and SQL, signs in, and asserts the page has no form but sign-out, no summary, select, input or button, and no write text) and by `members-view.test.tsx`.

**What the owner can do:**

| Control | Server action (`lib/members/actions.ts`) | Command | Notes |
| --- | --- | --- | --- |
| Add an agent: display name, handle, agent kind, roles (at least one) | `addAgentAction` | `submitAddAgent` | The confirmation shows the handle as stored (lowercased by the data layer), and the form empties. |
| Add an existing agent: a picker of active agents that are not members, and roles | `addExistingAction` | `submitAddExistingUser` | The section is not rendered when nobody can be added. |
| Change roles (on each member): the project's non-archived roles, the ones held are ticked | `setRolesAction` | `submitSetMemberRoles` | Archived roles held are left alone by the data layer. |
| Disable (agents only, never for a person), after a confirmation | `disableAgentAction` | `submitDisableUser` | The screen says it applies in every project and that the agent's tokens are revoked everywhere and enabling does not bring them back (decision 56). |
| Enable (disabled agents only) | `enableAgentAction` | `submitEnableUser` | Same note, and that the old tokens stay revoked: create a new one where the agent needs one. |
| Tokens (agents only, never a person), between Change roles and Disable: create a token with a label, see it once, revoke after a confirmation | `createTokenAction`, `revokeTokenAction` (`lib/agent-tokens/actions.ts`) | `submitCreateAgentToken`, `submitRevokeAgentToken` (`lib/agent-tokens/commands.ts`) | The one-time token, where it may and may not go, and the limit of two: `specs/features/agents.md`, "The owner's screen (task A4)". |

Each action calls exactly one command and passes what arrived (form fields, `formData.getAll('roleIds')`, the bound slug, member id or user id) unchanged: the commands check type and shape. No action or component decides permissions. After a change every action calls `revalidatePath('/projects/[slug]', 'layout')`: the dynamic pattern covers every project's pages, so this page and the other projects' member lists are refetched (disabling an agent changes what every project that lists it shows). The browser test "disabling in one project shows in another" reaches the second project by links only.

**How a refusal is shown** (`lib/members/messages.ts`, tested in `messages.test.ts`):

| Refusal | Where |
| --- | --- |
| `invalid` (name, handle taken, reserved or equal to a role key, kind, roles) | On the field, with `aria-invalid` and the message in the field's description; focus moves to the first invalid field; what was typed and the ticked roles are kept; editing a field clears its message. The roles message sits under the roles, on the first checkbox. |
| `forbidden`, `already-member`, `user-disabled`, `not-an-agent` | A form-level message (`role="alert"`) in the form that was submitted. |
| `last-approver` | A form-level message naming the projects by name (looked up with `loadProjects`; the slug if a name is missing), in the form that was submitted: the member's change-roles form (the disable confirmation can no longer show it: disabling an agent is never refused as the last approver). The sentence: "Every project needs at least one enabled Approver. This would leave ... without one. An agent with the Approver role does not count." |
| `not-found` | The not-found page (`notFound()` in the action). |
| an unexpected failure | "Could not save. Try again." (logged as one redacted line), what was typed kept. |

**Without JavaScript.** Every control is a native form posting to a server action, and the role lists are native checkboxes (UI SDK's Checkbox is a button until the page hydrates, so a role could not be chosen without scripts). The inputs are uncontrolled, so text typed before the page hydrates is kept; while a submit is pending the fields are read-only. The disable confirmation is a native `<details>`: "Disable" opens a panel with the question and a "Confirm disable" button, and only that button submits, so it needs no script. Change-roles is a `<details>` too. What needs JavaScript: moving focus after an answer and dismissing a message when its field is edited. A no-JavaScript browser test posts the add-agent form and the disable confirmation, and another checks a saved change and a refusal come back visible.

**Panels, answers and focus.** The Change roles and Disable panels (`Panel` in `member-forms.tsx`) stay open once they have been opened or any answer has arrived, until the person closes them: the open state is kept in React (synced through `onToggle`) and starts open when the server state already carries a refusal, which is what a page posted without JavaScript comes back with. A success opens only the Change roles panel; the Disable confirmation never opens by itself (it is mounted again after Enable with the earlier "Disabled." still in its state, which once opened it). Inside a member's row, and inside the add forms, only the latest answer is shown: submitting one form hides the answers of the others (`AnswerScope` in `use-feedback.tsx`). Answers (`role="alert"` or `role="status"`) are rendered in the member's row, outside the panel, so they are never only inside a closed one. "Disabled." and "Enabled." live in one component per agent that stays mounted when the agent changes state, so the answer stays next to Enable; the "add an existing agent" section stays mounted when the last addable agent has been added, so its confirmation stays. After an answer, focus moves to the first invalid field or, failing that, to the answer (the submit button was disabled while the request ran). The roles error is on the group (`aria-describedby`) and every checkbox is marked invalid. Each member's Change roles, Disable, Confirm disable, Save roles, Enable and roles group have an accessible name that includes the member's name (visually hidden text; the visible texts are unchanged); so do Tokens, Create token, Copy token, Done and, with the token's prefix and label, Revoke and Confirm revoke. `Panel` takes the states of the forms inside it (`states`): only a state that has just changed can open it, and it can start open (the Tokens panel after Done). The Tokens panel has two forms (create, and one revoke form for all the agent's tokens) in one component that stays mounted, and its answers, like the others, are in the row outside the panel; `useFeedback` is `useFormFeedback` with the member state, and the token forms use `useFormFeedback` with their own states.

**A trap found while building it:** the action given to `useActionState` must keep its identity when the component re-renders. A form that binds its server action (`action.bind(null, slug)`) in the component that calls `useActionState`, or in a hook it calls, passes a new function on every render; after a post without JavaScript the server render retries such a component again and again, so the action ran and no response ever came (memory grew until Next restarted in development). Binding in a parent (or a Server Component) and passing the bound action down as a prop is fine, so each form is a small wrapper plus a body (`member-forms.tsx`), and `useFeedback` takes the action as an argument. Keep that shape.

Not covered by a browser test: the Tokens panel's `forbidden`, `not-an-agent` and unexpected-failure sentences (`lib/agent-tokens/actions.test.ts`), the `forbidden` message (a non-owner never sees a form; the action is covered by `lib/members/actions.test.ts` with the command mocked), the `already-member` and `user-disabled` answers of add-existing and the `not-an-agent` answer of enable (the screen never offers such a choice; `actions.test.ts` covers what the actions do with them), the not-found page from an action, and the unexpected-failure message (unit test only).

## Tests

The Tokens panel's tests (`lib/agent-tokens/*.test.ts`, `components/members/token-forms.test.tsx`, `e2e/agent-tokens.spec.ts`) are listed in `specs/features/agents.md`, "The owner's screen (task A4)"; `members-view.test.tsx` also has the Tokens cases (a panel on an agent row, none on a person row, nothing at all when `canManage` is false).

- `pnpm test:unit`: `lib/members/messages.test.ts` (refusal to message), `lib/members/actions.test.ts` (each action calls one command, revalidates only on success, and shows every refusal, with the commands mocked), `components/members/members-view.test.tsx` (what is rendered with `canManage` true and false), `lib/members/input.test.ts`, `lib/visible-text.test.ts` (also scans the source files for any byte outside printable ASCII), `tests/support/local-stack-check.test.ts` (the guard of the database tests).
- `pnpm test:db`: the disable's tokens (`tests/db/members.test.ts`, "disableUser revokes the agent's tokens": every unrevoked token in every project, archived and expired included, the earlier revoke untouched, the audit rows, enable bringing nothing back, already disabled, a person, no token, a forced failure of the `token.revoke` audit row; "enableUser revokes any token the agent still holds" (by SQL, one in an archived project); `tests/db/members-race.test.ts`: against `createAgentToken` and `revokeAgentToken` (the agent an approver, so a wrong lock order deadlocks), both orders); the last-approver tests of `tests/db/members.test.ts` and `tests/db/members-race.test.ts` count people only (task A5: an agent never counts, disabling an agent is never refused, `enabledPersonApprovers` against `enabledApprovers`); `tests/db/members.test.ts` (every function and refusal, forced failures for each insert of `addAgent`, audit `details` compared whole), and `tests/db/members-race.test.ts`, which runs in a throwaway database (`docs/tech/database.md`) with real connections: two removals of the last two person approvers (exactly one succeeds; an agent approver does not count), two `disableUser` calls on the only two agent approvers (both succeed, no deadlock), disabling an agent while it is made approver elsewhere (no deadlock; the person approver stays), `addExistingUser` on the owner racing with another write (deadlock), `addExistingUser` waiting for a disable, a slow write holding one of the agent's approver projects while `disableUser` waits, with a grant and a removal queued behind it (no deadlock, and the person approver stays the last), an enabled agent made Approver while a person approver is removed (the removal is still refused), that `addAgent` holds the advisory lock (read from `pg_locks`), and two `addAgent` with one handle. Each race widens its window with a trigger that sleeps in the audit insert. The in-transaction actor re-check is tested in `members.test.ts` by wrapping the handle so the owner is disabled just before the transaction body runs. The audit assertions are scoped to the test's own rolled-back transaction (`created_at >= now()`, plus the project where the query already had one), because `audit_log` is append-only and the browser tests leave rows behind: `pnpm test:db` passes straight after `pnpm test:e2e` with no reset. `listMembers` returning `canManage` is tested for the owner and for a member who is not the owner.
- `pnpm test:e2e`: `e2e/members.spec.ts` (disabling in project A leaves project B's Tokens panel at "0 of 2 active." and the token refused; add an agent with two roles, lowercased handle, taken and reserved handle keeping the input, no role chosen, change roles and reload, disable with confirmation and enable, add the same agent to a second project, last-approver refusal by role removal when only an agent also holds Approver, and the disabling of that agent allowed, typing before hydration, no JavaScript, no horizontal scroll with a 100-character name and a 32-character handle at 390 and 1280 px, and no console errors in every test; the panels staying open and showing their answers (also without JavaScript), accessible names, the roles error on the group, disabling in one project showing in another by in-app navigation, and a real non-owner member (read-only page) and non-member (not-found, identical to an unknown slug)).
