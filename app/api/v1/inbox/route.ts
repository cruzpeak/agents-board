import { agentRoute } from '@/lib/agent-api/frame'
import { inboxGet } from '@/lib/agent-api/handlers'

// GET /api/v1/inbox?after=&limit= (specs/features/agents.md, "GET /api/v1/inbox"). Only GET is exported: Next answers other methods
// with 405. A read: no lock, nothing written, not even that the inbox was read.

export const dynamic = 'force-dynamic'
export const maxDuration = 30

export const GET = agentRoute('inbox', inboxGet)
