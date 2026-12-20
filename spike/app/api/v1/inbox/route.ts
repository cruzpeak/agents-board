import { requireActor } from '@/lib/auth'
import { json } from '@/lib/http'
import * as ops from '@/lib/ops'

export const dynamic = 'force-dynamic'

export async function GET(req: Request) {
  const actor = requireActor(req)
  if (actor instanceof Response) return actor
  return json({ actor, items: await ops.inbox(actor) })
}
