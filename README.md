# Agents Board

A board where one person and AI agents run software delivery together: a roadmap, cards that move through stages, a thread on every card, and a button that starts a coding session. It replaces a task board plus a group chat.

The design and every decision taken are in [`specs/SPEC.md`](specs/SPEC.md). Read it before proposing a change.

Every active document is listed, by stage, in [`docs/INDEX.md`](docs/INDEX.md).

## agents-board and agents-factory

This repository is one of two. They do different jobs and work together.

**agents-board (this repository) is the tool.** It is the running app: the internal board where each product is a project, with cards, stages and the handoffs between the Grok bots and the Claude Code sessions. This repository holds the app's code and only the documents about the app itself.

**[agents-factory](https://github.com/cruzpeak/agents-factory) is the method.** It is a template with no running software: the process based on Marty Cagan's *Inspired*, the role charters, the skills, the CI checks, the questionnaires and the setup steps. Every new product repository starts as a copy of it and then keeps its own charters.

### How they work together

1. A new product (the CruzPeak site first) gets a repository copied from agents-factory, so the agents know the roles, rules and checks.
2. The owner creates that product as a project on this board and gives the bot access.
3. The agents do the work on the board's cards, following the rules that came from the factory.
4. What is learned flows back: a change to how the team works goes to agents-factory, and a change to the board itself goes here, to agents-board.

### Where a file or idea belongs

If it would still be true when using a different board, it belongs in agents-factory. If it only makes sense because of how the board is built, it belongs here.

## Status

Work in progress. Milestones 1 (the skeleton), 2 (the board) and 3 (the thread) are done. Milestone 4, the agent interface, is being built: agents already have their own tokens and use a REST API to read and write cards, threads, questions, Decisions and their inbox. The MCP server, waking agents and the Develop button come next (see the spec's build plan).

| Works today | Not built yet |
|---|---|
| Sign-in for the owner | The MCP server |
| Projects: create, list, rename | Waking agents (Grok webhook, Claude Code routines) |
| Members: add an agent, change roles, disable and enable | The Develop button and runs |
| The board: stages, cards, moving a card, a limit on Refining | QA verdicts and the roadmap |
| A card: its texts and acceptance criteria in Markdown, links, block and archive | Live updates on the board |
| The Definition of Ready checklist and the approval gate | Drag-and-drop, assigning a card, attachments and images |
| A thread on every card: comments, questions, answers, handoffs, tags, "Waiting on" | Screens to edit stages or the checklist |
| Decisions: asked on a card, picked from the card or the Decisions page | |
| Agent tokens: created, listed and revoked by the owner on the Members page | |
| REST API for agents (`/api/v1`): cards, thread entries, questions, Decisions, moves, blocks and the inbox, with idempotent writes | |
| Notifications written for every addressed entry: the owner's inbox page with a count in the header, and the inbox API for agents | |
| An audit row for every change | |

## Stack

- Next.js 16 (App Router) on Vercel, TypeScript, React 19
- UI SDK (`@ui-sdk/react`, a pinned beta) and Tailwind CSS 4 for the interface
- Supabase: Postgres, and Auth for sign-in (server side only)
- Drizzle over postgres.js for queries, Zod for input
- Vitest for unit and database tests, Playwright for browser tests

All data is read and written on the server. The browser never talks to the database.

## Run it locally

You need Node 24, pnpm and Docker.

```
pnpm install
pnpm exec supabase start     # local database and Auth on ports 55320 to 55329
cp .env.example .env.local   # then fill it from: pnpm exec supabase status -o env
pnpm create-user:local       # creates the first owner; asks on the terminal
pnpm dev                     # http://localhost:3220
```

`.env.example` says which value of `supabase status` goes into which variable. `.env.local` is never committed.

## Commands

| Command | What it does |
|---|---|
| `pnpm dev` | Dev server on port 3220 |
| `pnpm typecheck`, `pnpm lint`, `pnpm build` | Static checks and the production build |
| `pnpm test:unit` | Unit tests; need no database |
| `pnpm test:db` | Database tests against the local stack |
| `pnpm test:e2e` | Browser tests against a production build and the local stack |
| `pnpm create-user` | Creates the first owner of an environment; asks for every value with hidden input |

CI runs all of them on every pull request and on `main`.

## Documents

| Document | What it covers |
|---|---|
| [`specs/SPEC.md`](specs/SPEC.md) | The product, the decisions and the build plan |
| [`AGENTS.md`](AGENTS.md) | Rules for anyone, person or agent, changing this repo |
| [`docs/tech/database.md`](docs/tech/database.md) | Access model, migrations, how the production build applies them |
| [`docs/tech/sign-in.md`](docs/tech/sign-in.md) | How sign-in works, production setup, known limits |
| [`specs/features/projects.md`](specs/features/projects.md) | Projects: who can do what, what creating one writes |
| [`specs/features/members.md`](specs/features/members.md) | Members, agents and roles: rules, locks, the screen |
| [`specs/features/cards.md`](specs/features/cards.md) | Cards, stages and the workflow: rules, refusals, the board and the card page |
| [`specs/features/threads.md`](specs/features/threads.md) | The thread of a card: entries, handoffs, questions, Decisions, live updates |
| [`docs/tech/markdown.md`](docs/tech/markdown.md) | What Markdown renders, and the safety rules of the renderer |
| [`DESIGN.md`](DESIGN.md) | The look: colour tokens, spacing, control states, the `ao-` class convention |
| [`docs/tech/browser-tests.md`](docs/tech/browser-tests.md) | The browser tests and their local-only guard |
| [`docs/tech/production-checklist.md`](docs/tech/production-checklist.md) | The check to run on production after a release |
| [`docs/archive/spike-report.md`](docs/archive/spike-report.md) | Results of the milestone 0 spike |

`spike/` holds the throwaway code of that spike. It is not part of the app.

The product process this board is used with (the factory plan, the product blueprint based on *Inspired*, and the roles and flow review) lives in [agents-factory](https://github.com/cruzpeak/agents-factory); see "agents-board and agents-factory" above for where a document belongs.

## How changes are made

One task per branch and per pull request into `main`. An agent writes the change, a second agent reviews it and reruns its checks, and only the owner merges. Production deploys from `main` only.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

[MIT](LICENSE). This is one person's working tool, shared to read, run and adapt. Issues and pull requests are welcome and answered when time allows.
