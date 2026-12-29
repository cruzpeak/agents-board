---
type: index
status: active
owner: product
updated: 2026-12-28
---

# Agents Board

A board where one person and AI agents run software delivery together: a roadmap, cards that move through stages, a thread on every card, and a button that starts a coding session. It replaces a task board plus a group chat. Now: milestone 4, the agent interface ([milestone 4](milestones/milestone-4.md)).

## Always

- [AGENTS.md](../AGENTS.md): rules for anyone, person or agent, changing this repository
- [REVIEW.md](../REVIEW.md): what a review checks, and what it leaves to CI
- [Decisions](product/decisions.md): decisions 1 to 58 and the ones still open

## Design

- [DESIGN.md](../DESIGN.md): the look: colour tokens, spacing, control states, the `ao-` class convention

## Specs

- [SPEC.md](../specs/SPEC.md): the product, how it works and the build plan
- [Projects](../specs/features/projects.md): who can do what, what creating one writes
- [Members](../specs/features/members.md): members, agents and roles: rules, locks, the screen
- [Cards](../specs/features/cards.md): cards, stages and the workflow: rules, refusals, the board and the card page
- [Threads](../specs/features/threads.md): the thread of a card: entries, handoffs, questions, Decisions, live updates
- [Agents](../specs/features/agents.md): how an agent signs in to the board's API and what it may do

## Tech

- [Database](tech/database.md): access model, migrations, how the production build applies them
- [Sign-in](tech/sign-in.md): how sign-in works, production setup, known limits
- [Markdown](tech/markdown.md): what Markdown renders, and the safety rules of the renderer
- [Browser tests](tech/browser-tests.md): the browser tests and their local-only guard
- [Branch protection](tech/branch-protection.md): what GitHub enforces on `main` today, and a proposed ruleset (not applied)
- Release: [production checklist](tech/production-checklist.md), the check to run on production after a release (`tech/release.md` is not started)

## Milestones

- [Milestone 3](milestones/milestone-3.md): the thread, plan and status
- [Milestone 4](milestones/milestone-4.md): the agent interface, plan and status

## Archive

- [archive/](archive/): the milestone 0 spike ([report](archive/spike-report.md), [events](archive/spike-events.json))

## Not started yet

- `product/`: `vision.md`, `users.md`, `outcomes.md`, `working-agreement.md`
- `opportunities/`, `research/` and `roles/`
- `tech/architecture.md`, `tech/release.md` and `tech/adr/`
- The milestones' journals and retros
