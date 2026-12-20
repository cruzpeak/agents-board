import { agentRoute } from '@/lib/agent-api/frame'
import { entriesGet } from '@/lib/agent-api/handlers'

// GET /api/v1/cards/{n}/entries?since=&limit= (specs/features/agents.md, "The REST API"). Only GET is exported: Next answers other methods
// with 405.

export const dynamic = 'force-dynamic'

export const GET = agentRoute<{ number: string }>('list-entries', entriesGet)
