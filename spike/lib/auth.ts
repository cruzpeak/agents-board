import { createHash, timingSafeEqual } from 'node:crypto'

export type Actor = 'claude-session' | 'grok-developer' | 'admin'

const TOKEN_ENV: Array<[string, Actor]> = [
  ['TOKEN_CLAUDE_SESSION', 'claude-session'],
  ['TOKEN_GROK_DEVELOPER', 'grok-developer'],
  ['TOKEN_ADMIN', 'admin'],
]

const digest = (s: string) => createHash('sha256').update(s).digest()

/** Bearer token -> actor. Compares fixed-length digests in constant time, never short-circuits. */
export function authenticate(req: Request): Actor | null {
  const header = req.headers.get('authorization') ?? ''
  const m = /^Bearer\s+(\S+)$/i.exec(header)
  if (!m) return null
  const given = digest(m[1])
  let found: Actor | null = null
  for (const [envName, actor] of TOKEN_ENV) {
    const expected = process.env[envName]
    if (!expected) continue
    if (timingSafeEqual(given, digest(expected)) && found === null) found = actor
  }
  return found
}

export function unauthorized(): Response {
  return Response.json({ error: 'unauthorized' }, { status: 401, headers: { 'WWW-Authenticate': 'Bearer' } })
}

/** Returns the actor, or a 401 Response. */
export function requireActor(req: Request, only?: Actor[]): Actor | Response {
  const actor = authenticate(req)
  if (!actor) return unauthorized()
  if (only && !only.includes(actor)) return Response.json({ error: 'forbidden' }, { status: 403 })
  return actor
}
