import { questionWithdrawPost } from '@/lib/agent-api/handlers'
import { writeRoute } from '@/lib/agent-api/write-frame'

// POST /api/v1/cards/{n}/questions/{m}/withdraw (specs/features/agents.md, "Writes"). Only POST is exported: Next answers other methods with
// 405. The body is exactly `{}`. A write method is a `writeRoute` (the write frame), never an `agentRoute`.

export const dynamic = 'force-dynamic'
export const maxDuration = 30

export const POST = writeRoute<{ number: string; entry: string }>('withdraw-question', questionWithdrawPost)
