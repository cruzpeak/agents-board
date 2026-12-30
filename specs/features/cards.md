# Cards

A card is one small, shippable task on a project's board (`specs/SPEC.md`, sections 3 and 4). This page has the data model first, then the data functions in `lib/cards/` (what each does, who may call it, the order of checks and the audit actions). The board screen, its routes and its server actions are in "The board screen" below; the card page and editing it (content and acceptance criteria) are in "The card page" after it. The actions on the card page (move, send for approval, approve, send back, block, archive, restore), its links and its stage history are in "The card actions and the history", last.

The SQL is in `supabase/migrations/*_board.sql`; the Drizzle mirror is in `lib/db/schema.ts`. Rules are named constraints and triggers, tested in `tests/db/board.test.ts`. General database rules are in `docs/tech/database.md`.

## Tables

### `project_stages`

The columns of a project's board. Seeded with eight defaults (`DEFAULT_STAGES`, `specs/features/projects.md`).

| Column | Notes |
| --- | --- |
| `id`, `project_id` | `project_id` never changes |
| `key` | lowercase letters, numbers and single hyphens, at most 40; unique per project; never changes |
| `name` | 1 to 100 characters, not blank |
| `position` | 0 or more |
| `wip_limit` | null (no limit) or more than 0 |
| `acting_role_id` | null, or the role of the same project that acts in this stage (composite foreign key `project_stages_acting_role_fkey`). Set from `DEFAULT_STAGES` for new projects and by the thread migration for existing ones; In review and Done have none. A stage change copies it into the handoff's "from" and "to" role (`specs/features/threads.md`) |
| `archived_at`, `created_at`, `updated_at` | |

Never deleted (a trigger refuses it); archive instead. `unique (project_id, id)` lets other tables point at a stage together with its project.

### `cards`

| Column | Notes |
| --- | --- |
| `id`, `project_id`, `number` | `number` is more than 0 and unique per project; `project_id`, `number` and `created_by_user_id` never change |
| `title` | 1 to 200 characters, not blank |
| `type` | `feature`, `bug`, `chore` or `content` |
| `priority` | null, `high`, `medium` or `low` |
| `problem`, `technical_approach`, `test_plan`, `qa_plan`, `release_notes`, `design_notes` | text, default empty, at most 10000 characters each |
| `touches_ui`, `security_relevant` | booleans, default false |
| `stage_id` | with `project_id`, a composite foreign key to `project_stages`: a stage of another project is refused |
| `position` | order inside the stage, 0 or more |
| `blocked_reason`, `blocked_at` | both null or both set; the reason is 1 to 2000 characters, not blank. Blocked is a flag, not a stage |
| `branch`, `pr_url`, `staging_url`, `commit_sha` | all optional. `branch` 1 to 255 characters; the URLs start with `http://` or `https://`, have no spaces, at most 2000 characters; `commit_sha` is 7 to 40 lowercase hexadecimal characters |
| `version` | 1 or more, default 1. Counts every change to the card: any column, its acceptance criteria, a stage move, block or unblock, archive. Edits and approvals carry the version they were based on and are refused when it differs (the application does this; the database does not). It never goes down (trigger `cards_version_no_decrease`). `card_stage_changes.card_version` is the card's version after the change the record describes. A card moved with "Move to" goes to the end of its new stage, so no other card's row changes. A change of `position` alone (a reorder inside a stage, when that exists) does not bump the version, because it is board layout and not card content; everything else does |
| `approved_by_user_id`, `approved_at`, `approved_version` | all null or all set. `approved_version` is the version the approver saw and approved (`approveCard` sets it to the base version it was given; the approval's own move makes the card's `version` one higher), between 1 and `version`; it is a record. Whether an approval still holds is decided by the stage, not by comparing versions |
| `last_criterion_number` | 0 or more, default 0 |
| `archived_at`, `created_by_user_id`, `created_at`, `updated_at` | |

Never deleted; archive instead. `projects.last_card_number` (default 0, not negative) is the counter `createCard` uses to give a card its number inside the creating transaction. The database does not tie `number` to that counter. `unique (project_id, id)` lets the stage history point at a card together with its project. The index `cards_stage_position_idx (project_id, stage_id, position)` serves "cards of a project by stage and position".

### `card_acceptance_criteria`

Shown as AC1, AC2. `number` is more than 0 and unique per card; a number is never reused after a criterion is deleted, which is what `cards.last_criterion_number` is for (`addCriterion` bumps it in the same transaction). `text` is 1 to 2000 characters, not blank; `position` is 0 or more. `card_id` and `number` never change. Rows may be deleted.

### `card_stage_changes`

The history of a card's stage. Append-only: triggers refuse UPDATE, DELETE and TRUNCATE.

| Column | Notes |
| --- | --- |
| `card_id`, `project_id` | composite foreign key to `cards (project_id, id)` |
| `from_stage_id`, `to_stage_id` | composite foreign keys to `project_stages` with the same `project_id`, so card and stages are in one project. `from_stage_id` is null exactly when `kind` is `create` |
| `actor_user_id` | the user who did it |
| `kind` | `create`, `move`, `approve`, `send_back` or `edit_return` |
| `note` | null or at most 2000 characters. The handoff's summary |
| `verified`, `not_verified`, `changes_made`, `next_step` | null or at most 5,000 characters each: the other fields of the handoff. Nothing writes them yet |
| `from_role_id`, `to_role_id` | null, or a role of the same project (composite foreign keys): the acting role of the stage the card left and of the one it entered, copied when the change is written. Null where a stage has no acting role, and `from_role_id` is null for `create` |
| `card_version` | the card's version after the change this record describes, 1 or more |
| `created_at` | |

## Stages may be missing

A project created by the old code between the migration and the deploy has no stages (`docs/tech/database.md`, Production). Code must never assume a project has a `backlog` stage, or any other: a missing stage is a clean refusal, not a crash.

## Names of the rules

Tables use the first migration's naming: `<table>_<column>_check`, `<table>_<columns>_key`, `<table>_<column>_fkey`.

- `project_stages`: `_project_key_key`, `_project_id_id_key`, `_key_check`, `_name_check`, `_position_check`, `_wip_limit_check`; triggers `project_stages_key_immutable`, `project_stages_no_delete`, `project_stages_set_updated_at`.
- `cards`: `_project_number_key`, `_project_id_id_key`, `_stage_fkey`, `_number_check`, `_title_check`, `_type_check`, `_priority_check`, `_problem_check`, `_technical_approach_check`, `_test_plan_check`, `_qa_plan_check`, `_release_notes_check`, `_design_notes_check`, `_position_check`, `_blocked_reason_check`, `_blocked_check`, `_branch_check`, `_pr_url_check`, `_staging_url_check`, `_commit_sha_check`, `_version_check`, `_approval_check`, `_approved_version_check`, `_last_criterion_number_check`; triggers `cards_immutable`, `cards_no_delete`, `cards_set_updated_at`, `cards_version_no_decrease`.
- `card_acceptance_criteria`: `_card_number_key`, `_number_check`, `_text_check`, `_position_check`; triggers `card_acceptance_criteria_immutable`, `card_acceptance_criteria_set_updated_at`.
- `card_stage_changes`: `_card_fkey`, `_from_role_fkey`, `_to_role_fkey`, `_verified_check`, `_not_verified_check`, `_changes_made_check`, `_next_step_check`, `_card_id_id_key`, `_from_stage_fkey`, `_to_stage_fkey`, `_kind_check`, `_from_stage_check`, `_note_check`, `_card_version_check`; triggers `card_stage_changes_guard_update` (only the five texts may become null, `specs/features/threads.md`), `card_stage_changes_no_delete` and `card_stage_changes_no_truncate`.
- `projects`: `projects_last_card_number_check`.

## The data functions (`lib/cards/`)

