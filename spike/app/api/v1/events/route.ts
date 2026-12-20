import { z } from 'zod'
import { requireActor } from '@/lib/auth'
import { json } from '@/lib/http'
import { getStore } from '@/lib/store'

export const dynamic = 'force-dynamic'

const Q = z.object({ since: z.coerce.number().int().min(0).default(0) })

export async function GET(req: Request) {
  const actor = requireActor(req)
  if (actor instanceof Response) return actor
  const p = Q.safeParse(Object.fromEntries(new URL(req.url).searchParams))
  if (!p.success) return json({ error: p.error.issues }, { status: 400 })
  const PAGE = 500
  const rows = await getStore().query({ since_id: p.data.since, limit: PAGE + 1 })
  const has_more = rows.length > PAGE
  const events = rows.slice(0, PAGE)
  return json({ count: events.length, has_more, last_id: events.at(-1)?.id ?? null, events })
}
