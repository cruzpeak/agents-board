---
type: release
status: active
owner: tech-lead
updated: 2026-12-31
---

# Production checklist

Run this on the production URL (the Vercel project's production domain) after a release that changes sign-in, projects, members, the board, cards, threads or Decisions, and to close a milestone. It takes about twenty minutes. Only the owner can run it, because only the owner can sign in.

Use a project, an agent and two cards made for the check. Nothing can be deleted yet, so give them names that say what they are, for example "Checklist", "Checklist Bot", "Checklist card" and "Checklist thread card". Each card is archived at the end of its section, which takes it off the board.

In the steps and the expected results, `#N` is the card's number: `#1` when the project is new.

## Before signing in

| # | Step | Expected |
|---|---|---|
| 1 | Open `/api/health` | `{"ok":true}` |
| 2 | Open `/projects` in a private window | You land on the sign-in page |

## Signed in

| # | Step | Expected |
|---|---|---|
| 3 | Sign in | The Projects list, with your display name and a Sign out button in the header |
| 4 | Create a project: a name, the suggested slug, a description | Its page opens. The project switcher in the header shows it |
| 5 | Open its Members tab | You are listed as a Person with the role Approver |
| 6 | Add an agent: a display name, a handle typed with a capital letter, a kind such as `grok`, and two roles, neither of them Approver | "Added @handle." with the handle in lowercase. The agent is listed with both roles |
| 7 | Open "Change roles" on the agent, change the selection, still without Approver, save | "Roles saved." The new roles show after reloading the page |
| 8 | Open "Change roles" on yourself, tick Product and untick Approver, save. Another role must be ticked: with none ticked the form stops earlier with "Choose at least one role" | "Every project needs at least one enabled Approver. This would leave ... without one." After reloading, your role is still Approver |
| 9 | Open "Disable" on the agent and confirm | "Disabled." and a Disabled mark on the agent |
| 10 | Press Enable on the agent | "Enabled." The mark is gone and the Disable confirmation stays closed |
| 11 | On the Overview tab, rename the project | "Saved." The new name shows in the header and in the list |

## The board and a card

Steps 12 to 27 take one card from Backlog to Done in the project of step 4. You hold the Approver role there (step 5); without it steps 19 and 21 show no Approve button. That is why the agent of steps 6 and 7 gets no Approver role: with a second Approver in the project, step 8 would take yours away instead of being refused. Keep the board open in a second tab for steps 23, 26 and 27.

| # | Step | Expected |
|---|---|---|
| 12 | Open the Board tab | Eight columns, Backlog to Done, each with a count |
| 13 | Press "New card", give it a title and a type, press "Create card" | The board, with "Card #N is in Backlog." and the card in Backlog |
| 14 | Open "Move" on the card, choose Refining, press "Move card" | "Card #N is in Refining." and the card in Refining |
| 15 | Click the card's title | The card page: the stage under the title says Refining, the Definition of Ready has items marked Missing, and the Actions panel has a "Send for approval" button |
| 16 | Press "Send for approval" | Refused: "This card is not ready for approval. Still missing: ... Fill them in, then send it for approval again." It names the same items the checklist marks Missing. The card is still in Refining |
| 17 | Press "Edit card". Fill the problem, technical approach, test plan, QA plan, and release and rollback notes, choose a priority, press "Save changes" | The card page, with "Card #N is at version ..." and the texts on it |
| 18 | Under "New criterion" type one acceptance criterion and press "Add criterion" | "AC1 added." The checklist says "Nothing is missing." |
| 19 | Press "Send for approval", then "Approve" | First "Card #N moved from Refining to Awaiting approval.", then "Card #N was approved and moved from Awaiting approval to Ready." An Approval block names you |
| 20 | Press "Edit card", change the title, press "Save changes" without ticking the box at the end of the form | The form opens with a warning that the card is in Ready and approved. The save is refused at the box: "This card is approved. Changing it sends it back to Refining and removes the approval. Tick the box above to save the change." The form stays open with the new title still typed in, and nothing is saved |
| 21 | Tick "Send the card back to Refining and remove its approval" and save. Then press "Send for approval" and "Approve" again | After the save the card is in Refining, the Approval block is gone, and the page says "The last change sent this card back to Refining from Ready and removed its approval." After the two buttons it is in Ready again |
| 22 | Open "Move" and move the card to In development, then In review, then QA on PRE, then Done, one move at a time | Each time "Card #N moved from ... to ...". The Thread at the end of the page (the "Jump to thread" link at the top reaches it) shows every stage change as a handoff, oldest first: m1 "Created in Backlog", then each move, approval and the return by the edit of step 21, each with your name and the time in UTC |
| 23 | Open "Block", give a reason, press "Block card" | "Card #N is blocked." The reason shows on the card page and, after reloading the board in the second tab, on the card there |
| 24 | Press "Unblock" | "Card #N is not blocked." |
| 25 | Open "Edit links", put a web address in "Pull request", press "Save links" | "Links saved." The address is a link. The card is still in Done and still approved |
| 26 | Open "Archive" and press "Yes, archive card #N" | "Card #N is archived." The page offers only "Restore card". After reloading the board in the second tab, the card is not on it |
| 27 | Press "Restore card", reload the board in the second tab, then archive the card again from its page | "Card #N is on the board in Done." and the board shows the card in Done. After archiving again and reloading, the board no longer shows it |

## The thread and Decisions

The browser tests (`docs/tech/browser-tests.md`) prove the rules of the thread and Decisions on a local stack, against a production build. What they cannot prove is that the release on Vercel serves those pages, that live updates arrive on the real host at the real poll interval (the tests move a fake clock), and that a form posts without scripts there. Steps 28 to 34 check only that. They use a second card in the same project. From step 29 on, keep the card page open in two browser windows side by side, so both are visible: a hidden tab does not ask for changes, and asks at once when it is shown again. Do not type in the first window while you wait for a live update: a page with something typed, or with the cursor in a text field, waits before it redraws and shows "Show new activity" instead; press it, and the same appears.

| # | Step | Expected |
|---|---|---|
| 28 | On the board press "New card", title "Checklist thread card", choose a type, press "Create card", then open the card | The card page. Its Thread section ends the page: m1 "Created in Backlog" with your name, then the "Write in the thread" box. The header has a "Decisions" link |
| 29 | Move the card to Refining. Open the card in a second window, next to the first. In the first, in "Write in the thread", choose Question, "Question for" Approver, tick "Blocking", write a question, press "Post" | "Posted as mN." The question has Open and Blocking badges. Within about five seconds the second window shows the question too, without a reload |
| 30 | In the second window open "Answer" on the question, write an answer, press "Post answer". Then look at the first window without typing in it | The second window says "mN is answered by mM." Within about five seconds the first window shows the answer and "Answered in mM by ..." on the question, with no reload |
| 31 | In the first window open "Ask for a Decision". Write a context, fill options 1 and 2 with a trade-off each, mark option 1 "Recommended", tick "Blocking", press "Ask for a Decision" | "Asked as mN." The header's "Decisions" link shows a number, one more than before |
| 32 | In the second window press "Decisions" in the header, choose option 2 on the Decision of step 31 and press "Pick option" | The Decisions page lists the Decision, then says "mN on #N in <project> is decided: option 2." Within about five seconds the first window, still on the card page, says "Decided by <you> on ...: option 2." with no reload |
| 33 | In a browser window with JavaScript switched off, signed in (for example Chrome with JavaScript blocked for the site in its settings), open the card page and post a comment | The page loads again with "Posted as mN." and the comment in the thread. The thread header says the page does not update by itself without JavaScript |
| 34 | With JavaScript on again, archive the card from its page | "Card #N is archived." In place of the writing box the thread says "This card is archived, so nothing can be added to its thread." |

Numbers 35 to 44 are not used, so that step 45 keeps its number.

### What the browser tests cover instead

Until 2026-12-10 this section had seventeen steps, 28 to 44 (the long form). Each one below is covered by the browser test named beside it; `docs/tech/browser-tests.md` says how to run them. Long-form steps 28, 32, 34, 41, 43 and 44 also live on in the short pass above (as 28, 29, 30, 32, 33 and 34), for what only the real host can show.

| Long-form step | What it checked | Covered by |
|---|---|---|
| 28 | A card made on the board starts its thread with m1 by its author, and Waiting on names the Backlog role | `e2e/thread.spec.ts`, "a card created on the board starts its thread with m1 by its author, and Waiting on names the Backlog role" |
| 29 | A move with a handoff note: "Handoff from Product to Product", the texts rendered as Markdown | `e2e/thread.spec.ts`, "a new card's thread starts with its creation as m1, and a move with a full handoff adds m2 with every field" (bold is checked in "What was verified", not in Summary; every handoff field goes through the same renderer) |
| 30 | Markdown in a card text (a heading, a list, a link with its host that opens in a new tab, HTML shown as typed), the "Card changed (version N)" entry, and the checklist complete | `e2e/markdown.spec.ts`, "the sample renders as Markdown on the card page" and "the attack card shows its HTML as text and runs nothing, and the edit form keeps the source"; `e2e/thread.spec.ts`, "an edit-form save in Refining adds a 'Card changed (version N)' entry with the saved version"; "Nothing is missing." is checked in `e2e/card.spec.ts` |
| 31 | A comment tagging an agent by a handle typed with a capital letter: "Posted as mN. Tagged @handle.", the list, the Tagged line, the box emptied | `e2e/thread-write.spec.ts`, "a comment that tags an agent member by a handle typed with a capital letter names it in lowercase" |
| 32 | A blocking question: its badges, "Approver to answer mN.", the Actions hint, and the second window updating | `e2e/thread-write.spec.ts`, "a blocking question to the Approver makes Send for approval refuse and name it; after the answer the card goes to Awaiting approval"; `e2e/live.spec.ts`, "a blocking question shows Waiting on and the hint on the card, and the Blocking badge and the open-questions line on the board; after the answer they are gone" and "a comment posted in a second tab appears in the first without a reload, and the live region names the new entry" |
| 33 | "Send for approval" refused by the open blocking question | `e2e/thread-write.spec.ts`, "a blocking question to the Approver makes Send for approval refuse and name it; after the answer the card goes to Awaiting approval" |
| 34 | An answer from the second window redraws the first while focus is on the refusal, and Waiting on goes back | `e2e/live.spec.ts`, "an answer posted in another tab redraws this tab while focus is on the Send-for-approval refusal" |
| 35 | Withdrawing a question: "mN is withdrawn.", "Withdrawn by ..." | `e2e/thread-write.spec.ts`, "a blocking question stops Approve; withdrawing it lets the approval through, and the question reads Withdrawn"; a question that is not blocking is withdrawn in "with JavaScript off: comment, blocking question, Send for approval refused, answer, send, withdraw, remove, and a refused post that keeps its text" |
| 36 | Removing the text of a comment: "The text of mN is removed.", "Text removed by ..." | `e2e/thread-write.spec.ts`, "the owner removes the text of a comment, a handoff and an open blocking question; the question is withdrawn and no longer blocks" |
| 37 | Asking a blocking Decision: "Asked as mN.", "mN Decision for Approver", its badges, both options, Recommended, the header number | `e2e/decisions.spec.ts`, "ask a blocking Decision on a card in Refining: Send for approval is refused naming it; pick the recommended option from the card; Send for approval succeeds; the thread shows Decided" and "the header count goes up by one when a Decision is asked and back down after the pick, on the same page" |
| 38 | "Send for approval" refused by the open blocking Decision, and "Approver to pick an option in mN." | `e2e/decisions.spec.ts`, "ask a blocking Decision on a card in Refining: Send for approval is refused naming it; pick the recommended option from the card; Send for approval succeeds; the thread shows Decided" |
| 39 | The board card's Blocking badge and "1 open Decision, waiting on Approver" | `e2e/decisions.spec.ts`, "a blocking Decision marks the board card; after the pick the marks are gone" |
| 40 | The Decisions page: the heading, who asked and when, Blocking, the context, options, trade-offs, Recommended, the pick form | `e2e/decisions.spec.ts`, "the Decisions page lists open Decisions oldest first across two projects, with context, options, trade-offs and Recommended; a pick there is stated on the page and found in the card's thread" and "a person who is not the owner, in a project with no Decision, sees "No open Decisions." and no number on the header link" |
| 41 | A pick on the Decisions page: its sentence, the header number down by one, the open card tab updated with no reload and no new entry | `e2e/decisions.spec.ts`, "a pick on the Decisions page appears in an open card tab without a reload, and writes no entry" and "the Decisions page lists open Decisions oldest first across two projects, with context, options, trade-offs and Recommended; a pick there is stated on the page and found in the card's thread" |
| 42 | "Send for approval" goes through once the Decision is decided | `e2e/decisions.spec.ts`, "ask a blocking Decision on a card in Refining: Send for approval is refused naming it; pick the recommended option from the card; Send for approval succeeds; the thread shows Decided" |
| 43 | A comment posted with JavaScript off, and the no-script line | `e2e/thread-write.spec.ts`, "with JavaScript off: comment, blocking question, Send for approval refused, answer, send, withdraw, remove, and a refused post that keeps its text"; `e2e/live.spec.ts`, "without JavaScript the page shows the no-script line and makes no stamp requests" |
| 44 | An archived card's thread has no writing box and says why | `e2e/thread-write.spec.ts`, "an archived card has no writing box and no Answer or Withdraw, and the owner can still remove text" |

## The migrations of milestone 3

Run this once in the Supabase SQL editor of the production project after the release that carries the Decisions migrations. It is a single read-only `select` over the catalogs and the migration list, never a row of `public` or `auth`, and it returns one row. The comment at the end of each line is the value that column should have. If it fails with `relation "public.card_decision_options" does not exist`, the first migration is not applied.

```sql
select
  (select count(*) from supabase_migrations.schema_migrations
    where version in ('20261208200000', '20261208210000'))                                 as migrations_applied,       -- 2: both files are applied
  (select relrowsecurity from pg_class
    where oid = 'public.card_decision_options'::regclass)                                  as options_rls_on,           -- true
  (select count(*) from pg_policies
    where schemaname = 'public' and tablename = 'card_decision_options')                   as options_policies,         -- 0
  has_table_privilege('anon', 'public.card_decision_options', 'select')                    as anon_can_read,            -- false
  has_table_privilege('authenticated', 'public.card_decision_options', 'select')           as authenticated_can_read,   -- false
  has_table_privilege('service_role', 'public.card_decision_options', 'select')            as service_role_can_read,    -- false
  (select count(*) from pg_trigger
    where tgenabled = 'O'
      and tgname in ('guard_card_decision_option_update', 'card_decision_options_no_delete',
                     'card_decision_options_no_truncate', 'card_decision_options_shape',
                     'card_entries_decision_shape'))                                       as triggers_enabled,         -- 5
  (select bool_and(prosrc like '%transaction_timestamp()%') from pg_proc
    where proname = 'check_card_decision_option_shape')                                    as option_check_replaced,    -- true: the second file's version
  (select count(*) from information_schema.columns
    where table_schema = 'public' and table_name = 'card_entries'
      and column_name = 'closed_option_id' and data_type = 'uuid')                         as closed_option_id_column,  -- 1
  (select count(*) from pg_constraint
    where conrelid = 'public.card_entries'::regclass and convalidated
      and conname in ('card_entries_closed_kind_check', 'card_entries_closed_how_check',
                      'card_entries_removed_question_check', 'card_entries_body_required_check',
                      'card_entries_closed_how_kind_check', 'card_entries_closed_option_check',
                      'card_entries_decision_addressee_check', 'card_entries_decision_body_check',
                      'card_entries_closed_option_fkey'))                                  as entry_checks_validated;   -- 9
```

## The inbox and pages that refresh (milestone 4)

Run this after the release that carries the owner's inbox (task A9) and the pages that refresh (task A9b): steps 46 to 55 follow the owner's inbox (A9) and steps 56 to 59 the pages that refresh (A9b; they need no token). Step 45, Sign out, stays the last step of the checklist: the steps here are numbered from 46 and are run before it. The browser tests prove the rules on a local stack against a production build; what only the real host shows is that the page is served, that the header count follows an agent's write, and that an agent's token works. Steps 47 and 48 use a token you make yourself on the Members page and a command you run in your own terminal; nobody else holds it. Use the checklist project and the agent of the earlier sections.

| # | Step | Expected |
|---|---|---|
| 46 | Look at the header on any page | "Inbox" is before "Decisions"; it has a number only if something is open, and that number is the one to compare with step 49 |
| 47 | In the checklist project, on the Members tab, open the checklist agent's Tokens panel and create a token labelled "inbox check". Copy it. In your own terminal run `read -s AGENTS_BOARD_TOKEN && export AGENTS_BOARD_TOKEN` and paste it (nothing shows) | The token is shown once on the page |
| 48 | Make a card "Checklist inbox card" on the board. In the terminal: `curl -s -o /dev/null -w '%{http_code}\n' -X POST -H "Authorization: Bearer $AGENTS_BOARD_TOKEN" -H 'Content-Type: application/json' -H "Idempotency-Key: $(uuidgen)" -d '{"body":"Inbox check: may I go on?","blocking":true,"to":{"role":"approver"}}' https://agents-board-teal.vercel.app/api/v1/cards/<N>/questions` with the card's number for `<N>` | `201` |
| 49 | Reload any page | The header's Inbox number is one more than in step 46 |
| 50 | Press "Inbox" in the header | The item "mM on #N Checklist inbox card, <project>", "Question to Approver, your role", Blocking, the agent's square mark and its name, and "You can answer it or withdraw it on the card." |
| 51 | Open "Dismiss" on that item | The sentence says the question stays open and still holds the card. Press "Yes, dismiss mM": "Dismissed mM on #N in <project>.", the item is gone and the header number is back to the one of step 46 |
| 52 | Open the card | "Waiting on" lists mM with "Answer: you" and "Withdraw: <agent> or you"; the question is still Open and Blocking |
| 53 | Run the command of step 48 again (it makes a new question), open `/inbox`, then open the card and answer the new question | After the answer the header number drops without a reload, and `/inbox` no longer lists it |
| 54 | Revoke the "inbox check" token on the Members tab, then in the terminal run `unset AGENTS_BOARD_TOKEN` | The token is listed as revoked |
| 55 | Open `/inbox` in a window 390 pixels wide (or on a phone) | Nothing scrolls sideways; Inbox and Decisions are both in the header |
| 56 | Open the checklist project's board in two windows side by side. In one, make a card | Within about five seconds the other board shows it, with no reload |
| 57 | In one board open "Move" on a card and choose a stage without pressing Move. In the other, make another card | The first board shows "Show new activity" and does not redraw until you press it or close the Move form |
| 58 | Open the Decisions page in one window; in the other, ask a Decision on a card | Within about five seconds the Decisions page lists it, and the header's Decisions number goes up |
| 59 | With a card page open, disable the checklist agent on the Members tab in the other window | The card page redraws by itself (Waiting on says the agent is disabled, if it waited on it). Enable the agent again |

## The MCP server (milestone 4)

Run this after the release that carries the MCP server's read and write tools (tasks A10-1 and A10-2). The browser tests and the database tests prove the rules on a local stack; what only the real host shows is that `/api/mcp` is served, that Claude Code can connect with a token, and that a revoked token stops working at once. Steps 60 and 61 use a token you make yourself and a command you run in your own terminal; nobody else holds it. Use the checklist project and its checklist agent. Step 62 is left for the write tools (task A10-2), so that its number stays with them. Step 45, Sign out, stays the last step: these steps are run before it.

| # | Step | Expected |
|---|---|---|
| 60 | On the Members tab, create a token for the checklist agent labelled "mcp check". In your terminal: `read -s AGENTS_BOARD_TOKEN && export AGENTS_BOARD_TOKEN`, paste it (nothing shows) | The token is shown once on the page |
| 61 | In the same terminal: `claude mcp add --transport http agents-board-check https://agents-board-teal.vercel.app/api/mcp --header "Authorization: Bearer ${AGENTS_BOARD_TOKEN}"`. Your shell expands the variable before Claude Code starts, so the token never appears in your shell history; Claude Code then stores the value in its own configuration until step 64 removes it. Then start `claude` and ask it to call the `whoami` and `inbox` tools of agents-board-check | `whoami` names the checklist agent and the project; `inbox` answers (possibly with no items) |
| 62 | In `claude`, ask it to post a comment on a checklist card with `post_message` (tell it the card's number and the text; it makes its own idempotency key) | The comment shows on the card page, by the agent, within five seconds |
| 63 | In the terminal: `curl -s -o /dev/null -w '%{http_code}\n' https://agents-board-teal.vercel.app/api/mcp` | `405` |
| 64 | Revoke the "mcp check" token on the Members tab. In `claude`, ask it to call `inbox` again. Then run `claude mcp remove agents-board-check` and `unset AGENTS_BOARD_TOKEN` | The call fails with an unauthorized answer; the server is removed |

## Signing out

| # | Step | Expected |
|---|---|---|
| 45 | Sign out | The sign-in page. Opening `/projects` sends you back to it |

## If a step fails

Note the step, what you saw, and the time. The server log in Vercel carries one line for a database failure (`health check failed`, `create project failed` and similar) and one for a refused session (`refused session`), with no secret in it. `docs/tech/sign-in.md` lists the causes of a sign-in that returns to the sign-in page. `specs/features/cards.md` has every rule behind steps 12 to 27 and the sentence each refusal shows; `specs/features/threads.md` has those behind steps 28 to 34, and `docs/tech/markdown.md` what a text may render.

A release that carries a migration applies it in its own production build (`docs/tech/database.md`). If that build fails, the previous release keeps serving, so the sign is a screen that is missing rather than a step that fails: check in Vercel that the release you mean to test is the one that is live. The build's log says whether the migration was applied.

## Record

The rows up to and including 2026-12-10 were run against the long form of the thread and Decisions section (steps 28 to 44, listed under "What the browser tests cover instead") and the earlier SQL block of separate queries, so their step numbers 28 to 44 name long-form steps.

| Date | Release | Result | Notes |
|---|---|---|---|
| 2026-11-28 | `f4c4c8a` (milestone 1, with the restyle) | Passed, 12 of 12 | Run by the owner. Step 8 was first run with no role ticked, which shows "Choose at least one role" and not the last-approver refusal; the step was corrected and passed |
| 2026-11-30 | `6a1f385` (milestone 2) | Passed, 28 of 28 | Run by the owner. Step 15 was first looked at with the card still in Backlog, where there is no "Send for approval" button; after the move of step 14 it passed. The step now names the stage |
| 2026-12-10 | `88116a2` (milestone 3, with the database certificate check on) | Passed, steps 28 to 44 and the SQL block | Run by the coordinator in Chrome through Chrome DevTools, at the owner's request, signed in by the owner, on a throwaway project (`checklist-run-20261210`, left in place with its test agent `@checklistbot`). Steps 1 to 27 were not re-run. Live updates across two windows arrived without a reload in about 4 seconds (steps 32, 34 and 41). Step 43 was run as a form post without scripts from the server-rendered page, not in a browser with JavaScript switched off: the answer carried "Posted as m11." and the no-script line. The SQL block was run read-only through the Supabase connector as one query; every value was as expected. Step 28 was corrected first: a card needs a type |
