import { KEY_MESSAGE, parseIdempotencyKey } from '../idempotency'
import { parseCardNumber } from '../input'

// The arguments of a write tool, split into the three things the write frame takes apart (specs/features/agents.md, "The MCP
// server"): the numbers REST has in its path, the idempotency key REST has in a header, and the rest, which is exactly the body REST
// would read and goes to the same `parse…Body` function. The order of the checks is REST's: the numbers first (a refusal that
// reaches no database and writes no call-log row), then the key (400 `invalid`), then the body (in `prepareWrite`). Pure.

/** A number a write tool takes besides its body: which argument, which slot of the request hash it fills, and what a malformed one answers. */
export type NumberArgument = {
  name: 'card' | 'criterion' | 'question' | 'decision' | 'entry'
  slot: 'card' | 'criterion' | 'entry'
  /** What REST answers for a malformed path number of this kind: the 404 of the card (or criterion, or inbox item) or the data layer's 422. */
  miss: 'not-found' | 'not-a-question' | 'not-a-decision'
}

export const CARD_ARGUMENT: NumberArgument = { name: 'card', slot: 'card', miss: 'not-found' }
export const CRITERION_ARGUMENT: NumberArgument = { name: 'criterion', slot: 'criterion', miss: 'not-found' }
export const QUESTION_ARGUMENT: NumberArgument = { name: 'question', slot: 'entry', miss: 'not-a-question' }
export const DECISION_ARGUMENT: NumberArgument = { name: 'decision', slot: 'entry', miss: 'not-a-decision' }
export const ENTRY_ARGUMENT: NumberArgument = { name: 'entry', slot: 'entry', miss: 'not-found' }

export type WriteArgs = {
  card: number | null
  criterion?: number
  entry?: number
  key: string
  /** The arguments that are neither a number nor the key: the body REST would have read, in a fresh object. */
  rest: Record<string, unknown>
}

export type WriteArgsResult =
  | { ok: true; args: WriteArgs }
  /** A number is not one: REST's refusal for that path number, with the same bytes as a card that does not exist. */
  | { ok: false; reason: 'miss'; miss: NumberArgument['miss'] }
  | { ok: false; reason: 'invalid'; fields: Record<string, string> }

/** The number REST's path rule accepts (`parseCardNumber`: digits, no leading zero, 1 to 2147483647), from a JSON integer only. */
function numberOf(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) ? parseCardNumber(String(value)) : null
}

/**
 * Splits a tool's `arguments`. `rest` is built key by key with `defineProperty` (never a spread, never an assignment that could hit
 * `__proto__`), so what the REST parse function sees is the same plain object a JSON body would give, whatever the keys are; an own
 * `__proto__`, `constructor` or `prototype` stays in it for `refuseDangerousKeys` to refuse.
 */
export function splitWriteArguments(raw: unknown, numbers: readonly NumberArgument[]): WriteArgsResult {
  const args: Record<string, unknown> = typeof raw === 'object' && raw !== null && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {}

  const found: { card: number | null; criterion?: number; entry?: number } = { card: null }
  for (const spec of numbers) {
    const n = Object.prototype.hasOwnProperty.call(args, spec.name) ? numberOf(args[spec.name]) : null
    if (n === null) return { ok: false, reason: 'miss', miss: spec.miss }
    found[spec.slot] = n
  }

  const key = parseIdempotencyKey(typeof args.idempotencyKey === 'string' ? args.idempotencyKey : null)
  if (key === null) return { ok: false, reason: 'invalid', fields: { idempotencyKey: KEY_MESSAGE } }

  const own = new Set<string>(['idempotencyKey', ...numbers.map((n) => n.name)])
  const rest: Record<string, unknown> = {}
  for (const name of Object.keys(args)) {
    if (own.has(name)) continue
    Object.defineProperty(rest, name, { value: args[name], enumerable: true, writable: true, configurable: true })
  }
  return { ok: true, args: { ...found, key, rest } }
}
