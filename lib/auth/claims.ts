import type { SupabaseClient } from '@supabase/supabase-js'

// getClaims() verifies a token locally only when it is signed with an
// asymmetric key and carries a `kid`. For an HS* token, or one without a
// `kid`, it asks the Auth server (getUser) instead, and Auth accepts anything
// signed with the project's legacy JWT secret. A project that still has that
// secret would accept a token forged by anyone who holds it. So the app
// refuses every session whose token header is not asymmetric with a `kid`.
// Pure helpers below, so they can be tested without a server.

const ASYMMETRIC_ALGORITHMS = new Set(['ES256', 'ES384', 'ES512', 'RS256', 'RS384', 'RS512', 'PS256', 'PS384', 'PS512', 'EdDSA'])

export function isAsymmetricHeader(header: { alg?: unknown; kid?: unknown } | null | undefined): boolean {
  return (
    typeof header?.alg === 'string' &&
    ASYMMETRIC_ALGORITHMS.has(header.alg) &&
    typeof header.kid === 'string' &&
    header.kid.length > 0
  )
}

/** The decoded JWT header of a token, or null. Reads only; it never trusts anything. */
function peekHeader(token: string): { alg?: unknown; kid?: unknown } | null {
  try {
    const raw = token.split('.')[0]
    if (!raw) return null
    const parsed: unknown = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'))
    return typeof parsed === 'object' && parsed !== null ? parsed : null
  } catch {
    return null
  }
}

// One line per 10 seconds per server instance, so a flood of forged tokens
// cannot fill the log.
const LOG_INTERVAL_MS = 10_000
let lastLoggedAt = Number.NEGATIVE_INFINITY

function logRefusal(): void {
  const now = Date.now()
  if (now - lastLoggedAt < LOG_INTERVAL_MS) return
  lastLoggedAt = now
  console.error('refused session: token not signed with an asymmetric key')
}

/** For tests: lets the next refusal log again. */
export function resetRefusalLogLimit(): void {
  lastLoggedAt = Number.NEGATIVE_INFINITY
}

/**
 * The verified claims of the current session (or of `jwt`, for tests), or null
 * when signed out, unverifiable, or signed with a key that is not asymmetric.
 * Never throws and never logs a token.
 *
 * Two looks at the header, with different powers:
 * - Before verifying, the token is read only to REFUSE early: no `kid` or a
 *   non-asymmetric `alg` means no request to Auth at all (such a token would
 *   make getClaims() call Auth, which can hang and which accepts the legacy
 *   secret). This look can never accept anything.
 * - Acceptance comes only from the header getClaims() returns after it has
 *   verified the token.
 */
export async function readVerifiedClaims(
  supabase: Pick<SupabaseClient, 'auth'>,
  jwt?: string,
): Promise<Record<string, unknown> | null> {
  try {
    let token = jwt
    if (!token) {
      // The library's own session reading (it refreshes an expiring session).
      const { data } = await supabase.auth.getSession()
      token = data.session?.access_token
      if (!token) return null
    }
    if (!isAsymmetricHeader(peekHeader(token))) {
      logRefusal()
      return null
    }
    const result = await supabase.auth.getClaims(token)
    const data = result.data
    if (result.error || !data?.claims) return null
    if (!isAsymmetricHeader(data.header)) {
      logRefusal()
      return null
    }
    return data.claims as Record<string, unknown>
  } catch {
    return null
  }
}
