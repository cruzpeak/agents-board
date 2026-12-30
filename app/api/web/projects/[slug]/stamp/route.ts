import { liveAnswer } from '@/lib/live/answer'
import { loadProjectLive } from '@/lib/live/loaders'

// The open board asks this every few seconds whether it is out of date (specs/features/threads.md, "Pages that refresh"). The browser's own
// read with the cookie session: no token, no CORS. The body is the project's stamp and the header counts (`forYou`).

export const dynamic = 'force-dynamic'

export async function GET(_request: Request, { params }: { params: Promise<{ slug: string }> }) {
  return liveAnswer('project', async () => {
    const { slug } = await params
    return loadProjectLive(slug)
  })
}
