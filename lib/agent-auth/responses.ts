// The answers the agent API gives when it does not return data. Pure: no server-only import, so they are unit tested. The envelope
// is spec section 11, "Errors": `{ "error": { "code", "message", ...details } }`. It lives here for both sides: authentication
// (the 401 and 503 below) and the REST frame in lib/agent-api, which builds every other error on `errorResponse` (one envelope,
// never a second one).

/** Headers every API answer carries: nothing an agent receives is cached. */
export const NO_STORE_HEADERS = { 'Cache-Control': 'no-store' } as const

/**
 * The body of every API error: `{ "error": { "code", "message", ...details } }`. A detail named `code` or `message` is dropped,
 * so a detail can never replace them.
 */
export function errorBody(code: string, message: string, details: Record<string, unknown> = {}): string {
  const { code: _code, message: _message, ...rest } = details
  return JSON.stringify({ error: { code, message, ...rest } })
}

/** An error answer: JSON, `no-store`, and any extra headers (`WWW-Authenticate`, `Retry-After`). */
export function errorResponse(
  status: number,
  code: string,
  message: string,
  details: Record<string, unknown> = {},
  headers: Record<string, string> = {},
): Response {
  return new Response(errorBody(code, message, details), {
    status,
    headers: { 'Content-Type': 'application/json', ...NO_STORE_HEADERS, ...headers },
  })
}

/**
 * 401, the same bytes and headers for every failure (missing, malformed, unknown, revoked, expired, disabled agent, a person's
 * row, archived project, removed membership), so a caller learns nothing about why. RFC 6750's `error="invalid_token"` is left
 * out on purpose: it would tell "missing" from "wrong". It never echoes the header, the token, its prefix or its hash.
 */
export function unauthorizedResponse(): Response {
  return errorResponse(401, 'unauthorized', 'Send a valid agent token as Authorization: Bearer <token>.', {}, {
    'WWW-Authenticate': 'Bearer realm="agents-board"',
  })
}

/** 503 when the database could not be reached, so an outage does not look like a revoked token. Never echoes a database message. */
export function unavailableResponse(): Response {
  return errorResponse(503, 'unavailable', 'The board is not reachable. Try again shortly.')
}
