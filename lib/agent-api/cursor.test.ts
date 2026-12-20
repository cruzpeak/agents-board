import { describe, expect, it } from 'vitest'
import { CURSOR_MAX_CHARS, decodeCursor, encodeCursor } from './cursor'

// The inbox cursor (task A8b): opaque, versioned, checked whole before the data function sees it. Pure.

const AT = '2026-12-12T10:00:00.123456Z'
const raw = (text: string) => Buffer.from(text, 'utf8').toString('base64url')
const good = (over: { at?: string; card?: string | number; entry?: string | number; v?: string } = {}) =>
  raw(`${over.v ?? 'v1'}|${over.at ?? AT}|${over.card ?? 12}|${over.entry ?? 41}`)

describe('encodeCursor and decodeCursor', () => {
  it('round-trips, microseconds kept', () => {
    const c = { at: AT, card: 12, entry: 41 }
    const next = encodeCursor(c)
    expect(next).toMatch(/^[A-Za-z0-9_-]+$/)
    expect(next).not.toContain('=')
    expect(decodeCursor(next)).toEqual(c)
    expect(decodeCursor(encodeCursor({ at: '2026-01-01T00:00:00.000001Z', card: 2147483647, entry: 1 }))).toEqual({ at: '2026-01-01T00:00:00.000001Z', card: 2147483647, entry: 1 })
  })

  it('an honest cursor is far below the length limit', () => {
    expect(encodeCursor({ at: AT, card: 2147483647, entry: 2147483647 }).length).toBeLessThanOrEqual(70)
    expect(CURSOR_MAX_CHARS).toBe(120)
  })

  it('refuses what is not a string, and an empty one', () => {
    for (const bad of [undefined, null, 1, {}, [], '']) expect(decodeCursor(bad)).toBeNull()
  })

  it('refuses text that is not base64url, padding, a stray or missing trailing character, and the standard alphabet', () => {
    const next = good()
    expect(decodeCursor(next)).not.toBeNull()
    expect(decodeCursor(`${next}=`)).toBeNull()
    expect(decodeCursor(`${next}==`)).toBeNull()
    expect(decodeCursor(`${next}A`)).toBeNull()
    // A cut that leaves no whole cursor is refused. (A cut of one character from the entry number leaves a well-formed cursor with
    // a shorter number: it is only a position in the caller's own rows, which is all a cursor ever is.)
    for (const cut of [2, 3, 10, 30, next.length - 1]) expect(decodeCursor(next.slice(0, next.length - cut)), `cut ${cut}`).toBeNull()
    expect(decodeCursor(` ${next}`)).toBeNull()
    expect(decodeCursor(`${next}\n`)).toBeNull()
    expect(decodeCursor(next.replace(/[A-Za-z0-9]/, '+'))).toBeNull()
    expect(decodeCursor(next.replace(/[A-Za-z0-9]/, '/'))).toBeNull()
    expect(decodeCursor(`${next}%41`)).toBeNull()
    // The text of an honest cursor in plain form is not a cursor.
    expect(decodeCursor(`v1|${AT}|12|41`)).toBeNull()
  })

  it('refuses a cursor whose last character carries stray bits (another spelling of the same bytes)', () => {
    // 37 bytes: the last group holds one byte in two characters, and the last character's low four bits are spare (zero).
    const next = good({ card: 123 })
    expect(Buffer.from(next, 'base64url')).toHaveLength(37)
    expect(decodeCursor(next)).not.toBeNull()
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'
    const spare = alphabet[alphabet.indexOf(next[next.length - 1]!) | 1]!
    const spelled = next.slice(0, -1) + spare
    expect(Buffer.from(spelled, 'base64url').equals(Buffer.from(next, 'base64url'))).toBe(true) // the same bytes...
    expect(decodeCursor(spelled)).toBeNull() // ...but not a cursor we made
  })

  it('refuses another version, a missing or extra part, and any other separator', () => {
    for (const bad of [
      good({ v: 'v2' }),
      good({ v: 'V1' }),
      raw(`v1|${AT}|12`),
      raw(`v1|${AT}|12|41|7`),
      raw(`v1|${AT}|12|41|`),
      raw(`${AT}|12|41`),
      raw(`v1,${AT},12,41`),
      raw(`v1|${AT}|12|41\n`),
      raw(` v1|${AT}|12|41`),
    ]) expect(decodeCursor(bad), bad).toBeNull()
  })

  it('refuses numbers with a leading zero, zero, a sign, a fraction, text or an int4 overflow', () => {
    for (const bad of ['0', '007', '-1', '+1', '1.0', '1e3', 'x', '', '2147483648', '99999999999', '٣']) {
      expect(decodeCursor(good({ card: bad })), `card ${bad}`).toBeNull()
      expect(decodeCursor(good({ entry: bad })), `entry ${bad}`).toBeNull()
    }
    expect(decodeCursor(good({ card: 2147483647, entry: 2147483647 }))).not.toBeNull()
  })

  it('refuses a time that is not in the exact format, or that does not exist', () => {
    for (const at of [
      '2026-12-12T10:00:00.123Z', // milliseconds only
      '2026-12-12T10:00:00Z',
      '2026-12-12T10:00:00.1234567Z',
      '2026-12-12 10:00:00.123456Z',
      '2026-12-12T10:00:00.123456+00:00',
      '2026-12-12T10:00:00.123456',
      '2026-12-12T10:00:00.123456z',
      '26-12-12T10:00:00.123456Z',
      '2026-13-12T10:00:00.123456Z', // month 13
      '2026-00-12T10:00:00.123456Z',
      '2026-12-32T10:00:00.123456Z',
      '2026-02-30T10:00:00.123456Z',
      '2026-12-12T24:00:00.123456Z',
      '2026-12-12T10:60:00.123456Z',
      '2026-12-12T10:00:60.123456Z',
      '0000-12-12T10:00:00.123456Z',
      '1969-12-31T23:59:59.999999Z',
      "2026-12-12T10:00:00.123456Z'; drop table notifications; --",
      '２０２６-12-12T10:00:00.123456Z',
    ]) expect(decodeCursor(good({ at })), at).toBeNull()
  })

  it('refuses an oversized cursor by its length before decoding it', () => {
    const long = 'A'.repeat(CURSOR_MAX_CHARS + 1)
    expect(decodeCursor(long)).toBeNull()
    expect(decodeCursor('A'.repeat(CURSOR_MAX_CHARS))).toBeNull() // at the limit, still not a cursor
    // A cursor padded with a long run of a valid spelling is refused by length alone.
    expect(decodeCursor(good() + 'A'.repeat(CURSOR_MAX_CHARS))).toBeNull()
    let decoded = false
    const spy = Buffer.from.bind(Buffer)
    const original = Buffer.from
    Buffer.from = ((...args: Parameters<typeof Buffer.from>) => {
      decoded = true
      return spy(...args)
    }) as typeof Buffer.from
    try {
      expect(decodeCursor('B'.repeat(10_000))).toBeNull()
    } finally {
      Buffer.from = original
    }
    expect(decoded).toBe(false)
  })

  it('refuses text that decodes to other bytes (not UTF-8, a NUL, a lone high byte)', () => {
    for (const bytes of [Buffer.from([0xff, 0xfe, 0xfd]), Buffer.from(`v1|${AT}|12|4\u0000`), Buffer.from(`v1|${AT}|12|41`).subarray(0, 20)]) {
      expect(decodeCursor(bytes.toString('base64url'))).toBeNull()
    }
  })
})
