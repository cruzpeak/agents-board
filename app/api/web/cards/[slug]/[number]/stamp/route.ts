import { unstable_rethrow } from 'next/navigation'
import { describeDbError, secretsFromUrl } from '@/lib/db/connection'
import { peekDatabaseUrl } from '@/lib/env'
import { loadCardStamp } from '@/lib/threads/loaders'

// The open card page asks this every few seconds whether it is out of date (specs/features/threads.md, "Live updates"). `/api/web/` is for
// the browser's own reads with the cookie session: no token, no CORS. The proxy answers 401 when nobody is signed in, and the loader
// checks the user again (`requireUser`), so a missing or disabled user ends in a redirect, which the poller treats as "stop".

export const dynamic = 'force-dynamic'

const headers = { 'Cache-Control': 'no-store' }

export async function GET(_request: Request, { params }: { params: Promise<{ slug: string; number: string }> }) {
  try {
    const { slug, number } = await params
    const result = await loadCardStamp(slug, number)
    if (!result.ok) return Response.json({}, { status: 404, headers })
    return Response.json(result.value, { headers })
  } catch (error) {
    // The redirect of `requireUser` (and Next's other internal errors) must go through.
    unstable_rethrow(error)
    console.error(`card stamp failed: ${describeDbError(error, secretsFromUrl(peekDatabaseUrl()))}`)
    return Response.json({}, { status: 503, headers })
  }
}
