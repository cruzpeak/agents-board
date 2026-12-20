import { agentRoute } from '@/lib/agent-api/frame'
import { cardGet, cardPatch } from '@/lib/agent-api/handlers'
import { writeRoute } from '@/lib/agent-api/write-frame'

// GET and PATCH /api/v1/cards/{n} (specs/features/agents.md, "The REST API" and "Writes"). Only these two are exported: Next answers other
// methods with 405 (there is no DELETE of a card). A write method is a `writeRoute` (the write frame), never an `agentRoute`.

export const dynamic = 'force-dynamic'
// A slow body costs at most the 10 second read deadline, so this is a ceiling, not an expectation.
export const maxDuration = 30

export const GET = agentRoute<{ number: string }>('get-card', cardGet)
export const PATCH = writeRoute<{ number: string }>('edit-card', cardPatch)