Pure functions in `data.ts`, the same conventions as projects and members: they take the database handle and the acting user, enforce the rules themselves, and are tested in `tests/db/cards.test.ts` and `tests/db/cards-race.test.ts`. Input rules are in `input.ts` (zod), the limits in `limits.ts`, the form-level sentence for each refusal in `messages.ts`. The server actions, loaders and the screen are described in "The board screen". The pure parts, with no database, are `checklist.ts` (the Definition of Ready), `workflow.ts` (the move table, the helper for screens, the agent's handoff rule, `isForward` and `waitingOn`), `rights.ts` (`canWriteCards`, `canApproveCards`) and `messages.ts`; they are safe to import in the browser.

| Function | What it does | Version |
| --- | --- | --- |
| `listBoard(db, actor, slug)` | Non-archived stages by position, each with its non-archived cards by `position, number`: number, title, type, priority, blocked and reason, the two flags, version, count of criteria, and `readyDone` and `readyTotal` (Definition of Ready items done, and how many there are). Each card also has `waitingOn`, `openQuestions`, `openDecisions` and `blockingOpen` ("Waiting on, open questions" below). Four queries for someone who cannot write, five for the owner (the approver look for `canApprove`), whatever the number of cards, entries and questions | read |
| `listCards(db, actor, slug, { stage?, waitingOnMe?, afterNumber?, limit })` | **One page** of the non-archived cards **by card number** after `afterNumber`, at most `limit`, each with its stage (`{ key, name }`) and `updatedAt`, plus every non-archived stage as `stages` in board order and `nextAfter` (the number to ask the next page after, or null); for the REST API (`GET /api/v1/cards`, task A6, paged in task A8d). A number is unique in the project and never changes, so a page after number N lists each card once even while cards move between stages (board order could not be paged). `stage` keeps one stage (a key that is not a non-archived stage of the project is `invalid` on `stage`); `waitingOnMe` keeps the cards whose `waitingOn` names the actor, by `waitsOnMe` (`workflow.ts`, pure, the one rule: it is not copied into SQL): the user itself, or a role the actor holds in this project that is not archived, never an inactive target and never a Decision (an agent never picks an option). The roles are matched by role id and never by key. At most seven statements however many cards there are: access, the stages, (the held roles,) the **candidates** (cards after the cursor by an index range of `cards_project_number_key`, `limit + 1` of them, or with `waitingOnMe` at most `CARDS_SCAN_MAX` (500): so such a page can hold fewer than `limit` cards, even none, while `nextAfter` is set), `openSummaries` for the candidates only (`{ cardIds }`), and the full rows (with the six long texts the checklist needs) of the cards of the page only. The card is built by the same function as the board's (`boardCardOf`). Read with the viewer's access like `listBoard` | read |
| `listCriteria(db, actor, slug, number, { after?, limit })` | One page of a card's criteria by `(position, number)` after `after`, at most `limit`, with the card's total and `hasMore` (the REST API's `GET /api/v1/cards/{n}/criteria`, task A8d). Archived cards are returned. Four statements; no lock. A criterion's position and number never change today (`criterionEnd` puts a new one last and nothing reorders), so a walk lists each criterion once and one added meanwhile comes last: **a task that adds reordering must revisit this keyset** | read |
| `getCard(db, actor, slug, number, { criteriaLimit? })` | Every field, the stage, criteria by `position, number`, the checklist items, approval columns, creator, stage history oldest first, `waitingOn` and `openBlocking`. Archived cards are returned. Six queries, seven for the owner (the approver look). With `criteriaLimit` (the REST API's card read) at most that many criteria are read, the first ones, and `criteriaCount` is the total (one more statement, `count(*)`; the checklist reads the count); without it `criteriaCount` is the length of `criteria` | read |
| `createCard(db, actor, slug, raw)` | Title and type required; the other fields optional with the editing rules. Goes to the end of the project's non-archived `backlog` stage, starts at version 1, writes its `create` history row | new |
| `editCard(db, actor, slug, number, baseVersion, raw)` | Replaces the content fields as a set (title, type, priority, the six texts, the two flags). `raw` may carry `confirmReturn` (the freeze rule below). Does not change the stage, except by the freeze rule | carries `baseVersion` |
| `patchCard(db, actor, slug, number, baseVersion, raw)` | Changes only the content fields present in `raw` (`parseCardPatch`, the same rule per field as `parseCardInput`), merged over the card as it is under the project lock, **after** `baseVersion` is compared there (a different version is `stale`). From there it is `editCard`'s path (`applyContent`: the changed-field compare, the freeze rule, the entry and the `card.edit` audit row). For the REST API's `PATCH` (task A7b1); the browser still replaces the whole set with `editCard`. Sending no content field, or what is stored, is `changed: false` | carries `baseVersion` |
| `setCardLinks(...)` | Branch, pull request, staging URL, commit. Empty is null | carries `baseVersion` |
| `addCriterion`, `editCriterion`, `removeCriterion` | Addressed by criterion number. A number is `last_criterion_number + 1` and never reused. No reordering yet. Their input may carry `confirmReturn` (for `removeCriterion` it is a last argument, `raw`) | carry `baseVersion` |
| `blockCard(db, actor, slug, number, raw)`, `unblockCard` | Blocking a blocked card replaces the reason and keeps `blocked_at` | no `baseVersion` |
| `archiveCard(db, actor, slug, number)` | Leaves the board, can still be read | no `baseVersion` |
| `unarchiveCard(db, actor, slug, number)` | Clears `archived_at` and puts the card at the end of the stage it was in. That stage archived: `no-stage`. Not archived: `changed: false`. Not subject to the Refining limit. The one write besides `archiveCard` that gets past `archived`. No history row (the stage did not change) | no `baseVersion` |
| `moveCard(db, actor, slug, number, raw)` | A move by hand: `raw` is `{ from, to, note?, verified?, notVerified?, changesMade?, nextStep? }`: the key of the stage the caller saw the card in, the key of the target stage and the handoff texts (see "Moving a card"). If the card is no longer in `from` the answer is `stage-changed`. The rules are in "Moving a card" | no `baseVersion` |
| `approveCard(db, actor, slug, number, baseVersion)` | Approves a card waiting in `awaiting-approval`; see "Approval" | carries `baseVersion` |
| `sendBackCard(db, actor, slug, number, baseVersion, raw)` | Sends a card waiting in `awaiting-approval` back to Refining; `raw` is `{ reason }` | carries `baseVersion` |

Every real change sets `version = version + 1`. A successful write returns `{ number, version, changed, entry? }`: **`entry` is the number of the entry the write made and is set exactly when `changed` is true** (`create`, the content writes' `card_changed` event or `edit_return` handoff, links, block, unblock, move's handoff, archive, restore, approve and send back; the browser ignores it, the REST API answers it, task A7b1) (criteria add `criterionNumber`; the four content writes add `returned`, true when the freeze rule sent the card back to Refining). `changed: false` means nothing was written: no version bump and no audit row. Blocking, unblocking and archiving are flags on the card, so they do not take a base version; they still bump it.

### Who may do what

- Reading (`listBoard`, `getCard`): anyone who can see the project (`visibleTo`: an active owner or member of a project that is not archived). An unknown, archived or invisible project, a disabled user, and an unknown card all answer `not-found`.
- Writing: the active owner, or an agent that can see the project (decision 33), decided in ONE function, `canWriteCards` (`rights.ts`, re-exported by `data.ts`), which `openProject` calls for every write. "An agent that can see the project" is an enabled agent (`users.disabled_at is null`) that is a member of a project that is not archived: `visibleTo` decides that in the same statement, and `canWriteCards` only adds `kind = 'agent'` to it (its precondition: never call it on a row that did not come through `visibleTo`). No role is needed. A person who is not the owner is read-only (decision 11) and gets `forbidden`; someone who cannot see the project (an agent of another project, a disabled agent, a removed membership, an archived project) gets `not-found`. Reads return the same rule as `canManage`. The data functions read only `actor.id`; every right is read again from the database in the transaction.
- Archiving and restoring a card (`archiveCard`, `unarchiveCard`) also need the owner (`canArchiveCards`, checked in `withCard` with `ownerOnly: true` after the access looks and before the card is looked up): an agent gets `forbidden`.
- The agent rule (decision 17): when the actor is an agent (`users.kind = 'agent'`, carried from the access look as `Access.kind` and `Ctx.actorKind`), a move by hand is refused `handoff-incomplete` unless it has a summary (`note`), `verified`, `notVerified` and `nextStep`, each non-empty (`missingHandoffFields` in `workflow.ts`; `changesMade` stays optional). A person's move needs none. It applies to every hand move, forward or back; it does not apply to the return by an edit, approve, send back or create, which ask nobody for fields.
- Approving and sending back: `canApproveCards`, right next to `canWriteCards`: the actor may write cards AND is an enabled Approver of the project. "Enabled Approver" is the members code's own definition, `enabledApprovers` in `lib/members/data.ts` (holds the approver role, the role is not archived, the user is not disabled); it is shared, not copied, and `tests/db/workflow.test.ts` checks that the two agree. A write that needs it decides it again after the lock, like the rest of access. Reads return it as `canApprove` next to `canManage`. Only a person holds it: `canApproveCards` also requires `users.kind = 'human'` (the spec says no agent can approve), in that one place and so in `canApprove` on reads. An agent can hold the Approver role, and `enabledApprovers` still counts it, for `canApprove`; the last-approver rule uses `enabledPersonApprovers`, people only. Task A5: a project whose only Approver is an agent fails the rule, so a change that would leave one with no person Approver is refused. An agent that writes cards is still refused `not-approver` when it approves or sends back, even holding the role. Only approve and send back look up the approver right while writing (once, after the lock); no other write runs that statement.

### The project lock: the one concurrency rule

Every card write runs in one transaction and first locks the project row with `for no key update` (`openProject(..., lock = true)`). Creating a card gets the same lock from `update projects set last_card_number = last_card_number + 1`, which also gives the number. All card writes of one project are therefore serialized: a second writer waits, then reads the card after the first one committed, so a stale base version is refused and a number or position is never given twice, and so is the number of a thread entry (`nextEntryNumber`, `specs/features/threads.md`). Once the lock is held, access is decided AGAIN with a fresh statement (same rule, same refusals as at the start): while a write waited, another transaction may have disabled the actor or archived the project, and the new statement sees it. `createCard` does the same right after the counter update and, if refused, aborts its transaction so no number is used. The user row is never locked for this (`disableUser` locks the user and then projects, so the other order could form a cycle); the second look is a plain read. A write that creates a card also changes `projects.updated_at`, because the counter update fires the table's `updated_at` trigger; nothing reads it today. Row locks are never `for update` (it conflicts with the key-share lock an audit insert takes on the project row). Stage moves take the same lock before they count or move anything, so the Refining limit is checked against a count nobody can change meanwhile (`tests/db/workflow-race.test.ts` proves it with two real connections).

### Order of checks

1. Validate the input, with no database (a bad version or field gives `invalid` with field messages).
2. Access: `not-found` if the actor cannot see the project, `forbidden` if they cannot write.
3. For archive and restore only: the owner right (`forbidden`).
4. The card exists in this project (`not-found`; a malformed number is `not-found` too).
5. Not archived (`archived`); only `archiveCard` itself gets past this, to answer `changed: false`.
6. The version matches (`stale`, carrying `currentVersion`).
7. Nothing changed (`changed: false`).
8. Write, bump the version, write the audit row in the same transaction.

A criterion that does not exist is `not-found`, decided after the version check. Creating a card has no card or version: it is input, access, the counter, the stage (`no-stage` aborts the transaction, so the number is not used), the write.

### The Definition of Ready checklist

`checklistFor(card, criteriaCount)` in `checklist.ts` is a pure function from a card's fields and its number of acceptance criteria to a list of items, each with a `key`, a `label` and `done`. An item is done when its field is filled (text not empty after trimming, priority not null, at least one criterion); nothing is ticked by hand. Items, in this order: `problem`, `criteria` (at least one acceptance criterion), `technical-approach`, `test-plan`, `qa-plan`, `release-notes` (release and rollback notes), `priority`, and `design-notes`, which is in the list only when the card touches the UI. `listBoard` gives each card `readyDone` and `readyTotal`; `getCard` gives the items as `checklist`. `getCard`'s `createdBy` also carries `kind` (`human` or `agent`), which the card page does not read; the REST API returns it so a creator is marked person or agent like an entry's author.

### Moving a card

`moveCard` and the helper for screens, `allowedMoves(currentKey, stages)` (stages the card may be moved to by hand, each marked `depends: 'limit' | 'checklist' | null`), read ONE table: `MOVE_RULES` in `workflow.ts`, keyed on the eight default stage keys. The approved stages are `ready`, `in-development`, `in-review`, `qa-on-pre` and `done`. `tests/db/workflow.test.ts` runs all 64 pairs through both and fails if they disagree.

| From | To | Rule |
| --- | --- | --- |
| `backlog` | `refining` | only while Refining holds fewer non-archived cards than its `wip_limit` (null: no limit); else `refining-full` carrying the `limit` and the current `count` (which may be above the limit) |
| `refining` | `awaiting-approval` | only when the checklist is complete; else `not-ready` carrying the keys of the missing items |
| any stage outside the approved ones | `ready` | never by hand: only `approveCard` |
| any stage but `refining` | `awaiting-approval` | never |
| an approved stage | another approved stage | free |
| any stage | `refining` or `backlog` | free, and NOT subject to the Refining limit. Leaving the approved stages this way clears the three approval columns |
| a stage | the same stage | `changed: false` |

**`from`: the stale-board check.** A caller says which stage it saw the card in. It is checked right after the card is found and is not archived, BEFORE the target stage and the table: if the card is in another stage now, the answer is `stage-changed`, carrying the stage asked from and the stage the card is in now (key and name of each), and nothing is written. Without it a screen whose Move control was opened on an old board would move the card from wherever it is now, for instance sending an approved card back to Backlog and silently clearing its approval. A `from` that is not a stage of the project is answered the same way with `fromName: null`, and the sentence does not echo it: "This card is not where this page shows it. It is now in {current}. Reload the board to see it." An invalid `from` (missing, malformed, too long) is not something the person chose, so the screen answers "Reload the board and try again." and not "Choose a stage". `from` is required (`invalid` with a `from` field when missing or malformed). The order for a move is: input, access, card, archived, `stage-changed`, target stage (`no-stage`), table (`not-allowed`), same stage (`changed: false`), an agent's handoff (`handoff-incomplete`), the open blocking questions of a forward move (`blocking-open`), limit (`refining-full`) or checklist (`not-ready`), write.

Anything else is `not-allowed`, carrying the two keys and the two stage names. A target key the project does not have, or whose stage is archived, is `no-stage`. A stage whose key is not one of the eight (none exist yet) can be neither source nor target: `not-allowed`. A blocked card moves like any other. A moved card goes to the end of its new stage. Each move writes a `card_stage_changes` row (kind `move`, the note, `card_version` = the version after) and the audit action `card.move`.

**Forward means position.** A move is forward when the target stage's `project_stages.position` is strictly higher than the source's (`isForward`); equal or lower is not forward, and the keys play no part. A forward move is refused `blocking-open` while the card has an open blocking entry (a question, and a Decision once they exist): `blocking and closed_at is null and removed_at is null`, read by `openBlockers` (`lib/cards/open-items.ts`) inside the project lock, which every thread write takes too, so the move sees each question as of the last commit. The answer carries `open`, the number and kind of each blocker by number, and nothing is written. This covers Backlog to Refining, "Send for approval" and every move up the approved stages. A move that is not forward (back by hand, `sendBackCard`, the return by an edit, between approved stages backwards) is allowed and leaves the question open. A question that is not blocking, a closed or removed one, one on another card and the Blocked flag block nothing.

**The handoff texts.** A move may carry five plain texts, all optional, empty or white space meaning none: `note` (the summary, 1 to 2000 characters) and `verified`, `notVerified`, `changesMade`, `nextStep` (1 to 5000 each, `HANDOFF_TEXT_MAX`). They are stored on the `card_stage_changes` row (`recordStageChange`) and never in the audit row. Approve, send back, create and the return by an edit store none of the four.

**Notifications of a stage change (task A8).** `recordStageChange` also closes the card's open handoff notifications (`closeHandoffItems`: any stage change ends the previous handoff, `acted` for the member who made the change, `obsolete` for the others) and notifies the stage it entered (`notify`, cause `handoff`, through the stage's acting role: every enabled holder except the actor, people only for the Approver role; creation counts, and `NOTIFY_ON_CREATE` in `lib/notifications/notify.ts` switches that off). It runs under the project lock the caller holds, writes no audit row of its own, and so covers every writer, browser and API (`specs/features/threads.md`, "Notifications").

**What the Refining limit governs.** Only a pull from Backlog into Refining. A card coming back to Refining from any other stage, a send-back, a card returned by the freeze rule and an unarchived card are not subject to it, so Refining may end up over its limit; then nothing can be pulled from Backlog until it is back under. Archived cards do not count. The count is taken after the project lock.

### Approval

- `approveCard`: the card must be in `awaiting-approval` (else `not-allowed`, with `action: 'approve'`), the actor must have the approver right (else `not-approver`), the version must match (else `stale`, carrying `currentVersion`), no blocking question may be open (else `blocking-open` with `action: 'approve'`, always, whatever the stage's position), and the checklist must still be complete (else `not-ready`). Last, the project must have a usable `ready` stage (else `no-stage`, nothing written). The card goes to the end of `ready`; `approved_by_user_id` and `approved_at` are set and `approved_version` is the base version, the content the approver saw. The move itself makes the card's `version` one higher, so `approved_version` is one less than `version` right after approving. History kind `approve`.
- `sendBackCard`: same stage, right and version checks (no checklist check; `no-stage` when there is no usable `refining` stage, after the version check). Only a card in `awaiting-approval` can be sent back, from every other stage the answer is `not-allowed` with `action: 'send_back'` (tested for each of the seven other stages). The write also clears the approval columns, which a card in `awaiting-approval` does not have, so that no card can ever land in Refining still approved. A reason is required (plain text, 1 to 2000, the same rule as the block reason) and is stored as the history note, not in the audit row. The card goes to the end of `refining`, not subject to the limit. History kind `send_back`.
- A refused approval or send-back from a stage other than `awaiting-approval` is `not-allowed` with `action` set, `to` being `ready` or `refining`.
- The order here is different from other writes: stage, right, version, blocking questions, checklist, then the target stage (`no-stage`). `sendBackCard` does not look at the blocking questions: a card sent back leaves them open. The version is checked inside, not before.

### The freeze rule

One mechanism (`writeContent` in `data.ts`) for every write that changes what the card says: `editCard`, `addCriterion`, `editCriterion` and `removeCriterion`. It does not apply to `setCardLinks`, block, unblock or archive. A change that changes nothing stays `changed: false` and needs no confirmation.

- Card in an approved stage: a real change needs the caller's `confirmReturn` in the input. Without it the answer is `needs-confirmation` and nothing is written. With it the change is written and the card returns to the end of `refining` with the approval columns cleared, as ONE change: one version bump, one `card_stage_changes` row of kind `edit_return` (from the card's stage, no note, `card_version` = the version after), and the edit's audit row gains `returned: true` and `from` (the stage key). Not subject to the limit.
- Card in `awaiting-approval`: the change is written without confirmation. If the checklist is then incomplete (the check reads the card as it will be after the change, including its criteria), the card returns to `refining` the same way (kind `edit_return`). If it is still complete it stays; the approver's page is then stale by the version rule.
- If the card must return and the project has no usable `refining` stage: `no-stage`, nothing written.
- The result says `returned: true` or `false`.

### Input rules

Title: the `visibleText` rule, 1 to 200. The four handoff texts of a move (`verified`, `notVerified`, `changesMade`, `nextStep`, each 0 to 5000) and its summary `note` (0 to 2000) follow the same plain-text rule with empty meaning none; `parseMoveInput` names each on its own field, and `tests/db/workflow-handoff-texts.test.ts` proves both sides of the limit against `card_stage_changes_<column>_check`. The six texts, criterion text and block reason are plain multi-line text: `\r\n` and a lone `\r` become `\n` first, the ends are trimmed, inner breaks and spaces stay, NUL and other control characters except newline and tab are refused. Lengths are counted in code points like Postgres, and each limit is tested on both sides against the migration's check: the test writes the migration's numbers out itself, expects the app's own sentence (`Use 200 characters or fewer`, not the mapped `That value is not allowed`) one character over, and checks that the database refuses the same value. Text with a lone UTF-16 surrogate is refused with a field message in every text rule here and in `visibleText` (names), because Postgres cannot store it. Links: URLs must start with `http://` or `https://` (lowercase, as the database check requires) and contain no whitespace or control character; a branch has no whitespace; a commit is trimmed, lowercased, 7 to 40 hex characters. A database refusal the input rules did not predict is turned into a field error when the constraint is a known one (`toFieldErrors`), and rethrown otherwise.

### Audit actions

All have target type `card`, the card's id as target and the project id. Details always include the card `number`. A refused or unchanged write writes none.

| Action | Details |
| --- | --- |
| `card.create` | `title`, `type`, `stage` (`backlog`), `entry` |
| `card.edit` | `fields` (names of the changed fields), `version`, `changes` with `from` and `to` for title, type, priority and the two flags only; the long texts are kept out of the log |
| `card.set_links` | `fields`, `version` |
| `card.criterion_add`, `card.criterion_edit`, `card.criterion_remove` | `criterion` (its number), `version` |
| `card.block` | `version`, `replaced` (true when it replaced an earlier reason); the reason is not logged. Replacing a reason keeps `blocked_at` exactly (it is kept in SQL, `coalesce(blocked_at, now())`, never read into a JS `Date`, which would cut its microseconds) |
| `card.unblock`, `card.archive`, `card.unarchive` | `version` |
| `card.move` | `from` and `to` (stage keys), `version`, `entry`; the note and the four handoff texts are kept out |
| `card.approve` | `version` (after), `approvedVersion`, `entry` |
| `card.send_back` | `version`, `entry`; the reason is kept out |

`card.edit` and the three `card.criterion_*` actions also carry `returned: true` and `from` (the stage key the card left) when the freeze rule sent the card back to Refining; otherwise they have no `returned`. In that case they carry `entry` too.

`entry` is the number of the handoff entry that the stage change of this write wrote in the card's thread (`specs/features/threads.md`). Every stage change (create, move, approve, send back, the return by an edit) inserts its `card_stage_changes` row and that entry in the same transaction; no new audit action. The writes that are not stage changes write an event entry of their own (blocked, unblocked, archived, restored, "the card changed" with its version; `specs/features/threads.md`, "The app's own entries") and their audit row gains `entry` the same way.

### Waiting on, open questions

**The browser's card page caps the holds too (task A9).** The "Waiting on" sheet lists at most 20 open blocking questions and Decisions, each with who asked it, who can answer or pick it and who can withdraw it, then "and N more"; the hint above the actions and the board card's Blocking badge name at most three numbers (`specs/features/threads.md`, "Waiting on on the page"). `getCard` still reads every open blocking entry (`openBlocking`) for the rules and the counts, a known limit; the page renders only the first 20. The sheet's sentence names what ALL the open holds need (answered, picked, withdrawn): `openHolds` reads the kinds in the same bounded query as the count (the first 1,001 open holds). **Known limit:** the board's Blocking badge reads `getCard`/`listBoard`'s full list, so past 1,000 holds its screen-reader text says "and 2,997 more" where the card page says "and many more"; the board is unchanged by design.

**The REST API's card read caps the holds (task A8b).** `GET /api/v1/cards/{n}` shows `openBlocking` as at most 20 holds with `askedBy`, `addressee` and `youCan`, and `openBlockingCount` (the total, counted up to 1,000, with `openBlockingCountCapped`; a client reads the count, not the list's length), read by `openHolds` (`specs/features/threads.md`). **Known limit:** the browser's own card read, `getCard`, is unchanged and still reads every open blocking entry of the card (`openSummaries`), and the API's card read still calls it; only the API's answer is capped, and the new read itself is bounded.

**`openSummaries` has a third scope (task A8d).** Besides `{ cardId }` and `{ projectId }` it takes `{ cardIds }`: the open items of that set of cards only (an empty set runs no query), which is what a page of `listCards` needs. The board's two scopes are unchanged. It reads every entry of those cards through `card_entries_card_number_key` and keeps the open ones, so it is never more than the board's own read, and it grows with the length of those cards' threads (a partial index of the open items was considered and left out: no migration in A8d).

Read models, shown since T6c (`specs/features/threads.md`, "Waiting on on the page": the Waiting on sheet and the blocking hint on the card page, the Blocking badge and the open-questions line on the board). `BoardCard` has `waitingOn`, `openQuestions` and `openDecisions` (counted apart, blocking or not; T7b: `openQuestions` no longer includes the Decisions) and `blockingOpen` (entry numbers); `CardDetail` has `waitingOn` and `openBlocking` (`{ number, kind }`), read with the same open-and-blocking predicate as the rule so the page and the rule cannot disagree. `waitingOn` (`waitingOn()` in `workflow.ts`) is the addressee (a user or a role) of the card's OLDEST open question, the lowest entry number, blocking or not; with none open it is the acting role of the card's stage; with neither it is null, and it is null for an archived card. `OPEN_ITEM_KINDS` (`question`, `decision`) lists the kinds that count, so Decisions need no change. The target is marked `inactive` when it is a disabled user or an archived role (it is still named), and `WaitingOn` carries the `kind` of the open item it comes from (null for the stage); `openSummaries` (`lib/cards/open-items.ts`) counts `questions` and `decisions` apart as well as `count` (their sum). The Waiting on sheet words a Decision ("Approver to pick an option in m9.") and marks a target that cannot answer (", who is disabled," and " (archived role)"), and the board line reads "1 open question · 1 open Decision, waiting on Ana Gomez" (`specs/features/threads.md`, "Waiting on on the page"). The board adds ONE query for the whole project, and the card page one for the card, however many entries there are (`tests/db/workflow-waiting.test.ts`).

### Refusals

`forbidden` (also an agent's archive or restore), `not-found`, `archived`, `stale` (carries `currentVersion`), `invalid` (carries `fields`), `no-stage`, and the workflow ones: `refining-full` (carries `limit` and `count`), `not-ready` (carries `missing`, checklist keys), `not-approver`, `needs-confirmation`, `not-allowed` (carries `from`, `to`, `fromName`, `toName`, and `action` for approve and send-back), and for a move `stage-changed` (carries `from`, `fromName`, `current`, `currentName`: the card is no longer in the stage the caller saw it in), `handoff-incomplete` (an agent's move; carries `missing`, among `note`, `verified`, `notVerified`, `nextStep`, in that order) and `blocking-open` (carries `open`, `{ number, kind }` for each open blocking entry by number, and `action: 'approve'` for an approval). `messages.ts` has the sentence for each (entries are written `m4`, a Decision reads as a Decision); for `stage-changed` it is "This card is no longer in {from}. It is now in {current}. Reload the board to see it."

## The board screen

A person opens a project's board, sees its cards by stage, creates a card and moves it. Editing a card is on its own page ("The card page"); a card's title is the link to it.

### Routes

| Route | What it is |
| --- | --- |
| `/projects/<slug>/board` | The Board tab, between Overview and Members. Any member who can see the project. An unknown or invisible project is the same not-found page as on the other project pages. The address may carry `?card=<number>` or `?gone=<number>`, see "After a create or a move" |
| `/projects/<slug>/cards/new` | The New card form (title, type, optional priority). The Board tab stays current. For someone who cannot manage cards it says so and offers a link back and no form |

### Plumbing (`lib/cards/`)

The same shape as the members files. Every entry point calls `requireUser()` itself or through a command or loader that does, and `lib/cards/auth.test.ts` proves it for all of them (it replaces only the sign-in check, the database handle and the data functions, and checks that a redirect from `requireUser` stops each entry point before it reaches the data).

| File | What it has |
| --- | --- |
| `loaders.ts` | `loadBoard(slug)`: `requireUser()` then `listBoard`, cached for one request |
| `commands.ts` | `submitCreateCard(slug, raw)` and `submitMoveCard(slug, number, raw)`: `requireUser()` then `createCard` or `moveCard`, which enforce the write rule |
| `actions.ts` | `createCardAction(slug, previous, formData)` and `moveCardAction(slug, number, previous, formData)`, for `useActionState`. Each calls one command. A success calls `revalidatePath` and redirects to the board; a refusal comes back as state (except `archived` on a move, see below). The move form posts the stage the card was seen in as a hidden field `from`. `not-found` is the not-found page; an unexpected error is logged as one redacted line and shown as "Could not save. Try again." |
| `form-state.ts` | `NewCardState` (values, field errors, form message), `MoveState` (the chosen stage and the sentence of a refusal) and `boardUrl` |
| `board.ts` | Pure helpers: type and priority words, `limitState`, `showsReadiness`, `targetFor` |

The actions are bound to the project (and the card number) by a Server Component and passed down as props, never bound in the component that calls `useActionState` (`AGENTS.md`).

The sentence of each refusal is the one in `messages.ts`, with one exception: `no-stage` on a move (the stage was archived while the page was open) is "That stage is no longer on this board. Reload the page and choose a stage again.", because the `messages.ts` sentence is about creating a card. A move offered by the screen but refused (the limit, the checklist) shows the `messages.ts` sentence.

### The board

- One column per non-archived stage in order, each with its name as an `h3` and its number of cards. Refining shows "2 of 3" (a screen reader hears "Cards: 2 of 3 allowed"); at the limit it carries an "At limit" mark, over it "Over limit", each with an icon and a heavier top edge, never colour alone.
- **Fresh while open** (task A9b). The board asks the server for a stamp of its project every few seconds and redraws itself when a card, a stage, a member or a role changed, unless a Move form (or another field) holds something the person chose: then "Show new activity" waits at the top of the page (`specs/features/threads.md`, "Pages that refresh (task A9b)").
- **Scrolling.** The board is a region named "Board columns" that scrolls SIDEWAYS only and is one keyboard stop (`tabindex="0"`, the arrow keys scroll it). It is as wide as the window and the page never scrolls sideways. Each column scrolls its own cards vertically under its head, which stays fixed. The board fills what is left of the window under the page header (a flex chain, no height written in rem or vh for what sits above it), has a minimum height for a short window or a high zoom, and at a normal desktop size the page itself does not scroll while the board fits. Details in `DESIGN.md`. Each column's list is a named group ("Backlog cards"); for someone who can manage cards its focusable Move controls scroll it when focused; for a reader, who has nothing in the list to focus, the list itself is a keyboard stop (`tabindex="0"`) so it can be scrolled with the keys.
- A card (an `li` with the id `card-<number>`): the number, the type and the priority in words (no priority says nothing), the title clamped to two lines, a Blocked mark when blocked and, in Backlog and Refining only, the checklist progress ("4 of 7 ready" with a small bar). The title is a link to the card page; the Move control keeps working, and a card still takes focus after a move (the `li` is `tabindex="-1"`; the next Tab reaches its title link, then its Move control).
- Empty states: a stage with no cards ("No cards"), a project with no cards ("No cards yet", and how to start: New card, which starts in Backlog), and a project with no stages (explained in plain words, with no New card; see "Stages may be missing").
- `canManage` (from `listBoard`) is the one decision about controls. When false there is no "New card" link, no Move control, no form: the page says "Only the owner can add or move cards." The actions refuse such a person anyway (`forbidden`).

### Moving a card

Each card the person may move has a Move control: a native `details` whose summary is "Move" and whose form has a select of the stages the card can go to and a button "Move card". The options are `allowedMoves(stageKey, stages)`, so a move that depends on the limit or the checklist is offered, and a move into Ready or Awaiting approval that the rules never allow by hand is not. A card with no allowed move (none today in the default stages) has no control. Nothing is submitted when the select changes, and there is no note field. It works with a mouse, with the keyboard (Tab, Enter) and without JavaScript. Every name has the card number: "Move card #12 to another stage" (the summary), "Move to stage, card #12" (the select), "Move card #12" (the button). When the card has exactly one option it is chosen already.

A refused move comes back as state to that card's control: it stays open, the choice is kept, and the sentence appears under the select as an alert that takes focus. After any create or move the controls start again (closed, no old refusal), because the page has been re-read and an old sentence would describe a board that changed.

### After a create or a move

A success redirects (the same redirect with or without JavaScript) to `/projects/<slug>/board?card=<number>`. The page reads the card number, finds that card on the board it has just loaded, and builds ONE neutral sentence from where the card is: "Card #12 is in Refining." The sentence is the same after a create and after a move, and the same after a reload, a bookmark or a link typed by hand, so it never claims something that did not just happen. It is shown in the neutral information look (`ao-callout-info`, no green tick).

What each way of using the page gets:

- **Sighted, with a mouse:** the sentence above the board, and the card is marked (an accent edge and tint, `data-target`) and scrolled into view inside its column.
- **Keyboard only:** the button that was pressed is gone after the redirect, so focus would fall to the top of the document. It moves to the card (the `li` is `tabindex="-1"`), which is where the person wants to be, and the next Tab goes to that card's Move control.
- **Screen reader:** the sentence is in a polite `role="status"` node that is in the page even when empty. After a move the page is re-rendered and the same node gets new text, which is announced. After a create the page is mounted fresh with the sentence already in it, which many screen readers do not announce; there, focus on the card carries the meaning (the screen reader reads the card). The status node is not focused, so nothing is read twice.
- **No JavaScript:** the redirect lands on the same server-rendered sentence and marked card.

**A card archived meanwhile.** If a move is refused because the card was archived after the page was drawn, the card and its Move control are no longer rendered, so a refusal shown in the control would vanish (with scripts off the control is not rendered at all). The action redirects to `/projects/<slug>/board?gone=<number>#board-refusal` and the page shows an alert at board level: "Card #12 is archived, so it is not on this board and can't be moved." Like the neutral sentence, it states a checked fact: the page shows it ONLY when `gone` is a plain number that is not on the board AND the data layer says that number is an archived card of this project (`isCardArchived`, read with the viewer's access, and only when the parameter is present). Any other number (unknown, on the board, malformed, repeated) shows nothing. The alert takes focus (`tabindex="-1"`, as the other refusals do). Without scripts the address ends in `#board-refusal`, which scrolls to the alert and starts the next Tab from it; the browser does not move focus itself.

**Why not state in the action.** The members screen keeps its confirmation in the form that was submitted. That does not work here: a moved card leaves its column, so the form that showed the answer is gone. A redirect with the card as the target shows the result where the card now is, and gives a reload and a back button a sensible page.

**The address cannot lie.** `?card=` and `?gone=` are read as plain numbers (anything else shows nothing). A card number that is not on the board shows no sentence (and `gone` shows its alert only for a number that is an archived card of this project). One that is shows where it is, whatever the address claims. A hand-made link can name a card, never make the page say something false. `e2e/board.spec.ts` tries malformed, repeated and made-up values and reloads.

**A move from a stale board.** A Move control opened on an old board still posts the stage it saw the card in (`from`); the data layer refuses it as `stage-changed` and the control shows "This card is no longer in Awaiting approval. It is now in In review. Reload the board to see it." Nothing is written (the card keeps its stage and its approval).

### New card

A form built like the new-project page: title (required, 200), type (a native select, required) and priority (a native select, "No priority" by default). Field errors sit under their field (the first invalid field takes focus); the form-level refusals (`no-stage`, `forbidden`) are an alert under the fields; what was typed is kept. On success it redirects to the board with the new card as the target. There is a Cancel link back to the board.

### Choices made while building

- The wording of the sentences (above) and the `gone` alert.
- Column lists are keyboard stops only for a reader (see "The board"): a manager reaches cards through their Move controls, and eight extra tab stops for them would be noise.
- Priority is shown only when set. "No priority" is not printed on every card of a Backlog.
- New card is hidden when the project has no stages (it could only refuse); the form route still answers `no-stage` for a project with stages but no Backlog.

## The card page

A person opens a card from the board, reads everything on it, edits its content, manages its acceptance criteria and sees what is still missing before it can be sent for approval. The actions on the page (move, send for approval, approve, send back, block, unblock, archive, restore), its links and its stage history are described after this section, in "The card actions and the history".

### Routes

| Route | What it is |
| --- | --- |
| `/projects/<slug>/cards/<number>` | The card page. Anyone who can see the project. An unknown card number (or one that is not a plain number), or an unknown or invisible project, is the not-found page. An archived card opens normally and read-only. The address may carry `?saved=<version>`, `?removed=<number>`, `?did=<kind>&v=<version>` or `?done=<answered|withdrawn|removed>&entry=<number>` (the thread's own, `specs/features/threads.md`, "Writing in the thread"), and `?before=<entry>` for an earlier page of the thread; see "Feedback" and "The card actions and the history". The Board tab stays current |
| `/projects/<slug>/cards/<number>/edit` | The edit form. For someone who cannot manage cards it says "Only the owner can edit cards." and has no form; for an archived card it says "This card is archived, so it can't be changed." and has no form |

`/cards/new` is a static route and wins over `/cards/<number>`.

### Plumbing

| File | What it has |
| --- | --- |
| `loaders.ts` | `loadCard(slug, number)`: `requireUser()` then `getCard`, cached for one request (the page, the edit page and their `generateMetadata` share one read) |
| `commands.ts` | `submitEditCard`, `submitAddCriterion`, `submitEditCriterion`, `submitRemoveCriterion`: `requireUser()` then `editCard`, `addCriterion`, `editCriterion`, `removeCriterion` |
| `actions.ts` | `editCardAction(slug, number, previous, formData)`, `addCriterionAction(slug, number, ...)`, `editCriterionAction(slug, number, criterionNumber, ...)`, `removeCriterionAction(slug, number, criterionNumber, ...)`. Each reads the version the form was loaded with from the hidden field `version` and posts it as `baseVersion`. All are bound by a Server Component (`AGENTS.md`) |
| `form-state.ts` | `EditCardState`, `CriterionState`, `cardUrl`, `editCardUrl` |
| `card-page.ts` | Pure helpers with no database: priority words, `formatWhen` (UTC), `approverName`, `savedNote`, `removedNote`, `returnedNote`, `editMode` (free, may-return, confirm) and the freeze-rule sentences |

`lib/cards/auth.test.ts` takes every function exported by `loaders.ts`, `commands.ts` and `actions.ts` (it does not name them), so an entry point without the sign-in check fails it without anyone adding it to a list.

### What the page shows

The card's number, title, stage, type and priority in words (no priority says "No priority"); a Blocked notice with its reason and date; an Archived notice; the approval (who, when, which version) when there is one; the six texts as Markdown (`docs/tech/markdown.md`; headings start at h4, a single line break still shows as a line break, HTML is shown as text), each under its heading with a quiet "Not written yet" when empty (design notes only when the card touches the UI or already has some, so typed data is never hidden); the two flags as Yes or No; the acceptance criteria with their IDs (`AC1`, gaps are normal), their text also Markdown; the Definition of Ready checklist, each item Done or Missing, with its count; the card's version, creator and creation time in a quiet line. Who approved comes from the card's history (the latest `approve` row), because `getCard` returns only the approver's id; a card approved with no such row says "Approved" with no name.

Layout: a header (back link, number, type and priority line, title, stage and Blocked and Archived badges, the Edit button), notices, then a grid. On a wide screen (64rem and up) the content is at the left (texts, criteria) and a 16rem column at the right (approval, checklist, flags, version); on a phone it is one column with that column FIRST, so what is missing is the first thing after the title. Texts are at most 42rem wide.

**The status column** (the aside) holds, in order: the actions panel, a "Waiting on" sheet (who the card waits on, and the open blocking items with the quiet hint in the panel; `specs/features/threads.md`), the approval, the checklist, the flags and the version. At 64rem wide and 40rem tall or more it is `position: sticky; top: 1rem` with `max-height: calc(100dvh - 2rem)` and its own scroll (`overflow-y: auto; overscroll-behavior: contain`), so it stays in view while the thread scrolls; taller than the window it scrolls by itself, and a field that takes focus inside it scrolls it. Below either size (which includes 200% zoom on a 1280 by 800 screen) it is static, as before. For someone who cannot manage cards the aside is a keyboard stop (`tabindex="0"`, ring inside its edge) so the arrows can scroll it; for a writer its own controls do.

**Where the actions and the thread are.** The actions panel is the first block of the aside, above the approval. The links and the thread are the last two blocks of the main column, below the criteria. The thread replaced the stage history (`specs/features/threads.md`, "The thread on the card page"); a "Jump to thread" link in the header goes to it.

### Editing the content

The Edit link (visible only when `canManage` and the card is not archived) leads to the edit form: title, type, priority, the six texts, "Touches the UI" and "Security-relevant", built like the New card form (uncontrolled native controls, field errors under their field with the first invalid field focused, values kept after a refusal). It posts the version it was loaded with. Success redirects to the card page.

- **Design notes** are always in the form. The look hides the field only while "Touches the UI" is unticked AND the field is empty (CSS `:has()` with `:placeholder-shown`, no script), so ticking the box shows it with or without JavaScript, and text that was typed is never hidden.
- **`stale`:** the sentence from `messages.ts` is shown in an alert that takes focus, with a link "Open the current card in a new tab" (`target="_blank"`). The form keeps everything typed and stays on the OLD version, so it cannot be saved over the newer card; the person copies what they need from the new tab. This holds without JavaScript too: every refused state (validation errors, `stale`, `needs-confirmation`, the rest) carries the version the refused post carried (`version` in the form state, set only by refusals), and the form posts that one, not the card's current version, while it shows the refused values; after a success it goes back to the card's version. On the EDIT-CARD form (its own page, one form) a second Save after a `stale` refusal is therefore refused again until the page is reloaded, even if the change made elsewhere did not touch this form's fields (the safe side). On the card page the forms that show server values (the links form and a criterion's Edit) use the base rule below instead (`lib/cards/form-base.ts`): the refused version only seeds the form's base when it MOUNTS showing a refused answer (a server render after a post without JavaScript, or a post sent before the page was hydrated). If that version equals the card's, the base is the card's as usual. If it is older, the base is that version with unknown values: it posts that version, does not advance and does not adopt while the form is refusing or dirty, so the next Save is refused as stale again; once the form is clean (nothing typed since its last answer and no refusal held, for example after its own success) it adopts the server's values and version; a panel action does not make it clean. After that first render the base rule stands and the hidden version is the base's: a second Save is refused again only when this form's own values changed elsewhere or cannot be known (the first render after a refused post), not always. So with scripts on, a form refused for a bad value can be corrected after another form saved in place (the card moved to a newer version but this form's values did not change). The add-criterion form shows no server values and posts the card's version. Remove criterion is on the base hook too, with the criterion's text (the text the person saw) as its value: unchanged text lets the version advance, so a removal refused for the missing confirmation box can be confirmed after another form saved in place; text changed elsewhere, or unknown on the first render after a refused post, keeps the old version and the removal is refused as stale (again on a second press).
- **The freeze rule.** The form reads the card's stage when it is drawn (`editMode`). In an approved stage (Ready and later) it says before the person saves that a change sends the card back to Refining and removes the approval, and has the checkbox `confirmReturn` ("Send the card back to Refining and remove its approval"). Saving a real change without it comes back as `needs-confirmation` shown AT the checkbox (it takes focus, `aria-invalid`), values kept. A save that changes nothing needs no confirmation. In Awaiting approval it says that a change which leaves the checklist incomplete sends the card back to Refining (no checkbox: that is how the data layer behaves). In Backlog and Refining there is nothing to say.
- A form drawn before the card moved to an approved stage is refused as `stale` first (the version check comes before the freeze rule), so a form with no checkbox never meets `needs-confirmation`; if it did, the sentence is shown as a form message.
- `no-stage` (the card must return to Refining and the project has no usable one) says so and that nothing was saved. `archived`, `forbidden` and an invalid version ("Reload the page and try again.") are form messages.

### Acceptance criteria

On the card page. Each criterion is a row with its ID and text and, for someone who can edit, two native disclosures: "Edit AC3" (a textarea, Save) and "Remove AC3" (the question "Remove AC3 from this card? Its number is not given to another criterion." and the button "Yes, remove AC3", so removing takes two deliberate steps and works without JavaScript). Under the list is the Add form, always open. With none there is a quiet empty state saying what the checklist asks for. Every form posts the card's version and, on a card in an approved stage, has the `confirmReturn` checkbox in the form (and the section says so once); refusals (`stale`, `needs-confirmation`, `archived`, invalid text) are shown at the form that caused them with the typed text kept. A criterion removed in another tab answers `not-found`; the action then reads the card, and if the card or project is gone too it is the not-found page, otherwise the form says "Could not find AC3 on this card. Reload the page to see the current list."

### Feedback

The rule from the board applies: a sentence that says something happened comes from the action's own result, and anything derived from the address is a fact checked against the data.

- **Add and edit a criterion** answer in place (the form stays on the page): the action returns "AC4 added." or "AC1 saved." (and, when the freeze rule sent the card back, "The card went back to Refining and its approval was removed."), shown in the form as a status that takes focus. In the edit panel the answer is inside the panel, which opens by itself when it has an answer (also in the server render without JavaScript). After an add the textarea is empty again.
- **Remove a criterion** takes the row and its form off the page, so a sentence in the form's state would have nowhere to show (and without JavaScript the state of a form that is gone is dropped). It redirects to `/projects/<slug>/cards/<number>?removed=3#criteria-status`; the page says "AC3 is not on this card." only when that number is NOT among the card's criteria (a fact; numbers are never reused) and moves focus to it.
- **Edit the card with nothing changed** (`changed: false`, also in an approved stage without the confirmation box) returns in place with "Nothing changed, so nothing was saved." as a status that takes focus, values kept; there is no redirect, because that would read like a save.
- **Edit the card** redirects to `/projects/<slug>/cards/<number>?saved=5#card-status`; the page says "Card #7 is at version 5." only when the card IS at version 5, and moves focus to it. It does not say "Saved", because the address cannot prove who saved.
- **A return to Refining** is not announced by the address at all: the card page states it from the card's own history (`returnedNote`): when the latest history row is an `edit_return` written at the card's current version and the card is in Refining, a notice says "The last change sent this card back to Refining from Ready and removed its approval." on every visit until the card changes again. The approval is mentioned only when the card came from an approved stage (the history row carries the from-stage key, `fromStageKey`); from Awaiting approval, which has no approval, it says "…from Awaiting approval because the checklist was no longer complete." The in-place answer of a criterion form says the same ("The card went back to Refining and its approval was removed." or "…because the checklist was no longer complete."), told apart by the stage the form posts (`stage`: the version check guarantees it is still the card's stage). The stage badge says Refining and the approval block is gone.
- **Focus.** Sighted with a mouse: the sentence is at the top of the page or in the form. Keyboard: after a redirect the pressed button is gone, so the status note takes focus (`tabindex="-1"`, the next Tab goes on from it); after an in-place answer the form's message takes focus; a refusal puts focus on the first invalid field (the confirmation checkbox for `needs-confirmation`) or on the sentence. Screen reader: the notes are `role="status"` (a refusal is `role="alert"`), and focus on them reads them. No JavaScript: the redirect address ends in the note's id, so the browser scrolls to it and starts the next Tab there; the in-place answers are in the server render.

### Choices made while building

- The order of the content: the six texts, then the criteria (not the checklist's order, which would put the criteria after the problem).
- The wording of the notes above, and "Card #7 is at version 5." instead of "Saved".
- Criteria are edited in disclosures, not in always-open textareas, so twenty of them stay a readable list.
- `confirmReturn` is in every criterion form of an approved card instead of one for the whole section: each form is its own post and is refused or accepted on its own.
- A root `app/not-found.tsx`: a `notFound()` thrown from a server action with scripts off renders outside the app shell; this page is the same sheet under a plain header, and works for anyone (it does not need the signed-in user).

### Not here yet

Reordering of cards and criteria, and agents writing cards.

## The card actions and the thread

What a person can do to a card from its page, the links, and the thread that replaced the stage history. Everything is a native form posting to a server action, so it works without JavaScript; fields are uncontrolled and keep what was typed after a refusal.

### Who sees what

- **A reader** (cannot write cards: every person but the owner; agents do not use the browser) sees the thread and the links, and no control at all: no panel, no form, no Edit.
- **A member who may write** (the owner, on screen) sees the panel, "Edit links" and the Edit button. The panel shows only what applies to the card's stage.
- **Approving and sending back** also need the approver right (`canApprove` from `getCard`: may write, is a person, holds the enabled Approver role). A writer without it sees, in Awaiting approval, the one sentence "Approving this card, or sending it back, needs the Approver role in this project." and no buttons for it; the plain move back to Refining or Backlog stays in Move.
- **An archived card** shows only Restore (and the archived notice); no Edit, no criteria forms, no "Edit links", no panel but Restore.

### The actions panel

| Where | Control | What it does |
| --- | --- | --- |
| Always (not archived) | **Move** | The board's control (`MoveControl`, with `handoff` on the card page): a native select of `allowedMoves(...)`, an "Add a handoff note" disclosure with the five handoff texts (see below) and a "Move card" button, posting the hidden `from` (the stage the page showed) and `to`. The rules and the messages are the board's (`refining-full` with its limit and count, `stage-changed`, `not-ready`). In Refining the destination Awaiting approval is not listed: it is the primary button |
| Refining | **Send for approval** | The primary button, always enabled, above the same "Add a handoff note" disclosure. It is the move Refining to Awaiting approval (hidden `from=refining`, `to=awaiting-approval`). With an incomplete checklist the refusal lists what is missing ("This card is not ready for approval. Still missing: ...") and the checklist beside it shows the same items |
| Awaiting approval, approver | **Approve** | The primary button; posts the hidden `baseVersion` the page showed. `stale` says the card changed and to reload, and nothing is approved |
| Awaiting approval, approver | **Send back** | A disclosure with a required reason (up to 2000 characters, `BLOCK_REASON_MAX`) and "Send back to Refining" (an outline button, so it is not a second solid one beside Approve); posts `baseVersion` too. The reason is the history note |
| Not blocked | **Block** | A disclosure with a required reason (up to 2000) and "Block card" |
| Blocked | **Unblock** | One outline button, above the quiet row and below the stage's own primary action (on a blocked card it is the main thing to do). The page already shows the reason in the blocked notice |
| Always (not archived) | **Archive** | A disclosure that holds the question and the destructive button "Yes, archive card #7": two steps without JavaScript. Only that button has the danger look |
| Archived | **Restore card** | One button. Not subject to the Refining limit. The card comes back at the end of the stage it was in |

**Plumbing.** `lib/cards/commands.ts` has a `submit...` wrapper for each write (`requireUser()` first). `lib/cards/actions.ts` has `moveCardOnPageAction`, `approveCardAction`, `sendBackCardAction`, `blockCardAction`, `unblockCardAction`, `archiveCardAction`, `unarchiveCardAction` and `setLinksAction`, all `(slug, number, previous, formData)` and bound by the Server Component `ActionsPanel` or `LinksSection` (never in the component that calls `useActionState`). `moveCardAction` (the board) and `moveCardOnPageAction` share one function that differs only in a fixed `place` value chosen by the exported action, never read from the form: the board redirects to the board, the page to the card; so the form cannot name an address (no open redirect). `form-state.ts` has `PanelState`, `LinksState`, `DoneKind` and the extended `cardUrl`. `lib/cards/card-page.ts` has `doneNote` and `safeHref` (`CHANGE_LABELS` and `historyNewestFirst` went with the stage history). `lib/cards/auth.test.ts` picks up every new export without a list.

**Two read-only additions to `getCard`** (behaviour unchanged): each history row carries `actorKind` (`human` or `agent`, for the glyph) and the card carries `stages` (the project's stages that are not archived, in board order, for the Move options).

### Feedback and focus

- **A refusal** is shown where it was caused and takes focus: a reason's field error (blank after trimming: "Enter a reason") on the textarea, which is focused and keeps what was typed; everything else (`stale`, `not-approver`, `not-allowed`, `not-ready`, `refining-full`, `stage-changed`, `archived`, `forbidden`) as an alert in the control's own form, whose sentence takes focus. The sentences are `refusalMessage` (`lib/cards/messages.ts`); it takes a `place` (`board` or `page`) only to say "Reload the page" instead of "Reload the board" for `stage-changed`. An invalid base version is the page's fault, so it says "Reload the page and try again.". A refusal opens the disclosure it came from, also in the server render without scripts.
- **A success** that changes what the page shows redirects to the card, `?did=<kind>&v=<version>#card-status` (`did` is `stage`, `blocked`, `unblocked`, `archived` or `restored`), and the page states a checked fact in a status that takes focus (the next Tab goes on from it). Without JavaScript the address ends in the note's id. The sentence is built by `doneNote` from the card as just read, never from the address: it is shown only when `v` is a plain number equal to the card's version AND the fact holds. For `stage` it is read from the latest history row written at that version (so it is never said for a row that is not there): "Card #7 moved from Backlog to Refining.", "Card #7 was approved and moved from Awaiting approval to Ready.", "Card #7 was sent back from Awaiting approval to Refining.". "Its approval was removed." is added only when the row says the card left an approved stage (`fromStageKey`) and is now in Refining or Backlog; never for a card that came from Awaiting approval. The others state the state: "Card #7 is blocked." only when the card has a block reason, "is not blocked", "is archived" likewise; after a restore "Card #7 is on the board in Refining." (the stage read from the card, shown only when the card is not archived; the address cannot prove a restore happened, so the sentence states only the checked fact). A wrong kind, a wrong or huge or repeated version, or a state the card is not in shows nothing (`e2e/card-actions.spec.ts` tries each).
- **Links** answer in place (the form stays on the page): "Links saved." or "Nothing changed, so nothing was saved." as a status that takes focus; the links list above updates because the action revalidates the page. A refusal keeps every value typed and focuses the first invalid field.
- **The panel is keyed by the address of the last success** (`did` and `v`, used only as a React key), so after any success the forms start again, with no old refusal or choice. It is not keyed by the card's version: a post without scripts refused as `stale` or `stage-changed` is answered by a page drawn from the newer card, and a different key would drop the refusal with the old form.
- **After a panel action the page has exactly one status.** The panel is keyed by the whole query string of the address (since T6b: every parameter that can carry a note, `did`, `v`, `saved`, `removed`, `done`, `entry`, `before`, present and future, not a hand-picked list), so a thread success that redirects drops a Move form's typed handoff text (accepted). `PageNotes` / `UntilSubmitted` use the same key: a sentence the page states about an earlier success is hidden once any in-place form of the page is submitted, and shown again when the address changes (a removal's `?removed=2` after an in-place post). The criteria and the links are not remounted (that would drop what is typed): their `AnswerScope` takes the same address as a `resetKey`, and a form SHOWS an answer only if it was given in the current epoch (the epoch decides only what is shown, never whether a form may adopt server values: a form that holds a refused answer keeps its typed values and its base through a panel action, and advances only when the server's values equal its base), so "AC1 added.", "Links saved." or a stale refusal that is no longer true does not sit next to the new note.
- **The version a form posts (`lib/cards/form-base.ts`, `components/card/use-base.ts`).** A form with values the server holds (the links, a criterion's text) never posts a version newer than the one its shown values belong to, unless the server's current values for that form are the same as the ones it shows. It keeps a *base*: the server values it last adopted and the version they belong to, and posts the base's version, not the card's newest. Each time the page is drawn again, `nextBase(base, server, clean)` decides: equal values advance the base version (another form's success in the same tab does not make this form's next save falsely stale: add AC2, then edit AC1, still works); different values with a clean form (nothing typed since its last answer and no refusal showing, also after its own success) adopt the server's values and version and show them; different values with something typed or a refusal showing keep the base, so the save is refused as `stale` with the existing message and nothing another tab or an agent saved is overwritten. This is state of the form, not a React key, so it is right whether or not the form was remounted. The add-criterion form shows no server values, so it only advances. The case "typed in, then the page is redrawn in place with different server values" is reached since T6c, by the poller's refresh (`specs/features/threads.md`, "Live updates"): `e2e/live.spec.ts` covers it in the browser (a criterion being edited keeps its text through another tab's edit and its save is refused as stale; a clean links form adopts the other tab's values and saves without being stale), and the unit test of `nextBase` covers the rule. Not covered by it: the remove-criterion form (it shows no text) and the edit-card form (its own page, not redrawn in place).

### Links

A section of the main column (everyone sees it): Branch, Pull request, Commit, Staging URL, each "Not set" when empty. A pull request or staging value is a link only when `safeHref` says it is an `http:` or `https:` address (it parses the value with `URL`), with `target="_blank"` and `rel="noreferrer noopener"` (and "(opens in a new tab)" for assistive technology); anything else is shown as plain text. Branch and commit are plain text in the mono font. Long values wrap anywhere; below 30rem the label sits above its value, so a long address has the whole width. "Edit links" is a quiet disclosure with the four fields, hints, and "Save links"; it posts the card's `baseVersion` and uses `setCardLinks`. Validation is `parseLinksInput` in `input.ts` unchanged (a web address that starts with http:// or https://, a branch with no spaces, a commit of 7 to 40 hex letters, lower-cased). Changing links never returns an approved card to Refining and asks for no confirmation.

### The handoff of a move

The card page's Move control and Send for approval carry a closed "Add a handoff note" disclosure (`components/card/handoff-fields.tsx`, a nested native `details`) with five optional texts: Summary (`note`, up to 2,000 characters), What was verified, and how (`verified`), What was not verified (`notVerified`), What was changed (`changesMade`) and Next step for whoever takes the card (`nextStep`), each up to 5,000, Markdown. `moveCardOnPageAction` passes them to `submitMoveCard`; `parseMoveInput` and `recordStageChange` already took them. The board's Move control has no handoff fields and its move sends none (handoffs are written from the card page). A refusal keeps all five texts (`MoveState.values`) and opens the disclosure; a text over its limit, or with control characters, is shown at its own field (`MoveState.fields`) with focus there and no sentence of its own; any other refusal is the existing sentence in the alert, with focus there. Without JavaScript the refusal's server render arrives with the disclosure open and the values filled. A success redirects as before (`?did=stage&v=N#card-status`) and the handoff is the last entry of the thread.

### The thread

The stage history section is gone: the card page shows the thread of `specs/features/threads.md` instead, read with `loadThreadPage` (`lib/threads/loaders.ts`). `getCard().history` stays, because `approverName`, `returnedNote` and `doneNote` read it.

### The board

A blocked card now shows its reason as one extra line under the title (`.ao-card-reason`): plain text, one line, cut with an ellipsis (`white-space: nowrap`), so it needs no hover and no script and adds exactly one line to the compact card; the whole text is in the page for a screen reader, with a hidden "Blocked because:" before it. Cards that are not blocked are unchanged. T6c adds the Blocking badge and the open-questions line (`.ao-card-waiting`: one line, ellipsis, muted `text-meta`, the whole text in the page) to a card that has them; see `specs/features/threads.md`.

### Tests

Unit: `lib/cards/panel-actions.test.ts` (each action's answer, redirects and refusals), `lib/cards/card-actions-page.test.ts` (`doneNote`, `safeHref`), `components/card/card-actions-view.test.tsx` (the panel by stage and role, links, the handoff fields), `lib/threads/thread-page.test.ts`, `components/card/thread-section.test.tsx`, `lib/threads/auth.test.ts`, `components/board/board-reason.test.tsx`, and for the Waiting on sheet and the board marks `components/card/card-actions-view.test.tsx` and `components/board/board-view.test.tsx`. Browser: `e2e/card-actions.spec.ts`, `e2e/thread.spec.ts` and the new tests at the end of `e2e/design.spec.ts` (`docs/tech/browser-tests.md`).

### Rights tests (task A5)

No mock: `tests/db/agent-rights.test.ts` holds the matrix with real agent members (every write, the refusals, archive and restore, approval, answers and withdrawals, the owner-only functions, reads, and a write through a real token); `tests/db/workflow-agent.test.ts`, `tests/db/decisions-agent.test.ts` and `tests/db/threads-removal-owner.test.ts` run against the real code; `tests/db/cards-race.test.ts` has an agent disabled or removed while its write waits for the lock; `lib/cards/rights.test.ts` is the truth table.

### Choices made while building

- The query parameters `did` and `v`, and every sentence above.
- Move is the board's disclosure, closed until opened (quiet, as in a row of controls), not an always-open select. Send for approval, Approve and Restore are solid buttons; Send back, Block, Archive and Edit links are quiet disclosures.
- A blocked card offers only Unblock: the data layer can replace the reason, the page does not offer it.
- Move is offered on a blocked card (the data layer allows it).
- The sentence for a writer who may not approve is shown only in Awaiting approval, where the buttons would be.
- A move refused because the card was archived meanwhile stays in the control on the card page (the card page is still there, unlike the board's card), saying so; the board still redirects to its own alert.
- The archive question reads "Archive card #7? It leaves the board and can no longer be changed. You can restore it from its page."
- The reason fields have a hint of the limit in their label and no `maxlength`; the server enforces it. A reason that is only spaces passes the browser's own `required` check and is refused by the server, at the field.
- Links answer in place instead of redirecting, like a criterion; their order and hints.
- Where Links and the thread sit (below the criteria, Links first).
- The board's Move control has no handoff fields: it stays compact, and a handoff is written from the card page.
- A write that changed nothing (for example blocking a card another tab already blocked) still redirects with its `did` and states the card's state, which is true.
- The Refining limit refusal and `stage-changed` use the board's sentences.
- The blocked reason on the board is one truncated line, shown to everyone who sees the board.
- The test owner has the Approver role only because a project's creator gets it; the browser tests remove it with SQL to test a writer who may not approve.

### Not here yet

Reordering of cards, assignments, and a diff in the thread of what an edit changed (it shows that a card changed and its version, not what).
