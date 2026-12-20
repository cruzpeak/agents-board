import { criterionDelete, criterionPatch } from '@/lib/agent-api/handlers'
import { writeRoute } from '@/lib/agent-api/write-frame'

// PATCH and DELETE /api/v1/cards/{n}/criteria/{k} (specs/features/agents.md, "Writes"). Only these two are exported: Next answers other methods
// with 405. The DELETE takes a required JSON body (`baseVersion`). A write method is a `writeRoute` (the write frame), never an
// `agentRoute`.

export const dynamic = 'force-dynamic'
export const maxDuration = 30

export const PATCH = writeRoute<{ number: string; criterion: string }>('edit-criterion', criterionPatch)
export const DELETE = writeRoute<{ number: string; criterion: string }>('remove-criterion', criterionDelete)
