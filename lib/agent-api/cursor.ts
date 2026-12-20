// The cursor of the inbox read (specs/features/agents.md, "GET /api/v1/inbox"). Pure: no database and no `server-only`.
//
// `next` is the base64url (no padding) of `v1|<at>|<card>|<entry>`: where the last item of a page sat in the inbox's order
// (written at, card number, entry number). It is opaque to the agent ("send it back unchanged"), carries no id and nothing secret,
// and only positions a page: the data function still reads the caller's own rows in the caller's own project, so a cursor made for
// another member or another project pages only the caller's rows. Every cursor is checked here, before it reaches the data
// function: its length before it is decoded, its characters, its exact text pattern, the time as a real date and the two numbers
// as int4. Anything else, whatever is wrong with it, is the same refusal.

export type Cursor = { at: string; card: number; entry: number }

/** The longest cursor accepted, in characters, checked before any decoding. An honest one is at most 70. */
export const CURSOR_MAX_CHARS = 120

const INT4_MAX = 2_147_483_647
const BASE64URL = /^[A-Za-z0-9_-]+$/
const TEXT = /^v1\|(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})\.(\d{6})Z\|([1-9]\d{0,9})\|([1-9]\d{0,9})$/

/** True for a time that exists (a month 13, a day 31 of June or an hour 24 is not one) and that Postgres reads without error. */
function realTime(y: number, mo: number, d: number, h: number, mi: number, s: number): boolean {
  if (y < 1970) return false
  const t = new Date(Date.UTC(y, mo - 1, d, h, mi, s))
  return t.getUTCFullYear() === y && t.getUTCMonth() === mo - 1 && t.getUTCDate() === d && t.getUTCHours() === h && t.getUTCMinutes() === mi && t.getUTCSeconds() === s
}

// ---------------------------------------------------------------- the card list and the criteria list (task A8d)
// `next` of GET /cards is the base64url of `cards1|<number>` (the last card of the page, by number) and of GET /cards/{n}/criteria
// (and the card read's `criteriaNext`) the base64url of `crit1|<position>|<number>`. Same rules as the inbox's: checked before
// any read, the length before the decoding, canonical base64url, an exact text pattern, int4 numbers; each read accepts only its
// own kind, and anything else is the one refusal. A cursor holds only positions, never an id.

/** The longest cursor of these two kinds, in characters, checked before any decoding. An honest one is at most 36. */
export const LIST_CURSOR_MAX_CHARS = 64

const CARDS_TEXT = /^cards1\|([1-9]\d{0,9})$/
const CRIT_TEXT = /^crit1\|(0|[1-9]\d{0,9})\|([1-9]\d{0,9})$/

/** The text of a cursor of a list read, or null when `raw` is not canonical base64url of at most `LIST_CURSOR_MAX_CHARS` characters. */
function listCursorText(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > LIST_CURSOR_MAX_CHARS || !BASE64URL.test(raw)) return null
  const bytes = Buffer.from(raw, 'base64url')
  if (bytes.toString('base64url') !== raw) return null
  return bytes.toString('utf8')
}

export const encodeCardsCursor = (number: number): string => Buffer.from(`cards1|${number}`, 'utf8').toString('base64url')

/** The card number a `GET /cards` cursor stands for, or null for anything that is not exactly one `encodeCardsCursor` made. */
export function decodeCardsCursor(raw: unknown): number | null {
  const text = listCursorText(raw)
  const m = text === null ? null : CARDS_TEXT.exec(text)
  if (!m) return null
  const n = Number(m[1])
  return n <= INT4_MAX ? n : null
}

export type CriteriaCursor = { position: number; number: number }

export const encodeCriteriaCursor = (c: CriteriaCursor): string => Buffer.from(`crit1|${c.position}|${c.number}`, 'utf8').toString('base64url')

/** The position a criteria cursor stands for, or null for anything that is not exactly one `encodeCriteriaCursor` made. */
export function decodeCriteriaCursor(raw: unknown): CriteriaCursor | null {
  const text = listCursorText(raw)
  const m = text === null ? null : CRIT_TEXT.exec(text)
  if (!m) return null
  const position = Number(m[1])
  const number = Number(m[2])
  return position <= INT4_MAX && number <= INT4_MAX ? { position, number } : null
}

/** The cursor of an item: `at` is its `created_at` as text with microseconds in UTC (`2026-12-12T10:00:00.123456Z`). */
export function encodeCursor(c: Cursor): string {
  return Buffer.from(`v1|${c.at}|${c.card}|${c.entry}`, 'utf8').toString('base64url')
}

/** The cursor a caller sent back, or null for anything that is not exactly one `encodeCursor` made (and that fits the data layer). */
export function decodeCursor(raw: unknown): Cursor | null {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > CURSOR_MAX_CHARS || !BASE64URL.test(raw)) return null
  const bytes = Buffer.from(raw, 'base64url')
  // The same text must encode back to the same characters: no padding, no stray trailing bits, no other spelling of one value.
  if (bytes.toString('base64url') !== raw) return null
  const text = bytes.toString('utf8')
  const m = TEXT.exec(text)
  if (!m) return null
  const [y, mo, d, h, mi, s] = [m[1], m[2], m[3], m[4], m[5], m[6]].map(Number) as [number, number, number, number, number, number]
  if (!realTime(y, mo, d, h, mi, s)) return null
  const card = Number(m[8])
  const entry = Number(m[9])
  if (card > INT4_MAX || entry > INT4_MAX) return null
  return { at: `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}.${m[7]}Z`, card, entry }
}
