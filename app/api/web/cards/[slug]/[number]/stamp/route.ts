import { liveAnswer } from '@/lib/live/answer'
import { loadCardLive } from '@/lib/live/loaders'

// The open card page asks this every few seconds whether it is out of date (specs/features/threads.md, "Live updates"). `/api/web/` is for
// the browser's own reads with the cookie session: no token, no CORS. The proxy answers 401 when nobody is signed in, and the loader
// checks the user again (`requireUser`), so a missing or disabled user ends in a redirect, which the poller treats as "stop". The body
// is the card's stamp, its last entry and the header counts (`forYou`).

export const dynamic = 'force-dynamic'

export async function GET(_request: Request, { params }: { params: Promise<{ slug: string; number: string }> }) {
  return liveAnswer('card', async () => {
    const { slug, number } = await params
    return loadCardLive(slug, number)
  })
}
