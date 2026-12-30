import { handleMcp } from '@/lib/agent-api/mcp/handle'
import { withAgent } from '@/lib/agent-auth/with-agent'
import { getDb } from '@/lib/db/client'

// The MCP server (specs/features/agents.md, "The MCP server"). Token only: the proxy does not run for `/api/mcp`, `withAgent`
// authenticates first (and tests/agent-routes.test.ts fails for a handler that is not made by it), and the browser's cookie session
// is never accepted here. POST only: Next answers GET, PUT, PATCH, DELETE and HEAD with its own 405 (no stream is ever opened)
// and OPTIONS with its own 204, with no CORS header. A request that carries an `Origin` header is refused (decision 62).
// `maxDuration` is the platform's cut for a request that runs away; every tool is bounded well below it.

export const dynamic = 'force-dynamic'
export const maxDuration = 60

export const POST = withAgent((request, agent) => handleMcp(getDb(), agent, request))
