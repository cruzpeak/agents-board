import { agentRoute } from '@/lib/agent-api/frame'
import { cardsGet, cardsPost } from '@/lib/agent-api/handlers'
import { writeRoute } from '@/lib/agent-api/write-frame'

// GET /api/v1/cards?stage=&waiting=me and POST /api/v1/cards (specs/features/agents.md, "The REST API" and "Writes"). Only these two are
// exported: Next answers other methods with 405. Every write method is a `writeRoute` (the write frame).

export const dynamic = 'force-dynamic'
export const maxDuration = 30

export const GET = agentRoute('list-cards', cardsGet)
export const POST = writeRoute('create-card', cardsPost)
