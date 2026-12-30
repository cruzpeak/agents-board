import { z } from 'zod'
import { CURSOR_MAX_CHARS, LIST_CURSOR_MAX_CHARS, decodeCardsCursor, decodeCriteriaCursor, decodeCursor } from './cursor'

// Query strings and path numbers of the REST API, checked with zod before any database read (specs/features/agents.md, "Query strings").
// Pure. A parameter nobody declared is refused, so a typo (`waitng=me`) never silently lists everything and a `project=` or
// `slug=` is never read: the token's project is the only scope.

const VERSION_MAX = 2147483647

const STAGE_KEY = z
  .string()
  .max(40)
  .regex(/^[a-z0-9]+(-[a-z0-9]+)*$/)
const NUMBER_TEXT = (max: number, pattern: RegExp) => z.string().regex(pattern).refine((v) => Number(v) <= max)

type ParamSpec = { schema: z.ZodType<unknown>; message: string }
type Params = Readonly<Record<string, ParamSpec>>

export const AFTER_MESSAGE = 'Give the next value of an earlier answer, unchanged.'

/**
 * The `after` of a path: a cursor of that path's own kind. Its length, characters, text and numbers are all checked here, before
 * any read, so a data function only ever sees a good one; a cursor of another read, another version or any other shape is the same
 * refusal, with the same message. The length is checked first, so a long value is never decoded.
 */
const afterOf = (kind: 'inbox' | 'cards' | 'criteria'): ParamSpec => {
  const decode = kind === 'inbox' ? decodeCursor : kind === 'cards' ? decodeCardsCursor : decodeCriteriaCursor
  const max = kind === 'inbox' ? CURSOR_MAX_CHARS : LIST_CURSOR_MAX_CHARS
  return { schema: z.string().max(max).refine((v) => decode(v) !== null), message: AFTER_MESSAGE }
}

const STAGE: ParamSpec = { schema: STAGE_KEY, message: 'Give a stage key, such as in-development.' }
const WAITING: ParamSpec = { schema: z.literal('me'), message: 'The only value is me.' }
const SINCE: ParamSpec = { schema: NUMBER_TEXT(VERSION_MAX, /^(0|[1-9][0-9]{0,9})$/), message: 'Give an entry number, 0 or more.' }
const LIMIT: ParamSpec = { schema: NUMBER_TEXT(100, /^[1-9][0-9]{0,2}$/), message: 'Give a number from 1 to 100.' }

export type QueryResult<N extends string = string> = { ok: true; values: Partial<Record<N, string>> } | { ok: false; fields: Record<string, string> }

const SAFE_NAME = /^[A-Za-z0-9_.-]{1,40}$/

/**
 * Reads `search` against the parameters `allowed` for the path (in the order given). Unknown parameter: `fields.query` (the name is
 * echoed only when it is plain, so nothing odd is reflected). Repeated parameter, even with the same value: `fields.<name>`.
 * A value that does not fit its schema: `fields.<name>`. All of them are reported together. Names are case-sensitive and values are
 * taken as `URLSearchParams` decodes them. No object is built from a name before it is known to be allowed.
 */
export function parseQuery<P extends Params>(search: URLSearchParams, params: P): QueryResult<keyof P & string> {
  type Name = keyof P & string
  const allowed = Object.keys(params) as Name[]
  const fields: Record<string, string> = {}
  const seen = new Map<Name, string[]>()
  for (const [name, value] of search) {
    if (!(allowed as readonly string[]).includes(name)) {
      if (fields.query === undefined) {
        const list = allowed.length === 0 ? 'This path takes no parameters.' : `This path takes: ${allowed.join(', ')}.`
        fields.query = allowed.length === 0 ? list : SAFE_NAME.test(name) ? `Unknown parameter "${name}". ${list}` : `Unknown parameter. ${list}`
      }
      continue
    }
    const known = name as Name
    seen.set(known, [...(seen.get(known) ?? []), value])
  }
  const values: Partial<Record<Name, string>> = {}
  for (const name of allowed) {
    const given = seen.get(name)
    if (given === undefined) continue
    if (given.length > 1) {
      fields[name] = 'Give this parameter once.'
      continue
    }
    const spec = params[name]!
    if (spec.schema.safeParse(given[0]).success) values[name] = given[0]
    else fields[name] = spec.message
  }
  if (Object.keys(fields).length > 0) return { ok: false, fields }
  return { ok: true, values }
}

/** The parameters each endpoint takes, each with its own check (the order is the order the refusal lists them in). */
export const QUERY = {
  me: {},
  cards: { stage: STAGE, waiting: WAITING, limit: LIMIT, after: afterOf('cards') },
  card: {},
  criteria: { limit: LIMIT, after: afterOf('criteria') },
  entries: { since: SINCE, limit: LIMIT },
  inbox: { after: afterOf('inbox'), limit: LIMIT },
  /** A write takes no query parameter. */
  write: {},
} as const satisfies Record<string, Params>

/**
 * The card number of a path (`/cards/{n}`): digits only, no leading zero (one card has one address), at most 2147483647. Anything
 * else (`0`, `007`, `-1`, `+1`, `1.0`, `1e3`, a space, non-ASCII digits, an empty segment) names no card, so it is null and the
 * caller answers the same 404 as for a card that does not exist.
 */
export function parseCardNumber(raw: string | undefined): number | null {
  if (typeof raw !== 'string' || !/^[1-9][0-9]{0,9}$/.test(raw)) return null
  const n = Number(raw)
  return n <= VERSION_MAX ? n : null
}
