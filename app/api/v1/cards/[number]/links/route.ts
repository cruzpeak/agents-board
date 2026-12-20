import { linksPut } from '@/lib/agent-api/handlers'
import { writeRoute } from '@/lib/agent-api/write-frame'

// PUT /api/v1/cards/{n}/links (specs/features/agents.md, "Writes"). Only PUT is exported: Next answers other methods with 405. A write method
// is a `writeRoute` (the write frame), never an `agentRoute`.

export const dynamic = 'force-dynamic'
export const maxDuration = 30

export const PUT = writeRoute<{ number: string }>('set-links', linksPut)
