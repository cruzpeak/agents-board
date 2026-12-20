import { z } from 'zod'
import { requireActor } from '@/lib/auth'
import { json } from '@/lib/http'
import { getStore } from '@/lib/store'

export const dynamic = 'force-dynamic'

// order=desc returns newest first (rows[0].id / latest_id is the newest id).
// nonce optional; without it all rows are returned, paged by since (id) and limit.
const Q = z.object({
  nonce: z.string().min(1).optional(),
  since: z.coerce.number().int().min(0).optional(),
  order: z.enum(['asc', 'desc']).default('asc'),
  limit: z.coerce.number().int().min(1).max(1000).default(500),
})

export async function GET(req: Request) {
  const actor = requireActor(req, ['admin'])
  if (actor instanceof Response) return actor
  const p = Q.safeParse(Object.fromEntries(new URL(req.url).searchParams))
  if (!p.success) return json({ error: p.error.issues }, { status: 400 })
  const store = getStore()
  const rows = await store.query({ nonce: p.data.nonce, since_id: p.data.since, limit: p.data.limit, desc: p.data.order === 'desc' })
  return json({ store: store.backend, count: rows.length, last_id: rows.at(-1)?.id ?? null, latest_id: p.data.order === 'desc' ? (rows[0]?.id ?? null) : undefined, rows })
}
