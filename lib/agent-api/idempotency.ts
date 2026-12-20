import { createHash } from 'node:crypto'

// The Idempotency-Key header and the hash of a request (specs/features/agents.md, "Writes"). Pure: no database, no `server-only`.

/** 8 to 128 characters; a UUID fits. Two headers are joined by Node with `, ` and so never match. */
export const KEY_PATTERN = /^[A-Za-z0-9_.:-]{8,128}$/

export const KEY_MESSAGE =
  'Send an Idempotency-Key header: 8 to 128 characters from A-Z a-z 0-9 _ . : -, new for each request.'

/** The key from the header, or null when it is missing, empty or does not match the pattern. */
export function parseIdempotencyKey(header: string | null): string | null {
  return header !== null && KEY_PATTERN.test(header) ? header : null
}

/** JSON with object keys sorted at every depth and arrays in order, no whitespace. Only JSON values (as `JSON.parse` makes them). */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map((v) => canonicalJson(v === undefined ? null : v)).join(',')}]`
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`
}

/**
 * The hash that says two requests are the same: SHA-256 (lowercase hex) of `canonicalJson({ op, path, body })`.
 *   - `op` is the operation name; `path` is `{ card }`, plus `criterion` (the `{k}` of a criterion route) or `entry` (the `{m}` of a
 *     question or Decision route) when the route has one. `canonicalJson` drops a key whose value is `undefined`, so a request
 *     without a second number hashes exactly as it did before there was one.
 *   - `body` is the strict schema's OUTPUT (defaults applied, an absent optional field absent). Neither the key, the token, a header
 *     nor a query value goes into it.
 *   - Numbers are integers that the schema bounded: `JSON.parse` reads 7, 7.0 and 7e0 as one number and `JSON.stringify` writes 7.
 *   - Arrays keep their order (a Decision's options: position is meaning); object keys are sorted at every depth.
 *   - Strings are hashed as sent: no trimming, no Unicode normalisation, no case folding. `""` and `null` differ, and so do an
 *     absent field and `null` where the schema keeps them apart. The hash compares requests, not outcomes.
 */
export function requestHash(request: { op: string; card: number | null; criterion?: number; entry?: number; body: unknown }): string {
  const path = { card: request.card, criterion: request.criterion, entry: request.entry }
  return createHash('sha256').update(canonicalJson({ op: request.op, path, body: request.body })).digest('hex')
}
