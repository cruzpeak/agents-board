import { z } from 'zod'
import { requireActor } from '@/lib/auth'
import { json } from '@/lib/http'
import * as ops from '@/lib/ops'

export const dynamic = 'force-dynamic'
export const maxDuration = 30

const Post = z.object({
  question: z.string().min(1),
  to: z.string().min(1),
  context: z.string().optional(),
  nonce: z.string().optional(),
})

/** Same behaviour as the MCP `ask` tool, including the wake when addressed to grok-developer. */
export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const actor = requireActor(req)
  if (actor instanceof Response) return actor
  const { id } = await ctx.params
  const p = Post.safeParse(await req.json().catch(() => null))
  if (!p.success) return json({ error: p.error.issues }, { status: 400 })
  const r = await ops.ask(actor, { card_id: id, ...p.data })
  return json({ question_id: r.row.id, wake: r.wake }, { status: 201 })
}
