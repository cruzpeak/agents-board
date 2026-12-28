import { liveAnswer } from '@/lib/live/answer'
import { loadInboxLive } from '@/lib/live/loaders'

// The open inbox page (the newest items only) asks this every few seconds whether it is out of date (specs/features/threads.md, "Pages that
// refresh"). The browser's own read with the cookie session: no token, no CORS. No cursor: an older page is never stamped.

export const dynamic = 'force-dynamic'

export async function GET() {
  return liveAnswer('inbox', () => loadInboxLive())
}
