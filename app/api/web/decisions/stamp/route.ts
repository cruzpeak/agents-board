import { liveAnswer } from '@/lib/live/answer'
import { loadDecisionsLive } from '@/lib/live/loaders'

// The open Decisions page asks this every few seconds whether it is out of date (specs/features/threads.md, "Pages that refresh"). The
// browser's own read with the cookie session: no token, no CORS. The body is the stamp of the listed Decisions and the header counts.

export const dynamic = 'force-dynamic'

export async function GET() {
  return liveAnswer('decisions', () => loadDecisionsLive())
}
