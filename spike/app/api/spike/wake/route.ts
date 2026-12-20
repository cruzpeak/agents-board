import { z } from 'zod'
import { requireActor } from '@/lib/auth'
import { json } from '@/lib/http'
import { wakeBot } from '@/lib/wake'

export const dynamic = 'force-dynamic'
export const maxDuration = 30

const Body = z.object({ card_id: z.string().min(1), nonce: z.string().min(1) })

export async function POST(req: Request) {
  const actor = requireActor(req, ['admin'])
  if (actor instanceof Response) return actor
  const p = Body.safeParse(await req.json().catch(() => null))
  if (!p.success) return json({ error: p.error.issues }, { status: 400 })
  const r = await wakeBot({ card_id: p.data.card_id, event: 'spike_wake', nonce: p.data.nonce, actor })
  if (!r.configured) return json({ error: 'GROK_WEBHOOK_URL not set' }, { status: 409 })
  return json({ id: r.row!.id, http_status: r.row!.body.http_status, sent_at: r.row!.body.sent_at, error: r.row!.body.error })
}
