---
paths:
  - "app/api/**"
  - "lib/agent-api/**"
  - "lib/agent-auth/**"
  - "lib/agent-tokens/**"
  - "tests/agent-routes.test.ts"
---

# Agent API and MCP

Rules in full: `specs/features/agents.md` and `specs/SPEC.md`, section 11.

- `withAgent` (`lib/agent-auth/with-agent.ts`) calls `authenticateAgent` before the handler. For REST, `agentRoute` in `lib/agent-api/frame.ts` wraps it. The shared commands and error table are in `lib/agent-api/`.
- These routes never read a cookie, and the two sign-ins stay apart: API code does not import the cookie session, browser code does not import `lib/agent-auth`. Lint checks it.
- Writes go through `lib/agent-api/write-frame.ts`: one transaction that checks the token again and logs the call in `agent_api_writes`.
- `tests/agent-routes.test.ts` fails for an unwrapped handler or a page anywhere under `app/` that serves these addresses, and for a `pages/`, `src/pages` or `src/app` directory, which it would not read. Keep to the App Router in `app/`.
