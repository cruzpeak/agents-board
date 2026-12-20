import { sql } from 'drizzle-orm'
import { describeDbError, secretsFromUrl } from '@/lib/db/connection'
import { getDb } from '@/lib/db/client'
import { peekDatabaseUrl } from '@/lib/env'

export const dynamic = 'force-dynamic'

const headers = { 'Cache-Control': 'no-store' }

export async function GET() {
  try {
    await getDb().execute(sql`select 1`)
    return Response.json({ ok: true }, { headers })
  } catch (error) {
    // The response says nothing. The log line carries name, code and message
    // with the host, user and password removed.
    console.error(`health check failed: ${describeDbError(error, secretsFromUrl(peekDatabaseUrl()))}`)
    return Response.json({ ok: false }, { status: 503, headers })
  }
}
