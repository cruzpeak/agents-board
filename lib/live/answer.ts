import 'server-only'
import { unstable_rethrow } from 'next/navigation'
import { describeDbError } from '@/lib/db/connection'

// How the four stamp routes answer (task A9b, specs/features/threads.md, "Pages that refresh"). One place, so every route answers a miss with the
// same bytes and the same headers, and an error with the same 503. No data module is imported here and no route holds this logic itself.

const HEADERS = { 'Cache-Control': 'no-store' }

type Read = { ok: true; value: unknown } | { ok: false; reason: string }

/**
 * Runs one loader and answers: 200 with its value, 404 `{}` for every miss (unknown, invisible, archived project, malformed address:
 * the same bytes and headers, so nothing tells them apart), 503 `{}` with one redacted log line for anything unexpected, a cancelled
 * statement (57014) included. The redirect of `requireUser` (no user row, disabled user) leaves as it is: the poller treats it as "stop".
 */
export async function liveAnswer(name: string, run: () => Promise<Read>): Promise<Response> {
  try {
    const result = await run()
    if (!result.ok) return Response.json({}, { status: 404, headers: HEADERS })
    return Response.json(result.value, { headers: HEADERS })
  } catch (error) {
    // The redirect of `requireUser` (and Next's other internal errors) must go through.
    unstable_rethrow(error)
    // Name and code only: the message of a failed or cancelled statement holds nothing the log needs.
    console.error(`${name} stamp failed: ${describeDbError(error, null)}`)
    return Response.json({}, { status: 503, headers: HEADERS })
  }
}
