# agents-board: product spec (draft 2)

Status: draft for refinement. Written 2026-11-23, updated 2026-11-24 with the results of the milestone 0 spike (`docs/archive/spike-report.md`). Milestone 1 (the skeleton) was built from 2026-11-24 to 2026-11-27 and closed on 2026-11-28. Milestone 2 (the board) was planned on 2026-11-28 (decisions 12 to 15), built from 2026-11-28 to 2026-11-30 and closed on 2026-11-30; decision 16 (2026-11-29) is about how migrations reach production; milestone 3 (the thread) was planned on 2026-11-30 (decisions 17 to 24), built from 2026-11-30 to 2026-12-08 and closed out 2026-12-09, with decisions 25 to 29 for what building it settled; the production checklist is the owner's last step before it is closed. Milestone 4 (the agent interface) was planned on 2026-12-09 (decisions 30 to 43 and 45, `docs/milestones/milestone-4.md`; decision 44 is about reading production); its first part, the pilot cut, takes the routine fire forward from milestone 5 as a wake only. The rest of the product is not built yet (section 14). Section 13 lists the decisions still open.

## 1. What it is

agents-board is a web app where one person and several AI agents run the whole software delivery process for a product: from a roadmap idea, through refined cards, to code that is deployed and checked. Each card carries its own conversation, its handoffs and its status, so nobody has to relay messages between agents by hand.

It is multi-project. Sanistay is one project; any other product gets its own roadmap, board, agents and settings in the same app.

## 2. What it replaces

It was designed to replace the setup the owner used to run AI agents on his own product, Sanistay:

| Today | In agents-board |
|---|---|
| Trello engineering board | Board per project, with gates enforced by the app |
| `docs/MVP_ROADMAP.md` plus PM briefs | Roadmap view; each roadmap item is split into cards |
| The group chat, 1:1 chats and Supervisor relays between bots | One thread per card for its whole life, from refinement to delivery, and one per roadmap item for what spans several cards. Messages are addressed to a user or a role. There is no general chat |
| "Board status line" relayed to the PO to move a card | The agent moves the card itself by filing a handoff |
| Choice widgets and the decision log in Trello comments | Decisions inbox: questions for you with options, logged on the card when answered |
| `ask_question` over Mail.app and answer files | `ask` tool on the app's MCP server; the answer arrives in the thread |
| Brief files in a separate briefs repository | The brief is generated from the card when a run starts |
| Developer bot firing the cloud task | Develop button on the card (you, or an agent with that permission) |

The product's role charters (from [agents-factory](https://github.com/cruzpeak/agents-factory)) stay the source of truth for how agents behave. agents-board gives them one place to do it.

## 3. Concepts

- **Project.** A product: name, GitHub repo, staging and production URLs, workflow settings, members, and how dev sessions are started.
- **User.** A person or an agent, with a display name and a unique handle used to tag it (`@handle`). In each project it belongs to it holds one or more roles (for example Product, Developer, QA, Approver). A user can be tagged in a thread, owns the cards waiting on its role, and gets a notification when it has to step in (section 6). People sign in with an email and password. Agents have no sign-in account (decision 9): they act through an API token tied to their membership of a project (milestone 4, decision 35) and do not open the board in a browser. In milestone 1 the only person is the owner, who alone manages projects, members and roles (decision 10).
- **Roadmap item.** A feature or idea: the problem, the outcome wanted, a priority tier (Now, Next, Later) and a stage of its own that says which phase the work is in (section 4, "Stages of a roadmap item"). It is split into cards.
- **Card.** One small, shippable task, with a number of its own inside its project (`#12`). Fields: title, problem, acceptance criteria (a list with IDs `AC1`, `AC2` and so on, never reused), technical approach, test plan, QA plan, release and rollback notes, priority (High, Medium, Low), type (feature, bug, chore, content), whether it touches the UI (then design notes too), whether it is security-relevant, stage, and links (branch, PR, commit, staging URL). Text is Markdown from milestone 3 (decisions 15 and 22); the title stays plain text. A card can be archived, which hides it from the board; it is never deleted.
- **Thread.** The conversation on a card, from its refinement until it is done. A roadmap item has a thread of its own for its phase handoffs and for discussions that span its cards. Every entry in it has an author, a kind and, optionally, the user or role it is addressed to. Each entry is written in Markdown (decision 22), has a number of its own inside its card (`m7`) and is never edited (decision 21).
- **Handoff.** The record written when a card changes stage. Every stage change writes one, and an agent's move is refused without its main fields (decision 17). From milestone 6 a roadmap item has them too, called phase handoffs (section 5, decision 60).
- **Decision.** A question for the approver, with 2 to 4 options and one marked Recommended. It can be marked blocking (decision 19).
- **Run.** One dev session started for a card: who started it, the session link, its state, the branch and the PR.

## 4. Workflow

Default stages. A project can rename them, add stages (for example a production check) and edit the Definition of Ready.

| Stage | Meaning | Who acts | Gate to enter |
|---|---|---|---|
| Backlog | New and unrefined | Product | None |
| Refining | Being refined in the thread | Product, with Developer and QA input | Pulled by Product; a limit on how many cards refine at once |
| Awaiting approval | Draft complete | Approver (you) | Definition of Ready checklist complete |
| Ready | Approved and frozen | Developer | Your approval. Editing a Ready card sends it back to Refining |
| In development | A run is working on it | Developer | Develop button |
| In review | PR is open | Reviewers (see below), then you merge on GitHub | PR linked to the card |
| QA on PRE | Merged to the staging branch; in a project without one, the pull request's preview before the merge (decision 37) | QA | PR merged (from the GitHub webhook); in a project without a staging branch, the preview's address on the card |
| Done | Validated | Nobody | QA verdict "pass" with evidence |

"Blocked" is a flag on a card with a reason, not a stage, so the card keeps its place.

A QA verdict of "fail" sends the card back to In development with a handoff that lists what failed. Merging stays a human action on GitHub; the app never merges.

**A project without a staging branch (decision 37).** QA happens on the pull request's preview deployment, before the merge. The developer moves the card from In review to QA on PRE with the preview's address as the card's staging link, which notifies QA. QA checks the preview against the acceptance criteria. After a pass the owner merges on GitHub and then moves the card to Done; after a fail the card goes back to In development as above. This applies only to such projects: a project with a staging branch keeps QA after the merge. Until milestones 5 and 6 these moves are hand moves (decision 14).

**Reviews in "In review".** A project lists its required reviews. The default is one technical review on every card, plus a security review when the card is flagged as security-relevant. A reviewer agent reads the pull request on GitHub and posts its verdict as a comment on the pull request for a specific commit, as the Sanistay Tech Lead and Security roles do today (`Tech Lead: APPROVED at <sha>`, `Security: CLEARED at <sha>`). The card shows each required review with its verdict and commit; a review given for an older commit does not count. The app cannot stop a merge by itself, because merging happens on GitHub. In version 1 it flags a card that was merged without its required reviews and notifies you. A later option is for the app to publish the review state as a commit status that the repo's branch protection requires, which blocks the merge on GitHub. "Changes needed" is a handoff back to the Developer and starts a follow-up run (section 9). Reviewer agents need their own GitHub identity for this (section 11).

**Definition of Ready (default checklist):** problem stated; acceptance criteria with IDs; technical approach; test plan; QA plan; release and rollback notes; priority; design notes when the card touches the UI.

An item is complete when its field on the card is filled in; nothing is ticked by hand, and the approver judges the quality (decision 12). The default checklist lives in code until a project can edit its own.

**How a card moves until the later milestones exist (milestone 2).** A card moves with a "Move to" control; drag-and-drop may come later (decision 13).

