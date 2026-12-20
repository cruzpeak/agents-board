import { agentRoute } from '@/lib/agent-api/frame'
import { criteriaGet, criteriaPost } from '@/lib/agent-api/handlers'
import { writeRoute } from '@/lib/agent-api/write-frame'

// GET /api/v1/cards/{n}/criteria?after=&limit= (the rest of a long criteria list) and POST /api/v1/cards/{n}/criteria
// (specs/features/agents.md, "The REST API" and "Writes"). Only these two are exported: Next answers other methods with 405. A write
// method is a `writeRoute` (the write frame), a read an `agentRoute` around a handler made by `readOp`.

export const dynamic = 'force-dynamic'
export const maxDuration = 30

export const GET = agentRoute<{ number: string }>('list-criteria', criteriaGet)
export const POST = writeRoute<{ number: string }>('add-criterion', criteriaPost)
