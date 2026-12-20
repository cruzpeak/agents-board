import { agentRoute } from '@/lib/agent-api/frame'
import { unknownPath } from '@/lib/agent-api/handlers'

// Every path under `/api/v1/` that no route serves (specs/features/agents.md, "Unknown paths"). The real routes win over this catch-all.
// Without a valid token it answers the 401 (so the set of paths is not learned without one); with one, a JSON 404. It never reads
// the body. `[...path]` needs at least one segment: `/api/v1` itself stays with the proxy. `HEAD` runs GET (Next); `OPTIONS` is
// Next's own 204 with `Allow`.

export const dynamic = 'force-dynamic'

export const GET = agentRoute<{ path: string[] }>('unknown-path', unknownPath)
export const POST = agentRoute<{ path: string[] }>('unknown-path', unknownPath)
export const PUT = agentRoute<{ path: string[] }>('unknown-path', unknownPath)
export const PATCH = agentRoute<{ path: string[] }>('unknown-path', unknownPath)
export const DELETE = agentRoute<{ path: string[] }>('unknown-path', unknownPath)
