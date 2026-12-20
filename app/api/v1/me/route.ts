import { agentRoute } from '@/lib/agent-api/frame'
import { meGet } from '@/lib/agent-api/handlers'

// Who the agent token is (specs/features/agents.md). Token only: the proxy does not run for `/api/v1/`, `agentRoute` goes through
// `withAgent`, which authenticates first (and tests/agent-routes.test.ts fails for a handler that is not made by it), and the
// browser's cookie session is never accepted here. No CORS headers and no body: only GET is exported, so Next answers other
// methods with 405.

export const dynamic = 'force-dynamic'

export const GET = agentRoute('me', meGet)