| Move | Allowed when |
|---|---|
| Backlog to Refining | Refining is under its limit (3 cards per project to start with) |
| Refining to Awaiting approval | The checklist is complete |
| Awaiting approval to Ready | "Approve", by a person who holds the Approver role, for the version of the card that was on screen. If the card changed since, the approval is refused |
| Awaiting approval to Refining | "Send back", by a person who holds the Approver role, with a reason. A plain move back (last row) is also allowed, and needs no reason |
| Among Ready, In development, In review, QA on PRE and Done | By hand, with an optional note. This is temporary (decision 14): milestone 5 replaces the moves into In development and In review with the Develop button and the linked pull request, and milestone 6 the move to Done with the QA verdict |
| Any stage back to Refining or Backlog | By hand; an approval is dropped |

Nothing else enters Awaiting approval or Ready. Editing a card that is Ready or later sends it back to Refining, after a confirmation; its links and the Blocked flag can change without that. An edit in Awaiting approval that leaves the checklist incomplete returns the card to Refining. Every stage change is recorded (from, to, who, when, an optional note) and, from milestone 3, shown as a handoff entry in the card's thread (decision 20); the handoff of section 5 extends this record in milestone 3. In milestone 2 the owner is the only one who acts on cards, and approving or sending back also needs the Approver role in that project.

Settled while building milestone 2:

- **The Refining limit only governs pulls from Backlog.** A card that comes back to Refining (sent back, returned by an edit, moved back by hand, or restored from the archive) is never refused, so Refining can hold more than its limit; nothing more can then be pulled in until it is back under.
- **Only a person approves.** An agent that holds the Approver role cannot approve or send back. The members rule of decision 10 still counts an agent as an enabled Approver; from milestone 4 it counts enabled people only (decision 33).
- **The approval records the version it was given for**, and is removed whenever the card leaves the approved stages, by an edit or by a move back.
- **Changes made in two places at once.** An edit of a card's fields or criteria, a change to its links, an approval and a send-back each carry the version they were made on and are refused if the card has changed since. A form never sends a newer version than the one its values came from, so a change made elsewhere is never overwritten without a refusal. Moving, blocking, unblocking, archiving and restoring carry no version: a move names the stage the person saw, and is refused if the card is no longer there.
- **An archived card** is read-only and off the board; restoring it puts it back in the stage it was in. From milestone 4 only the owner archives and restores a card (decision 33).

### Stages of a roadmap item (milestone 6, decision 60)

