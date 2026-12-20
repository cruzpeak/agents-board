import { createHash } from 'node:crypto'
import { requireActor } from '@/lib/auth'
import { json } from '@/lib/http'
import { getStore } from '@/lib/store'

export const dynamic = 'force-dynamic'

/** multipart/form-data with a `file` field (and optional `nonce`). Stores filename, size and sha256 only. */
export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const actor = requireActor(req)
  if (actor instanceof Response) return actor
  const { id } = await ctx.params
  let form: FormData
  try {
    form = await req.formData()
  } catch {
    return json({ error: 'expected multipart/form-data' }, { status: 400 })
  }
  const file = form.get('file')
  if (!(file instanceof File)) return json({ error: 'missing file field "file"' }, { status: 400 })
  const buf = Buffer.from(await file.arrayBuffer())
  const sha256 = createHash('sha256').update(buf).digest('hex')
  const nonceRaw = form.get('nonce')
  const row = await getStore().insert({
    actor,
    kind: 'attachment',
    card_id: id,
    to_actor: null,
    nonce: typeof nonceRaw === 'string' && nonceRaw ? nonceRaw : null,
    body: { filename: file.name, size: buf.length, sha256 },
  })
  return json({ id: row.id, filename: file.name, size: buf.length, sha256 }, { status: 201 })
}
