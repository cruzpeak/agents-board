import { messagesPost } from '@/lib/agent-api/handlers'
import { writeRoute } from '@/lib/agent-api/write-frame'

// POST /api/v1/cards/{n}/messages (specs/features/agents.md, "Writes"). Only POST is exported: Next answers other methods with 405. A write
// method is a `writeRoute` (the write frame), never an `agentRoute`.

export const dynamic = 'force-dynamic'
// A slow body costs at most the 10 second read deadline, so this is a ceiling, not an expectation.
export const maxDuration = 30

export const POST = writeRoute<{ number: string }>('post-comment', messagesPost)