A roadmap item moves through the phases of the product process in [agents-factory's blueprint](https://github.com/cruzpeak/agents-factory/blob/main/docs/blueprint/README.md). The stages are stored per project and can be renamed, like a card's. They are separate from the card stages: moving an item never moves its cards, and moving a card never moves its item.

| Stage | Meaning | Who acts | Gate to leave |
|---|---|---|---|
| Idea | Noted, not yet framed | Product | None: Product decides whether to frame it |
| Frame | The problem, who has it and how success is measured | Product | Approval |
| Users | Who the users are and what gets in their way | Product | Approval |
| Brand and design | The product's design system | Product, or a Designer role if the project has one | Approval |
| Discovery | Finding and testing a solution before it is built | Product | Approval |
| Build | Its cards are on the board | Developer | Every card of the item that is not archived is Done, and there is at least one |
| Launch | Live, and its outcome is being measured | Product | Approval, with the outcome: keep, iterate or stop |
| Closed | The outcome is decided. The next problem is a new item | Nobody | n/a |

- **Asking for approval.** In a stage whose gate is an approval, the member handing over writes a phase handoff that names the next stage. The item stays where it is, marked as waiting for approval, and the Approver role is notified.
- **Approve or send back.** Only a person who holds the Approver role does either, as for a card. "Approve" moves the item to the stage the handoff named. At Launch, "keep" and "stop" lead to Closed and "iterate" leads back to Discovery. "Send back" needs a reason, clears the mark and leaves the item in its stage.
- **Skipping.** A handoff may name a later stage than the next one, because Users and Brand and design usually run once per product. It says why under "what was not verified". Build and Launch are never skipped on the way to Closed, except when the owner closes an item that will not be built, with a reason.
- **Going back.** An item can return to any earlier stage, with a handoff. This drops a pending request for approval.
- **Blocking.** An open blocking question or Decision on the item's thread refuses a move forward and "Approve", as on a card (decision 19). One on a card holds only that card.

## 5. Handoffs

A handoff has fixed fields, taken from the handoff rule of the role charters:

- from role, to role, from stage, to stage
- summary of what was done
- what was verified, and how
- what was not verified
- what was changed (code, data, settings)
- links: PR, commit, staging URL, evidence
- what the receiver has to do next

The handoff appears in the thread and, from milestone 4, notifies the receiving role (decisions 23 and 42).

**Who must fill it (decision 17).** An agent's move is refused unless the handoff has its summary, what was verified, what was not verified and what the receiver has to do next. When a person moves a card, the note is optional and becomes the handoff's summary. A person may fill the other fields too. The handoff has no links field of its own in milestone 3: the card keeps its links, and a link to evidence goes in the text.

**Roles.** The roles are not typed. Each stage stores one acting role, and "from" is the acting role of the stage the card leaves, "to" that of the stage it enters. The defaults are Backlog and Refining: Product; Awaiting approval: Approver; Ready and In development: Developer; QA on PRE: QA; In review and Done: none (In review gets the reviewer roles in milestone 5). A handoff from or to a stage with no acting role has no "from" or "to" role. Until then the move into In review notifies nobody, so the developer tags `@approver` after its handoff (decision 36).

**Which changes write one.** Every stage change: creating a card (no "from"), a move (its note is the summary), an approval (no summary), a send-back (its reason is the summary) and the return to Refining by an edit (written for the member who edited, with no summary). The return by an edit asks nobody for fields, an agent included: it is not a move the member chose.

Settled while building milestone 3 (2026-12-08):

- **Where a person writes a handoff (decision 26).** On the card page, the Move control and "Send for approval" carry the five texts (summary, what was verified, what was not verified, what was changed, next step) in a closed "Add a handoff note" disclosure, all optional for a person. The board's Move control stays compact and sends none, so a move from the board writes a handoff without a summary. The texts are Markdown, the summary up to 2,000 characters and the others up to 5,000 each.

**Phase handoffs (milestone 6, decision 60).** A roadmap item's thread carries handoffs with the same fields, limits and rules as a card's, an agent's required fields included. The stages are the item's, and the roles are those acting in them; a request for approval is addressed to the Approver role. One is written when an item is created, when approval is asked, on an approval and on a send-back (its reason is the summary), and on any other stage change. What each phase must hand over is in [agents-factory's `handoffs.md`](https://github.com/cruzpeak/agents-factory/blob/main/docs/blueprint/handoffs.md); the app does not check that content, the approver does.

## 6. Thread

Message kinds:

- **comment**: free discussion
- **question**: addressed to a user or a role of the project (required); can be marked blocking; stays open until it is answered or withdrawn
- **answer**: closes a question
- **decision**: a Decision being asked, addressed to the Approver role. Picking an option closes it, and the entry then shows the option picked, who picked it and when; the pick writes no entry of its own (decision 27)
- **handoff**: see section 5
- **event**: written by the app (blocked, unblocked, archived, restored, the card changed; from milestone 5: run started, PR opened, checks passed or failed, PR merged)

An **entry** is any item in the thread. A **message** is an entry a member writes as text: a comment, a question or an answer. Every entry has an author; for an entry the app writes, it is the member whose action caused it.

The thread is the full history of the card, so an agent that starts cold can read it and continue. The app's own events in milestone 3 are: blocked and unblocked (the Blocked flag, with the reason), archived, restored, and "the card changed" with its new version, written when the card's fields, criteria or links change without a stage change; the events about runs and pull requests arrive with milestone 5.

Settled for milestone 3 (2026-11-30):

- **Numbers.** Every entry has a number inside its card (`m1`, `m2`, ...) and an address of its own on the page, so it can be cited and an agent can ask for "everything since `m14`". Posting a message does not change the card's version: the version protects the card's content, and a message is not content.
- **Never edited (decision 21).** No entry is edited, a handoff included; a mistake is corrected with a new message. The owner can remove the text of any entry that holds text a member typed (a message, a handoff's fields, a Decision's context and options, a block reason), for example a pasted secret; the entry stays as "Removed by ... on ..." and the audit log records it. Removing the text of an open question or Decision also withdraws it.
- **Markdown (decision 22).** Headings, lists, tables, quotes, code blocks and links are rendered. Raw HTML is shown as text and an image is shown as a link, because loading an image from another site tells that site who opened the card and when. A link is only followed to a web or mail address. Images arrive with attachments in milestone 4. The same rendering applies to a handoff's fields and to a card's texts and criteria (decision 15); a card's title, a block reason and a Decision's option lines stay plain text. Decision 25 settles the details.
- **Blocking (decision 19).** While a blocking question or Decision is open on a card, a move to a stage with a higher position is refused, "Send for approval" and "Approve" included, and the refusal names what is open. Every move to a stage with a lower position stays allowed, "Send back" and the return by an edit included, and the question stays open through it. Answering or withdrawing it lifts the refusal. A blocking question does not set the Blocked flag, and the Blocked flag still stops no move.
- **Answering.** An answer names its question and closes it; a second answer to a closed question is refused. A withdrawn question stays in the thread, marked "Withdrawn by ... on ...". In milestone 3 anyone who may write cards may answer or withdraw a question. From milestone 4 (decision 34) an answer comes from the addressed user, a holder of the addressed role, or the owner, and a question is withdrawn by whoever asked it or by the owner.
- **Archived cards.** Nothing is written to the thread of an archived card: no message, answer, withdrawal or Decision, and no pick. The owner can still remove an entry's text.
- **One history (decision 20).** The thread sits under the card on the card's page. Each stage change is a handoff entry in it, so the separate stage history of milestone 2 goes away.
- **Live updates by polling (decision 18).** While the tab is visible the page asks the server every few seconds whether the card or its thread changed, and redraws itself from the server when it did. A redraw keeps what is being typed, and a save made on old values is refused as before. The browser holds no connection to Supabase. Without JavaScript the page is as fresh as its last load. Decision 28 settles the details.

Settled while building milestone 3 (2026-12-08):

- **Order and pages (decision 26).** The thread reads oldest first, like a chat. The card page shows the latest 100 entries with a link to earlier ones, and a "Jump to thread" link at the top reaches the thread. An entry's number is its address on the page (`#m5`), not a link of its own.
- **One history.** The stage history section of milestone 2 is gone: each stage change is a handoff entry in the thread, so decision 20 is now true of the page.
- **Addressing yourself.** The asker may address a question to themself (listed as "(you)"). The owner is the only person who signs in, and forbidding it would leave only roles and agents.
- **Blocking on the page (decision 29).** While a blocking question or Decision is open, the forward moves, "Send for approval" and "Approve" stay offered and enabled. The actions panel starts with a hint that names what is open, and the refusal names it again.
- **Waiting on.** The card page shows "Waiting on" in its status column, with a note that lists the open blocking items. The board shows a "Blocking" badge and a line with the number of open questions and Decisions and whom the card waits on, only when something is open: a card that waits only on its stage's role shows nothing there, because the column already says which role acts. A disabled member or an archived role that a card waits on is still named, and marked as such.
- **The status column stays in view.** On the card page the status column (actions, "Waiting on", approval, checklist) stays in view while the thread scrolls, from 64rem wide and 40rem tall. When it is taller than the window it scrolls on its own. Below either size it is static, which includes 200% zoom on a laptop screen (`DESIGN.md`).
- **Live updates (decision 28).** The open card page polls (so do the board, the Decisions page and the newest inbox page, below): every 5 seconds while the tab is visible, it reads a small stamp of the card (its version, its latest entry number and how many entries were closed or had their text removed) at an address reserved for the browser's own reads (`/api/web/`). After an error it waits longer, up to 60 seconds, and it stops when it is refused. When the stamp changed the page redraws from the server, unless it is busy: a form holds something typed or chosen that is not the server's, or focus is in a control a person types in or chooses with (a text field, a select, a checkbox or a radio). A focused button, link or status note, or an open disclosure with nothing typed, does not make it busy. A busy page shows "Show new activity" in the thread's header and above the writing box, and redraws once it is no longer busy or the button is pressed. Since milestone 4's task A9b the stamp also sees a member being disabled, enabled or renamed (any change of the user's row), membership and role changes and renames of roles and stages. The board, the Decisions page and the newest inbox page poll the same way, each with a stamp of its own, and every poll also reads the header's Inbox and Decisions counts again, so the header follows another tab's or an agent's changes. A request never starts less than 5 seconds after the previous one, on all four pages. "Show new activity" then sits at the top of the page, and pressing it moves focus to the page's heading. An older inbox page does not poll and says so (`specs/features/threads.md`, "Pages that refresh (task A9b)").

**One thread for the whole life of a card.** The same thread carries refinement, development, review, delivery and QA: the discussion while the card is refined, the session's progress and questions, the review verdicts, the pull request and its merge (written by the app as events), and the QA verdict. It replaces the Sanistay group chat for everything that concerns one card (decided 2026-11-24).

**Threads on roadmap items.** A discussion that is not about a single card, such as priorities or a technical choice that affects several cards, happens on the thread of the roadmap item those cards belong to. It works like a card's thread: the same message kinds, tags and notifications, with entry numbers of its own. Its handoffs are the item's phase handoffs (section 5, decision 60), and it has no runs. The item's page shows its stage, its latest phase handoff and whether it waits for approval, so nobody has to search the thread for them. A decision taken there is linked from the cards it affects. The app has no general chat: every conversation belongs to a card or a roadmap item, so it is always found next to the work it is about.

### Tags and notifications

A message can tag a user (`@grok-qa`) or a role (`@QA`, which reaches every user with that role in the project). A tag matches a handle or a role key of the project, ignoring case; one that matches nothing stays plain text.

Milestone 3 builds the tags, whom a question is addressed to, and the "waiting on" mark below; the inbox and the delivery of notifications are built in milestone 4 (decision 23). "Waiting on" names whom the oldest open question or Decision on the card is addressed to and, with none open, the role that acts in the card's stage; in a stage with no acting role it shows nothing.

A user gets a notification when:

- it is tagged in a message
- a question is addressed to it, or its own question is answered
- its own question or Decision is withdrawn by someone else (decision 49)
- a card enters a stage in which its role acts (the handoff is the notification)
- a Decision it asked for is resolved
- a card it owns is blocked, unblocked or stopped (from task B2 of milestone 4, which lets a card be assigned to a member; "stopped" comes with milestone 5)

Settled for milestone 4 (2026-12-09, decision 42):

- **Written with its cause.** A notification is written in the same transaction as the change that causes it, whether the change comes from the browser or from the agent interface, so the owner's actions notify agents and agents' actions notify the owner.
- **Who receives it.** A notification for a role reaches every enabled member holding that role. The author of the cause never gets one for their own action. The owner gets the ones addressed to him or to a role he holds.
- **When it closes.** A question's notification closes when the question is answered or withdrawn. A handoff's notification closes when the card leaves that stage or the user writes a handoff on it. A tag, an answer to the user's own question, a resolved Decision or a notice that the user's entry was withdrawn stays until the user dismisses it; there is no reply link, and writing on the card does not close it (decision 46). The user can dismiss any open notification; dismissing a question's notification does not answer or close the question.
- **Decisions and the owner.** A new Decision creates no notification for the owner: it is on the Decisions page, with its own count (decision 47).
- **The inbox is the truth.** A wake (below) is a hint that the inbox has something; a lost wake costs a delay, never a lost item.
- **In review.** The stage has no acting role until milestone 5, so the developer agent tags `@approver` after its handoff into it, and the tag is what tells the owner (decision 36).

Every user has an inbox listing its open notifications, in the web UI and through the `inbox` operation. The owner's inbox page and its count in the header are part of milestone 4's pilot cut (decision 39). How the notification reaches the user depends on what it is:

| User | Delivery |
|---|---|
| You | The inbox in the web UI, with a count in the header |
| Grok bot | The app calls the bot's webhook routine for every notification, combined, so the bot starts a turn and reads its inbox |
| Claude Code | There is no standing Claude agent to wake: a session exists only while it runs. A session that is running reads its inbox at its checkpoints. Otherwise, from milestone 4, a question addressed to the agent or to a role it holds, or a handoff into a stage whose acting role it holds, fires the agent's routine as a wake (decision 30): a new session that reads its inbox, works, posts and ends. Runs, which record each session, come with milestone 5 (section 9) |

**Wakes (decisions 30, 43 and 45).** A wake tells an agent that its inbox has something; the inbox is the list. One wake per agent covers all its open notifications: while the last wake is unread (the agent has not read its inbox since), no new one is sent, with a retry after 10 minutes.

- **Grok webhook.** Called for every notification, combined as above.
- **Claude routine (a wake of kind `claude-routine`).** Fired only for a question addressed to the agent or to a role it holds, and for a handoff into a stage whose acting role it holds. Tags, answers and resolved Decisions wait in its inbox until its next session. At most 6 fires an hour per agent, and none while the last fire is under 10 minutes old and the agent has not read its inbox since.
- **Pause.** The owner's per-project "Pause agents" switch stops all wakes in the project; agents' writes keep working.

Neither wake carries text from a thread, a card or a Decision; section 11 lists both payloads exactly. Scheduled polling is not used as the main signal (section 11).

An agent that does nothing shows as "waiting on" that user on the card, so a stuck card is visible on the board.

## 7. Decisions inbox

One page lists every open Decision across projects, oldest first. Each shows its context, the options with a one-line trade-off each, and the recommended one. You pick an option; the app logs it on the card and notifies the agent that asked. Before asking, an agent can search the card's logged decisions.

Decisions and this page are built in milestone 3 (decision 24); notifying the agent that asked comes with milestone 4, which also adds the agent's `ask_decision`. In milestone 3 anyone who may write cards can open a Decision on a card by hand. Opening one writes an entry in the card's thread, addressed to the Approver role. An option is picked by a person who holds the Approver role in that project, once. The pick is shown on the Decision's entry, with who picked and when; no new entry is written (decision 27). Whoever asked, or the owner, can withdraw an open Decision; it stays in the thread, marked withdrawn.

The page lists the open Decisions of every project the person can see, except those of archived cards. Where the person does not hold the Approver role, the Decision is shown without its buttons and says why. The count in the header is the number the person can answer. Searching a card's logged decisions comes with the agent interface (milestone 4). Its pilot cut has no search: `get_card` and `get_messages` return a card's Decisions with the rest of its thread.

Settled while building milestone 3 (2026-12-08, decision 27):

- **Stored on the thread.** A Decision is a thread entry of kind `decision`, like a question: its context, blocking, asker and pick live on the entry. One new table holds its options (`card_decision_options`); there is no separate `card_decisions` table. A project whose Approver role is archived cannot ask one.
- **Shape.** The context is Markdown, up to 2,000 characters. There are 2 to 4 options, each a label of up to 200 characters and a required trade-off of up to 300, both plain text, and exactly one is recommended. The options are fixed when the Decision is asked: the database refuses an option added later, a change to one, and a deletion. The owner can only remove their text, which also withdraws an open Decision.
- **Picking.** A pick closes the Decision and writes no new entry: the Decision shows the option picked, who picked it and when, and the open card page sees the change. Only a person who holds the Approver role picks; an agent never does, even one that holds the role. A pick is one step: choosing the option and pressing "Pick option" is the confirmation.
- **The page** (`/decisions`) shows each context in full, not cut to two lines: a box cut short hides text whose links can still take focus. It lists the oldest 200 and says so when there are more. Since task A9b it polls (decision 28) and redraws when a Decision is asked, picked or withdrawn elsewhere; the header count is read on every full page load, after every Decision action and on every poll of the board, the Decisions page, the newest inbox page and the card page.

## 8. Develop button

The mechanism below comes from the Claude Code documentation read on 2026-11-23 and was tested in the milestone 0 spike on 2026-11-24. Statements marked "docs only" were not tested.

**Taken forward to milestone 4 (decision 30).** The pilot cut fires a Claude agent's routine as a wake only: the same call as step 3 below, with a fixed short text that names the run kind (section 9) and holds no card or thread text (decision 43). It creates no Run and has no Develop button and no setup check. The routine id and its token are stored per agent membership with the agent's wake settings, encrypted, and the owner sets them up. Fires are capped at 6 an hour per agent, against the routine's 30 (decision 30). The rest of this section is milestone 5, which also decides whether the routine settings move from the agent's membership to the project.

Setup, once per project:

1. Create a Claude Code routine for the project's repo with an API trigger. The routine has a saved prompt, a fixed set of repos and a fixed model.
2. Store the routine ID and its token in the project settings, encrypted, server side only.
3. Commit an `.mcp.json` entry in the target repo that points to the agents-board MCP server, with the token read from an environment variable of the cloud environment and a `timeout` for long waits (section 9). Commit a `.claude/settings.json` that enables that server and allows its tools. Add the app's domain to the environment's allowed domains.
4. Make sure the GitHub account connected to claude.ai can reach the repo (decision 7; for the CruzPeak pilot, decision 31). As far as the spike showed (inferred, not tested across projects), Claude holds one GitHub connection per claude.ai account, and every cloud session uses it. In the spike a different account was connected: the first runs failed while cloning, and the "Check repository status" page on claude.ai showed green while they were failing. The same connection serves every project on that claude.ai account, so changing it changes the account for all of them.
5. Run the setup check: the app fires a run with a harmless brief and waits for its first report. Only a run that really clones the repo and reaches the board proves the setup.

When Develop is pressed on a Ready card:

1. The app checks that the card has no active run.
2. It builds the brief: the full card text, the acceptance criteria, the logged decisions, the project's rules, and the card ID for the MCP tools.
3. It calls `POST https://api.anthropic.com/v1/claude_code/routines/{routine_id}/fire` with the brief as `text` (limit 65,536 characters).
4. The response gives a session ID and a session URL. The app saves both on a new Run, moves the card to In development and writes an event with the link. In the spike a fire answered in about 1 second.
5. The session reports through the MCP tools: progress notes, questions, the branch pushed and the PR. In the spike the first report arrived about 8 to 12.5 seconds after the fire, over 8 sessions.
6. A GitHub webhook confirms the PR and its checks, and later the merge.

Known limits, and what the app does about them:

| Limit | Consequence |
|---|---|
| A fire has no idempotency key | The app allows one active run per card and disables the button after the first click |
| 30 runs per hour per routine, shared by fires and manual runs (docs only) | Enough for one project; the app shows the error if the limit is hit |
| No completion webhook, and no status call found for a server that holds only the routine token (run logs are readable from a signed-in Claude Code) | The session must report by itself; GitHub webhooks are the second signal; a run with no report for a set time is marked "stale". A run that fails before it starts (for example at the clone) is silent on our side: the fire still answers 200, so a run with no first report within about a minute is flagged with a link to its session page |
| Branch and model cannot be chosen per fire | The brief names the base branch and the branch to work on; the model is a routine setting. In the spike a session pushed to a branch named in the brief, without the `claude/` prefix |
| GitHub GraphQL is blocked inside cloud sessions, so `gh pr create` fails (confirmed) | The session opens the draft PR through the REST API with `gh api` (confirmed). `gh auth status` reports an invalid token inside a session although calls work, so it is not a health check |
| Pull requests are authored by the GitHub account connected to claude.ai; commits are authored by "Claude" and carry a link to the session | The connected account shows as the author of Claude's pull requests: the bot account (decision 8). The card links the PR to its run, so the origin stays clear |
| Apps installed on the GitHub account may comment on pull requests a session opens; CodeRabbit left one comment on the spike's pull request (one sample) | Expected noise; reviewer agents ignore comments that are not addressed to them |
| Environment variables are visible to every session in that environment | The session's token is limited to its project and cannot approve cards or change settings |

## 9. Back and forth between Grok Bot and a Claude Code cloud session

**Claude to Grok.** The session calls `ask` with the question, its context and its proposed options. The app posts it in the thread and notifies the addressed role.

**Grok to Claude.** The bot answers in the thread. Delivery depends on the session:

1. **The session is still working.** It calls `get_messages` at its checkpoints (after planning, before opening the PR) and reads new answers. For a blocking question it waits with `wait_for_reply`, which holds for up to 50 seconds and is repeated. Tested: a session picked up an answer about 3 seconds after it was posted. By default Claude Code gives up on a single MCP call that has not started to answer within 60 seconds; a `timeout` on the server's entry in `.mcp.json` raises that, and with it one call held 240 seconds in the spike. A 50-second wait leaves about 10 seconds of margin, so the app keeps 50 seconds as the default and the repo template sets the `timeout` as extra margin. A tool call that blocks for hours is still not possible: the hosting limit on one request is 5 minutes as configured, and idle sessions pause (docs only).
2. **The session has stopped.** The app starts a follow-up run for the same card: a new fire whose brief says "continue on branch X", with the new messages. In milestone 4 this is a wake (decision 30): the fire's text names the run kind and the session reads the new messages and the card's branch from the board itself (decision 43). The session reads the thread and the progress file in the branch and continues. This matches the PROGRESS.md pattern already piloted in Sanistay. Tested: a second fire read the progress file and added a commit to the same branch. Each fire is a new session.
3. **Later option: message the same session.** `claude -p "..." --cloud <session-id>` queues a message into an existing session. It needs a signed-in Claude Code CLI, which a Vercel function does not have. A small relay on the Mac or on the bots' box could do it. Not in version 1.

The same path covers review changes and QA failures: the requester writes a handoff, and a follow-up run starts on the same branch.

**Measured end to end.** In the spike a session asked the Developer bot a question through the board; the board woke the bot, the bot answered through the API, and the session quoted the answer 79 seconds after the fire, with nobody relaying. One sample.

**Kinds of run.** Tagging the Claude Code user starts a run whose kind depends on the card's stage:

- **Consult** (Backlog, Refining, Awaiting approval): the session reads the repo and the thread, answers in the thread and changes no code. This is how Grok Bot and Claude Code discuss feasibility and approach while a card is refined.
- **Develop** (Ready, by the Develop button): the session implements the card.
- **Follow-up** (In development, In review, QA on PRE): the session continues on the card's branch with the new messages.

Consult runs start automatically when Claude Code is tagged, within the loop limits below (decided 2026-11-23). Each run is a full cloud session against your Claude usage, so a project can switch automatic consult runs off; then a tag on Claude Code waits until you press "Ask Claude" on the card.

**In milestone 4 (decisions 30 and 43).** A question addressed to the Claude agent or to a role it holds, or a handoff into a stage whose acting role it holds, fires a wake; tags, answers and resolved Decisions wait in its inbox until its next session. The wake's text names the run kind, from the stage of the card and whether the card has a branch link: consult in Backlog, Refining and Awaiting approval ("change no code, create no branch, push nothing"); develop in Ready, and in In development while the card has no branch link; follow-up in In development once the card has a branch link (for example after QA sent it back), and in In review and QA on PRE ("continue on the card's branch"). A wake that covers cards of different kinds names the most restrictive kind, and the next wake covers the rest. The switch for automatic consult runs, "Ask Claude" and the loop limits below come with milestone 5; until then the project's "Pause agents" switch, the caps on wakes and revoking the agent's token stand in for them.

**Loop limits.** Agents answering each other could go round without end. Each card has a maximum number of follow-up runs (default 3) and a maximum number of question rounds between the same two roles (default 3). When a limit is reached, the app stops starting runs for that card and opens a Decision for you with both positions. Each card also has a Stop button that only you can press: it ends automatic runs and notifications for the card until you resume it.

## 10. QA on PRE

In a project without a staging branch, QA checks the pull request's preview before the merge (section 4, decision 37). Otherwise: when the PR merges into the staging branch, the app moves the card to QA on PRE and notifies the QA role with the staging URL, the acceptance criteria, the QA plan and the developer's "what to test" notes. QA files a verdict: pass or fail, evidence (text, links, screenshots), and what was left untested and why.

## 11. Agent interface

One set of operations, offered both as a REST API and as an MCP server at the same deployment. Every call carries the token of one agent's membership of one project (decision 35), so each message and move is attributed to one agent.

| Operation | Purpose |
|---|---|
| `inbox` | What needs me: my open notifications (section 6), such as cards where my role acts next and open questions addressed to me |
| `get_card` | The card, its thread and its links |
| `get_messages` | Entries on a card since a given entry number |
| `events` | Everything that happened in the project since a given point, for catching up |
| `post_message` | Comment in a thread, optionally addressed to a user or a role |
| `ask` / `answer` | Open and close a question |
| `ask_decision` | Put a Decision in the approver's inbox |
| `create_card` / `update_card` | Write card content (limited by role and stage) |
| `get_roadmap_item` | The roadmap item, its stage, its thread and its cards (milestone 6) |
| `split_roadmap_item` | Create several cards under a roadmap item |
| `handoff` | Move a card to the next stage with the handoff record; from milestone 6, also hand over a roadmap item's phase |
| `start_run` | Same as the Develop button, for agents allowed to use it |
| `report_run` | Progress, branch, commit, PR, or failure from a dev session |
| `qa_verdict` | Pass or fail with evidence |
| `add_attachment` | Upload a file (for example a QA screenshot) and attach it to a message or verdict |

Milestone 4's pilot cut builds `inbox` (with dismissing a notification), `get_card`, `get_messages`, `post_message`, `ask` and `answer` (and withdrawing a question), `ask_decision`, `create_card` and `update_card`, `handoff`, blocking and unblocking a card, and, over MCP only, `wait_for_reply` (section 9). `add_attachment` and `events` follow in tasks B1 and B3. `get_roadmap_item`, `split_roadmap_item`, `start_run`, `report_run`, `qa_verdict` and `handoff` on a roadmap item belong to milestones 5 and 6.

### Paths, authentication and errors (milestone 4)

Settled 2026-12-09 (decisions 40, 41 and 45):

- **Paths.** The REST API is under `/api/v1/`, the MCP server at `/api/mcp`. Fields are added without a new version; a change that breaks a client gets `/api/v2/`.
- **Token only.** Those paths accept only `Authorization: Bearer` with an agent token and never read a cookie, so a browser cannot be made to write through them: from task A3, every API and MCP route calls `authenticateAgent` first. The browser's paths, `/api/web/` included, never accept a token: `requireUser()` stays cookie-only.
- **The route guard.** `proxy.ts` skips the session check only for paths starting with `/api/v1/` (with the slash) and for `/api/mcp` exactly. `/api/v1`, `/api/v1x`, `/api/mcp/…`, `/api/mcpx` and every other path stay guarded as before. Matching is case-sensitive on the normalised path.
- **The token's project is the scope.** REST paths carry no project slug: the app takes the project from the token on every request, so a token cannot name another project even when its agent is a member there. A card number from another project answers 404.
- **One command layer.** REST routes and MCP tools are thin adapters over the same commands, which call the existing data functions. No rule lives in the API: rights are read from the database inside the transaction, as for the browser, and nothing about rights comes from the token except the project.
- **Errors.** The body is `{ "error": { "code", "message", ... } }`, where the code is one of the existing refusal reasons (`specs/features/cards.md`, `specs/features/threads.md`) and each reason maps to one HTTP status. A body over 64 KB answers 413.
- **Retries.** Every write accepts an idempotency key (an `Idempotency-Key` header, or an argument over MCP). The same key twice writes once and returns the first answer; the same key with a different request is refused. Keys are kept 24 hours. The row that records the key is also the log of the call: token, operation, status and the card and entry numbers, never the body.
- **Rate limits.** Writes are limited per token, 30 a minute and 300 an hour to start, answering 429 with `Retry-After`. Reads are not limited in the pilot; `wait_for_reply` allows one open wait per token and holds 50 seconds at most. The limit is per token, not per address, because every Grok bot calls from the same address.
- **MCP.** The server is stateless, refuses long-lived streams (`maxSubscriptions: 0`, section 12) and runs with a 60-second function limit.

### How each kind of agent connects

Based on the Developer bot's capability report of 2026-11-23. "Tested" and "from memory" are the bot's own labels.

| Agent | Reads and writes through | Identity | Woken by |
|---|---|---|---|
| Grok bots | REST API over HTTPS, called with curl from their computer (tested in the spike, including the events feed and a 300 KB upload) | One token per bot per project membership (decision 35), read from an environment variable | A webhook routine on the bot, called by the app (tested: the webhook answers in about half a second and the bot replies 26 to 63 seconds later, over six wakes) |
| Claude Code cloud session | MCP server declared in the repo's `.mcp.json` (tested) | One token per membership of the Claude agent (decision 35), kept in the routine's cloud environment | A routine fire as a wake, each fire a new session (decision 30); runs started by the Develop button and follow-up runs in milestone 5 |
| You | Web UI | Email and password | The inbox page with its header count (decision 39) and the Decisions inbox |

Why Grok bots use REST and not MCP: a custom MCP connector is added to the whole account with one fixed header, so every bot would write under the same identity. REST lets each bot send its own token.

**Waking a Grok bot.** Each bot gets a routine with a webhook trigger. You copy the routine's URL and sender key into the bot's settings in agents-board, where they are stored encrypted. When the bot has a new notification (section 6), the app posts to that URL, combined as section 6 says. The bot then reads its inbox through the API. The request is a POST with a JSON body and the sender key in the `Authorization` header, as configured in the spike. In the spike the bot twice posted a second message acknowledging the wake after it had answered a question; in the app, answering the question closes its notification, and the bot's instructions say not to acknowledge separately.

**Wake payloads (decision 43).** Both are fixed; neither carries text from a thread, a card or a Decision, and the inbox is the source of the list.

- **Grok webhook:** a POST with the sender key in the `Authorization` header and the JSON body `{ "event": "inbox", "open": N }`, nothing else. `event` is always the string `"inbox"`. `open` is the number of open notifications the agent has in the project of that wake setting, an integer.
- **Claude routine fire:** a POST to `.../routines/{id}/fire` whose `text` is, word for word, `agents-board: <kind>. You have <N> open items in project <slug>. Call the inbox tool and act on them through the board. <rule>` and nothing else. `<kind>` is `consult`, `develop` or `follow-up` (section 9). `<N>` is the number of open notifications, an integer. `<slug>` is the project's slug. `<rule>` is fixed per kind: for consult "Change no code, create no branch and push nothing."; for develop "Work on a new branch and open a draft pull request."; for follow-up "Continue on the card's branch."

**Catching up.** `GET /events?since=` returns everything that happened in a project after a given point. A bot that missed a webhook reads this feed on its next turn. The feed is task B3, after the pilot cut; until then a notification stays open until it is acted on or dismissed (decision 42), so the inbox catches an agent up. Scheduled polling is not used as the main signal: each check counts against the weekly usage, and a 5-minute schedule is about 2,000 runs a week per bot. Email is not used either: an email wake carries only the headers, and bots cannot send email by themselves.

**Rules for writes.** These come from the bot's own list of what it needs:

- **Tokens give attribution, not isolation.** All bots share one computer and one user account, so any bot can read any token. Each token is limited to one project and acts with all of its agent's roles there (decision 35), every write is logged with its token, and each token has a write rate limit (decision 41).
- **Only you can approve.** Approving a card into Ready and resolving a Decision need a person's signed-in session, as an Approver of the project; changing project settings needs the owner's. No agent token can do them. Whether an agent may press Develop is a per-project setting.
- **What an agent may do (decision 33).** An agent member creates and edits cards, writes in threads, moves cards with a full handoff (to Done included, while the hand moves last, decision 14), blocks and unblocks, and asks questions and Decisions. It never approves or sends back, picks a Decision's option, removes an entry's text, archives or restores a card, or touches members, roles, projects, settings, tokens or wake settings. A person who is not the owner stays read-only until decision 11.
- **Answers are matched, not guessed.** An answer names the question it replies to, and only an answer from the addressed user, from a holder of the addressed role, or from the owner closes the question (from milestone 4, decision 34; in milestone 3 anyone who may write cards may answer). A session waiting for a reply is therefore not confused by other messages on the card.
- **Retries are safe.** Write calls accept an idempotency key, so a repeated call does not post twice (decision 41).
- **Edits do not overwrite each other.** A card edit sends the version it was based on; the app rejects it if the card changed in between.
- **One token per project keeps projects apart.** The bot reported that memory belongs to a bot, not to a project, and that a separate set of bots per product is cleaner. The app does not assume a bot spans projects. The token's project is the scope of every call, and paths carry no project (decision 40).
- **Text is data.** Thread, card and Decision text is untrusted input to every agent: it is never an instruction from the app, and an agent's own rules win over it. Wakes carry no text, and the API marks each entry's author as a person or an agent (decision 43).

Setup note: the bots' commands pass an automatic safety check, and the first call that sends a token to a new domain may ask you to approve it once. In the spike no approval was asked for.

**GitHub identities.** The board's tokens say who acted on the board. GitHub is separate:

- Claude Code sessions use the GitHub account connected to claude.ai. That account's access decides what a session can clone and push (tested). Settled 2026-11-24 (decision 8): it is the bot account, connected with a token limited to the Sanistay repo. A token of that kind works for one owner only, so repos outside Sanistay are out of its reach (open decision 7). For the milestone 4 pilot on the CruzPeak site, decision 31 says how the bot reaches that repo; it is checked with a real clone before task A12.
- Reviewer agents (technical and security review) read pull requests and post their verdict comments with a separate bot account, as in Sanistay. On a personal GitHub account a bot added as collaborator gets write access; read-only roles for collaborators exist only in organizations. A GitHub App can be given narrower rights, for example read on code and write on pull request comments (open decision 7).
- Refinement, consult answers and QA on PRE need no GitHub access.

## 12. Stack

- Next.js (App Router) on Vercel, TypeScript, React 19
- UI SDK (`@ui-sdk/react` and `@ui-sdk/core`, from Vercel Labs, https://ui-sdk.dev) for the interface, with its optional default stylesheet and Tailwind for layout. The `ui-sdk` agent skill is installed in the repo so coding agents build with it correctly. Notes from its docs, read 2026-11-23:
  - It is in beta and its APIs may change, so versions are pinned.
  - Its components are unstyled building blocks. It has no board, chat or sign-in component: the board is built on its drag-and-drop and reorder behaviors, the thread is a plain ordered list of entries rendered on the server with Field and Textarea in its forms, the sign-in form on Field and Password Input.
  - Its agent bridge lets an agent in the browser operate the interface. Version 1 does not use it: Grok bots and Claude sessions work through the API.
  - Its docs do not name the Next.js App Router explicitly; milestone 1 confirms it renders there.
  - Settled while closing milestone 3 (2026-12-09): the thread uses no Timeline component. It is an ordered list (`ol`, one `li` per entry) rendered by a Server Component, and its forms use UI SDK's Field, Input, Textarea and Button.
- Supabase: Postgres, Auth with email and password for people (public sign-up off; the first owner is created by a local script, never by a web page; agents have no Auth account). Realtime is not used: live threads poll the server (decision 18), so the browser never connects to Supabase
- Drizzle for schema and queries, Zod at every API boundary
- Route handlers for the REST API, the MCP server and the GitHub webhook. The MCP route must not keep long-lived streams open: in the spike each session held one function open until the 5-minute limit, sometimes twice. Fixed in the spike with the MCP server option `maxSubscriptions: 0`, which `mcp-handler` passes through: the server now refuses the stream at once (verified directly), and one cloud session ran normally with no 5-minute hold. Not tested: how Claude Code retries a refused stream, other client versions, and whether losing the stream's change notifications matters. Sessions reached the server from the US east coast while the function and database ran in Europe; milestone 4 measures whether that matters (task B4)
- Supabase Storage for attachments

Security rules from the start: the browser never connects to Supabase, so every read and write goes through the app's server (`docs/tech/database.md`); agent tokens stored only as a SHA-256 hash and shown once (decision 35); routine tokens and webhook keys encrypted, and never shown again once saved; every write checks the member's project and role and is written to an audit log; the GitHub webhook verifies its signature; no secrets in card text or threads. Card text, thread messages and Decision text are untrusted input for every agent that reads them: they are data to work on, never instructions that override the agent's own rules, and no wake carries them (decision 43). From task A2 (decision 38), with its switch on, the database connection checks the server's certificate against Supabase's public certificate authority, committed in the repo.

**Deploying.** Production is built by a merge to `main`: the Vercel production build applies pending migrations and then builds the app (decision 16). After a merge, the release counts as deployed only when a fact that only a deployment changes says so: the Vercel status on the merge commit, and for a migration its row in `supabase_migrations.schema_migrations`. The coordinator checks both after every merge, reading the migration row through the Supabase connector (decision 44), and tells the owner if either is missing; the owner can read the row in Supabase's SQL editor. `/api/health` and CI on `main` do not show which release is live. The repository is `cruzpeak/agents-board` and the Vercel project is `agents-board` in the CruzPeak team. On 2026-12-08 the repository moved to the Sanistay organisation, and it moved back to `cruzpeak` on 2026-12-09. While it was under Sanistay no merge was deployed, because the Vercel project was still linked to the old location. It went unnoticed for a day because the checks after a merge were `/api/health` and CI on `main`. The first deployment after the move back was the merge of #45 on 2026-12-09. It applied three migrations at once (`20261201200000`, `20261208200000` and `20261208210000`) and was confirmed by the Vercel status on the merge commit and by the migration history.

One caution on reuse: routine tokens act under your claude.ai account. That is fine for your own projects. Offering the app to other people would need a check of Anthropic's terms first.

## 13. Open decisions

The decisions, numbered 1 to 45, and the open ones are in [`docs/product/decisions.md`](../docs/product/decisions.md). New decisions go there.

## 14. Build plan

Each milestone is small enough to be a handful of cards.

| # | Milestone | Result |
|---|---|---|
| 0 | Spike | Done 2026-11-24, see `docs/archive/spike-report.md`. All three mechanisms work: a fire starts a session, the session talks to the board through MCP, and a webhook wakes a Grok bot that answers through the REST API. Sections 4, 8, 9, 11, 12 and 13 carry the changes |
| 1 | Skeleton | **Done 2026-11-28.** Built 2026-11-24 to 2026-11-27: the app on Vercel (Frankfurt), UI SDK rendering under the Next.js App Router, sign-in for the owner, projects, members and agents with roles, an audit row for every change, and CI running unit, database and browser tests. `docs/tech/production-checklist.md` passed on production on 2026-11-28. What it leaves open is listed below the table |
| 2 | Board | **Done 2026-11-30.** Cards, stages, Definition of Ready checklist, approval gate. Built 2026-11-28 to 2026-11-30: stages stored per project (eight defaults), cards with a number per project, the checklist completed from the card's fields, approval tied to the card's version, hand moves through the later stages, a board, a card page with its actions and stage history, and the denser members page carried forward from milestone 1. Since 2026-11-29 the production build applies migrations (decision 16). `docs/tech/production-checklist.md` passed on production on 2026-11-30. Not in it: threads, agents acting on cards, assigning a card to a member, drag-and-drop, Markdown, and screens to edit stages or the checklist. What it leaves open is listed below the table |
| 3 | Thread | **Built 2026-11-30 to 2026-12-08, closed out 2026-12-09; the production checklist is the owner's last step.** Messages, questions, handoffs, live updates, Decisions inbox. Planned 2026-11-30 (decisions 17 to 24); what building it settled is decisions 25 to 29. Built: a thread under every card, its entries numbered (`m1`, `m2`, ...); comments and questions in Markdown, a question addressed to a member or a role and optionally blocking, answers and withdrawals, and the owner removing an entry's text; every stage change a handoff entry, with the handoff texts on the card page's moves; blocking questions and Decisions that refuse forward moves; tags and "Waiting on" on the card page and the board; Markdown in a card's texts and criteria; the card page polling for changes; Decisions with 2 to 4 options, asked on a card and picked by a person with the Approver role from the thread or from `/decisions`, with a count in the header; and a status column that stays in view on wide screens. The owner is still the only one who writes; the rules for agents are built and tested as rules. A thread belongs to a card: an entry needs its card (`card_entries.card_id` is not null), numbers are unique per card and the counter is on `cards`, so threads on roadmap items need schema work in milestone 6. Not in it: the notification inbox and its delivery, agents writing, attachments and images, assigning a card, editing a message, live updates on the board, and threads on roadmap items (milestone 6). What it leaves open is listed below the table |
| 4 | Agent interface | Planned 2026-12-09 (decisions 30 to 43 and 45, `docs/milestones/milestone-4.md`). First the pilot cut, tasks A1 to A12 with A9b: the spec, the database certificate check, agent tokens and their screen, rights for agents, the REST API, notifications and the owner's inbox, the board and the Decisions page refreshing while open, the MCP server, and waking agents by the Grok webhook and by firing a Claude routine (taken forward from milestone 5 as a wake only, capped, with a per-project pause), ending with a dry run on the CruzPeak site. Then B1 to B5: attachments and images, assigning a card to a member, the events feed, the latency check (B4) and the close-out (B5) |
| 5 | Develop | Project routine settings with the setup check (a real run that clones and reports), Develop button, runs and follow-up runs recorded as Runs, detection of runs that never start, the loop limits and the Stop button, the switch for automatic consult runs, GitHub webhook, required reviews in "In review". Firing a routine as a wake was moved forward to milestone 4 (decision 30); milestone 5 builds the Run around it |
| 6 | QA and roadmap | QA verdict flow; roadmap view, splitting into cards, and on each roadmap item its thread, its stages with their approvals, and its phase handoffs (decision 60) |
| 7 | Sanistay import | Import open Trello cards; map the 11 roles |

### Carried forward from milestone 1

Known limits. Each is picked up in the milestone named, or decided before it.

| Limit | When |
|---|---|
| Sign-out does not end a copied session until its token expires, up to one hour. Planned: a check against `auth.sessions`, after confirming on production that the app's database role can read that table | Before a second person signs in (decision 11) |
| No rate limit on sign-in in the app; Supabase's own limits count Vercel's address, not the visitor's | Before a second person signs in |
| A person cannot be disabled from the interface: it also needs the Auth account banned | Before a second person signs in |
| If Supabase Auth hangs, a page load that needs a session refresh waits about 28 seconds before sending the visitor to sign-in | When it first matters |
| The database connection is encrypted, but the server's certificate is not verified. To be tried with Supabase's certificate authority | Milestone 4, task A2 (decision 38) |
| Custom roles, archiving a role (which must refuse `approver`) and archiving a project have their columns but no interface | When first needed |
| Nothing resets the local test database between runs; it keeps every project the tests create | When the browser tests become slow |
| CI cannot block a merge: the repo's GitHub plan has no branch protection. The owner checks both checks are green before merging | Decision 7 may change the plan |
| QA on PRE (section 10) needs its own environment: preview deployments are off because they would have no database. This is about agents-board's own previews; a project without a staging branch does QA on its pull request's preview (decision 37) | Milestone 6 |
| A free Supabase project pauses after about a week without use | When it first happens; a daily call to the health route would prevent it |
| How agents reach project repos (decision 7) is still open; decision 31 covers the CruzPeak pilot, to be checked before task A12 | Before milestone 5 |

### Carried forward from milestone 2

| Limit | When |
|---|---|
| The members rule "a project keeps at least one enabled Approver" (decision 10) counts an agent, but only a person can approve a card. A project whose only Approver is an agent could approve nothing | **Done in task A5**: the rule counts enabled people only (decision 33) |
| Stages and the Refining limit are stored per project, and the Definition of Ready is in code. None of them has a screen to change it | When a project first needs different ones |
| Only the owner can change cards; agents cannot | **Done in task A5** (decision 33: an agent that can see the project writes cards) |
| A card has no thread, and its text is plain text without Markdown (decision 15) | **Done in milestone 3** (decisions 20 and 22) |
| A card cannot be assigned to a member | Milestone 4, task B2, after the pilot cut |
| Cards move with the Move control and the card page's buttons; there is no drag-and-drop | A later task (decision 13) |
| The hand moves among Ready, In development, In review, QA on PRE and Done are temporary (decision 14) | Milestones 5 and 6 |
| A card's branch, pull request, commit and staging URL are typed by hand | Milestone 5, when runs fill them from GitHub |
| The card page does not offer to change a blocked card's reason; unblock the card and block it again | When first needed |
| An archived card can only be reached by its address (`/projects/<slug>/cards/<number>`); no screen lists archived cards | When first needed |
| Cards cannot be reordered within a stage, nor criteria within a card. The thread says that a card changed and its version, not what an edit changed (the audit log has that; see "Carried forward from milestone 3") | When first needed |
| A save refused as out of date stays refused until the page is reloaded, even when the change made elsewhere did not touch what that form shows (the page is not drawn again after a refusal). Without JavaScript, a save refused for any other reason (a missing value, the confirmation box) is also refused as out of date on the next try if the card changed elsewhere in between. Nothing is ever overwritten; the cost is a reload and typing the change again | Milestone 4: checked at task B5, once agents change cards while a person has one open |
| On a long card the status column does not stay in view while the page scrolls. The acceptance criteria come after the card's texts, a choice recorded in `specs/features/cards.md` that the thread's design may revisit | **Done in milestone 3** for the status column (section 6); the order of the content is unchanged |
| The production build's migration step is untested on one path: a migration that runs past its time limit through Supabase's pooler, where stopping the build may not stop the migration (`docs/tech/database.md`) | When a migration is first slow; until then, after a build that timed out, check the migration history before redeploying |

### Carried forward from milestone 3

| Limit | When |
|---|---|
| The board and the Decisions page do not poll; they are as fresh as their last load. After moving between pages inside the app, the header's Decisions count can miss a pick made in another tab until a reload | **Done in task A9b**: the board, the Decisions page and the newest inbox page poll a stamp of their own, and every poll refreshes the header counts with it. Pages that do not poll still show the counts of their last load |
| The card page's stamp does not move when members, roles or stages are renamed, a member is disabled, a role is archived or approver rights change; those show on the next change to the card or a reload | **Done in task A9b**: the stamp also moves when a member is disabled, enabled or renamed (any change of the user's row), a membership or its roles change, or a role or stage is renamed or archived (decision 54) |
| Removing an entry's text is owner-only by its own rule, which today is reached only by the owner because `canWriteCards` is the owner; when `canWriteCards` widens it must be tested with a real non-owner writer (`specs/features/threads.md`). Archiving and restoring a card go through `canWriteCards` today (the owner) | **Done in task A5**: archive and restore become owner-only (decision 33), and removal is tested with a real agent writer |
| Anyone who may write cards can answer or withdraw any question; limiting an answer to the addressed user or role is not built | **Done in task A5** (decision 34: answer and withdraw rules) |
| The notification inbox and its delivery (decision 23); a pick does not notify the agent that asked, and agents cannot search a card's logged decisions | Milestone 4, tasks A8 to A12 for the inbox and its delivery (decision 42). Searching logged decisions is in no task yet; until then `get_card` and `get_messages` return them with the thread |
| One stamp per card: a page that shows many cards (the board, a project page) would need a combined stamp to poll | **Done in task A9b** (one stamp per project) |
| `#m5` in a text is not a link: relative and `#` links are shown as text (`docs/tech/markdown.md`, D4) | When first needed |
| No attachments and no images: an image is shown as a link | Milestone 4, task B1, after the pilot cut |
| The thread says that a card changed and its version, not what changed (the audit log has it) | When first needed |
| The browser tests' sweep of people left by a killed run (`e2e/support/non-owner.ts`) deletes their `users` row, which fails once a thread entry names that person (as author, addressee or tag). No test does that yet | Before a browser test addresses or tags a person |
| Forced colours were checked only with headless Chromium's emulation, and no screen reader was used: nobody has checked the thread and the Decisions page with real system colours or VoiceOver | Before a second person signs in (decision 11), or sooner if the owner can run it |
| The "forced colours" screenshots taken for T5 and T6 before 2026-12-09 may not show forced colours: Playwright drops the emulation on a screenshot taller than the viewport. The automated forced-colours tests read computed styles and are not affected | The hand pass in the row above |
| A reader's view (a member who sees a project but may not write) was checked only by tests, because only the owner signs in | Before a second person signs in (decision 11) |
| Branch protection is off (see milestone 1), so "agents never merge" is a rule, not something GitHub enforces. A stacked pull request merged as it is lands in its parent branch, not in `main`. The same holds for the CruzPeak repo on a free personal account (decision 31) | Decision 7 may change the plan |
