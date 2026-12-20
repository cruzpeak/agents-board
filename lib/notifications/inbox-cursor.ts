// The position of a page of the owner's inbox page (specs/features/threads.md, "The owner's inbox"). Pure: no database and no `server-only`.
//
// `?before=` is the base64url (no padding) of `v1|<at>|<id>`: where the last item of the page before sat in the page's order
// (`created_at` with microseconds in UTC, then the notification's id, both descending). It is opaque to the person ("Show older
// items" carries it unchanged) and only positions a page: the query always re-applies the signed-in user, so a cursor copied from
// another person's session pages only the caller's own rows. Like the agents' cursor (lib/agent-api/cursor.ts), every cursor is
// checked before it reaches the data layer: its length before it is decoded, its characters, its exact text, the time as a real
// date and the id as a UUID. Anything else, whatever is wrong with it, is the same refusal (`null`, and the page shows the newest).

export type InboxPageCursor = { at: string /* created_at, ISO with microseconds, UTC */; id: string /* notifications.id */ }

/** The longest cursor accepted, in characters, checked before any decoding. An honest one is 80. */
export const INBOX_BEFORE_MAX_CHARS = 120

const BASE64URL = /^[A-Za-z0-9_-]+$/
const TEXT = /^v1\|(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})\.(\d{6})Z\|([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/

/** True for a time that exists (a month 13, a day 31 of June or an hour 24 is not one) and that Postgres reads without error. */
function realTime(y: number, mo: number, d: number, h: number, mi: number, s: number): boolean {
  if (y < 1970) return false
  const t = new Date(Date.UTC(y, mo - 1, d, h, mi, s))
  return t.getUTCFullYear() === y && t.getUTCMonth() === mo - 1 && t.getUTCDate() === d && t.getUTCHours() === h && t.getUTCMinutes() === mi && t.getUTCSeconds() === s
}

/** The parts of a cursor text as a checked cursor, or null. */
function fromText(text: string): InboxPageCursor | null {
  const m = TEXT.exec(text)
  if (!m) return null
  const [y, mo, d, h, mi, s] = [m[1], m[2], m[3], m[4], m[5], m[6]].map(Number) as [number, number, number, number, number, number]
  if (!realTime(y, mo, d, h, mi, s)) return null
  return { at: `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}.${m[7]}Z`, id: m[8]! }
}

/** True when `c` is exactly a cursor this module could have made: the data layer checks it again, whatever called it. */
export function isInboxPageCursor(c: unknown): c is InboxPageCursor {
  if (typeof c !== 'object' || c === null) return false
  const { at, id } = c as Record<string, unknown>
  return typeof at === 'string' && typeof id === 'string' && fromText(`v1|${at}|${id}`) !== null
}

/** The `before` parameter for the item whose position is `c`. */
export function inboxBeforeParam(c: InboxPageCursor): string {
  return Buffer.from(`v1|${c.at}|${c.id}`, 'utf8').toString('base64url')
}

/** The cursor a `?before=` carries, or null for anything that is not exactly one `inboxBeforeParam` made (a repeated parameter included). */
export function parseInboxBefore(raw: unknown): InboxPageCursor | null {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > INBOX_BEFORE_MAX_CHARS || !BASE64URL.test(raw)) return null
  const bytes = Buffer.from(raw, 'base64url')
  // The same text must encode back to the same characters: no padding, no stray trailing bits, no other spelling of one value.
  if (bytes.toString('base64url') !== raw) return null
  return fromText(bytes.toString('utf8'))
}
