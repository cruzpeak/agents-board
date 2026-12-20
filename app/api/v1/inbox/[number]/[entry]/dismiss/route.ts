import { dismissPost } from '@/lib/agent-api/handlers'
import { writeRoute } from '@/lib/agent-api/write-frame'

// POST /api/v1/inbox/{n}/{m}/dismiss (specs/features/agents.md, "POST /api/v1/inbox/{n}/{m}/dismiss"). Only POST is exported: Next
// answers other methods with 405. The body is exactly `{}`. A write method is a `writeRoute` (the write frame), never an `agentRoute`.

export const dynamic = 'force-dynamic'
export const maxDuration = 30

export const POST = writeRoute<{ number: string; entry: string }>('dismiss-notification', dismissPost)
