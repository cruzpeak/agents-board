import { z } from 'zod'
import { requireActor } from '@/lib/auth'
import { json } from '@/lib/http'
import * as ops from '@/lib/ops'

export const dynamic = 'force-dynamic'

const Post = z.object({
  body: z.string().min(1),
  to: z.string().optional(),
  reply_to: z.number().int().optional(),
  nonce: z.string().optional(),
})
const Get = z.object({ since: z.coerce.number().int().min(0).optional() })

export async function GET(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const actor = requireActor(req)
  if (actor instanceof Response) return actor
  const { id } = await ctx.params
  const p = Get.safeParse(Object.fromEntries(new URL(req.url).searchParams))
  if (!p.success) return json({ error: p.error.issues }, { status: 400 })
  return json({ messages: await ops.getMessages(id, p.data.since) })
}

export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const actor = requireActor(req)
  if (actor instanceof Response) return actor
  const { id } = await ctx.params
  const payload = await req.json().catch(() => null)
  const p = Post.safeParse(payload)
  if (!p.success) return json({ error: p.error.issues }, { status: 400 })
  const row = await ops.postMessage(actor, { card_id: id, ...p.data })
  return json({ id: row.id, at: row.at }, { status: 201 })
}
