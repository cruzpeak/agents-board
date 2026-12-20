const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * The value in canonical lowercase when it is a UUID string, else null. Identifiers that
 * come from a form or a session are untrusted: check them with this before a query,
 * because Postgres answers a malformed one with an error (22P02), not with "no rows".
 */
export function parseUuid(value: unknown): string | null {
  return typeof value === 'string' && UUID.test(value) ? value.toLowerCase() : null
}
