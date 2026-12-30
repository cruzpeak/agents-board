import { AFTER_MESSAGE, QUERY, parseCardNumber, parseQuery } from '../input'
import { decodeCardsCursor, decodeCriteriaCursor, decodeCursor } from '../cursor'
import type { Cursor, CriteriaCursor } from '../cursor'
import { LONG_TEXT_FIELDS, type LongTextField } from './results'
import { FIELD_MESSAGE } from './text'

// The arguments of a read tool, checked with the SAME rules as the REST path and query (specs/features/agents.md, "Query strings"):
// the list arguments are turned into the strings `parseQuery` takes and parsed by it with the same `QUERY.*` spec, the card number is
// checked like a path number, and what fails answers what REST answers. The SDK does not validate arguments (its message would be
// its own); this does, before any database read. Pure.

export type ReadArgsSpec = {
  /** Which REST query spec the list arguments follow. */
  query: keyof typeof QUERY
  /** The list arguments this tool takes, besides `card` and `field`. `waitingOnMe` is `waiting=me` for REST. */
  names: readonly ('stage' | 'waitingOnMe' | 'after' | 'limit' | 'since')[]
  card: boolean
  field: boolean
}

export type ReadArgs = {
  /** The values `parseQuery` accepted (strings, as REST has them). */
  values: Partial<Record<string, string>>
  waitingOnMe: boolean
  card: number | null
  field: LongTextField | null
}

export type ReadArgsResult =
  | { ok: true; args: ReadArgs }
  | { ok: false; reason: 'invalid'; fields: Record<string, string> }
  /** The card number is not one (the same 404 as a malformed path number, with the same bytes as a card that does not exist). */
  | { ok: false; reason: 'not-found' }

/** The two list arguments that are JSON integers (the rest are strings): `limit` and `since`. */
const INTEGER_ARGUMENTS: ReadonlySet<string> = new Set(['limit', 'since'])

/**
 * A list argument as the string `parseQuery` reads. A JSON integer for `limit` and `since`, a string for the others, as each tool's
 * schema says; anything else (`"5"` for a limit, a number for a cursor, null) is the empty string, which no query spec accepts, so
 * the refusal is REST's own for that parameter.
 */
function asParam(name: string, value: unknown): string {
  if (INTEGER_ARGUMENTS.has(name)) return typeof value === 'number' && Number.isSafeInteger(value) ? String(value) : ''
  return typeof value === 'string' ? value : ''
}

const has = (o: object, key: string) => Object.prototype.hasOwnProperty.call(o, key)

export function parseReadArguments(raw: unknown, spec: ReadArgsSpec): ReadArgsResult {
  const args: Record<string, unknown> = typeof raw === 'object' && raw !== null && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {}
  const allowed = [...(spec.card ? ['card'] : []), ...(spec.field ? ['field'] : []), ...spec.names]
  const fields: Record<string, string> = {}

  // An argument nobody declared is refused (`project`, `slug`, a typo): the token's project is the only scope. The name is echoed
  // only when it is plain, as `parseQuery` does.
  for (const key of Object.keys(args)) {
    if (allowed.includes(key)) continue
    const list = allowed.length === 0 ? 'This tool takes no arguments.' : `This tool takes: ${allowed.join(', ')}.`
    fields.query = allowed.length === 0 ? list : /^[A-Za-z0-9_.-]{1,40}$/.test(key) ? `Unknown argument "${key}". ${list}` : `Unknown argument. ${list}`
    break
  }

  let waitingOnMe = false
  if (spec.names.includes('waitingOnMe') && has(args, 'waitingOnMe')) {
    if (typeof args.waitingOnMe === 'boolean') waitingOnMe = args.waitingOnMe
    else fields.waitingOnMe = 'Give true or false.'
  }

  const search = new URLSearchParams()
  for (const name of spec.names) {
    if (name === 'waitingOnMe' || !has(args, name)) continue
    search.set(name, asParam(name, args[name]))
  }
  if (waitingOnMe) search.set('waiting', 'me')
  const query = parseQuery(search, QUERY[spec.query])
  if (!query.ok) for (const [name, message] of Object.entries(query.fields)) fields[name] = message

  let field: LongTextField | null = null
  if (spec.field) {
    const given = args.field
    const found = LONG_TEXT_FIELDS.find((f) => f === given)
    if (found === undefined) fields.field = FIELD_MESSAGE
    else field = found
  }

  if (Object.keys(fields).length > 0) return { ok: false, reason: 'invalid', fields }

  let card: number | null = null
  if (spec.card) {
    const given = args.card
    card = typeof given === 'number' && Number.isSafeInteger(given) ? parseCardNumber(String(given)) : null
    if (card === null) return { ok: false, reason: 'not-found' }
  }
  return { ok: true, args: { values: query.ok ? query.values : {}, waitingOnMe, card, field } }
}

/** `after` as the data layer takes it. `parseQuery` only lets a cursor through that decodes, so null here is a programming error: the same refusal. */
export function decodeAfter(kind: 'inbox', value: string | undefined): { ok: true; cursor: Cursor | undefined } | { ok: false; fields: Record<string, string> }
export function decodeAfter(kind: 'cards', value: string | undefined): { ok: true; cursor: number | undefined } | { ok: false; fields: Record<string, string> }
export function decodeAfter(kind: 'criteria', value: string | undefined): { ok: true; cursor: CriteriaCursor | undefined } | { ok: false; fields: Record<string, string> }
export function decodeAfter(kind: 'inbox' | 'cards' | 'criteria', value: string | undefined): { ok: boolean; cursor?: unknown; fields?: Record<string, string> } {
  if (value === undefined) return { ok: true, cursor: undefined }
  const cursor = kind === 'inbox' ? decodeCursor(value) : kind === 'cards' ? decodeCardsCursor(value) : decodeCriteriaCursor(value)
  return cursor === null ? { ok: false, fields: { after: AFTER_MESSAGE } } : { ok: true, cursor }
}
