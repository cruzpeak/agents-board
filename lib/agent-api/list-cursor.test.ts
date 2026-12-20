import { describe, expect, it, vi } from 'vitest'
import {
  LIST_CURSOR_MAX_CHARS,
  decodeCardsCursor,
  decodeCriteriaCursor,
  decodeCursor,
  encodeCardsCursor,
  encodeCriteriaCursor,
  encodeCursor,
} from './cursor'

// The cursors of the card list and the criteria list (task A8d): opaque, versioned, kind-tagged, one kind per read. Pure.

const raw = (text: string) => Buffer.from(text, 'utf8').toString('base64url')
const inbox = encodeCursor({ at: '2026-12-12T10:00:00.123456Z', card: 12, entry: 41 })

describe('the cards cursor', () => {
  it('round-trips and is short', () => {
    for (const n of [1, 12, 2147483647]) {
      const next = encodeCardsCursor(n)
      expect(next).toMatch(/^[A-Za-z0-9_-]+$/)
      expect(next).not.toContain('=')
      expect(decodeCardsCursor(next)).toBe(n)
    }
    expect(encodeCardsCursor(2147483647).length).toBeLessThanOrEqual(LIST_CURSOR_MAX_CHARS)
  })

  it('refuses, with the same null, whatever is not exactly one it made', () => {
    const next = encodeCardsCursor(12)
    const bad: [string, unknown][] = [
      ['not a string', 12],
      ['undefined', undefined],
      ['empty', ''],
      ['padded', `${next}=`],
      ['a trailing character', `${next}A`],
      ['the standard alphabet', 'a+b/'],
      ['65 characters', 'A'.repeat(65)],
      ['64 characters of noise', 'A'.repeat(64)],
      ['an inbox cursor', inbox],
      ['a criteria cursor', encodeCriteriaCursor({ position: 1, number: 1 })],
      ['another version', raw('cards2|1')],
      ['no number', raw('cards1|')],
      ['no separator', raw('cards112')],
      ['a leading zero', raw('cards1|012')],
      ['zero', raw('cards1|0')],
      ['over int4', raw('cards1|2147483648')],
      ['eleven digits', raw('cards1|12345678901')],
      ['a negative', raw('cards1|-1')],
      ['a plus', raw('cards1|+1')],
      ['a space', raw('cards1| 1')],
      ['a trailing space', raw('cards1|1 ')],
      ['a trailing newline', raw('cards1|1\n')],
      ['an extra part', raw('cards1|1|1')],
      ['unicode digits', raw('cards1|١٢')],
      ['an SQL fragment', raw("cards1|1; drop table cards")],
    ]
    for (const [what, v] of bad) expect(decodeCardsCursor(v), what).toBeNull()
  })

  it('is refused by the inbox decoder, and the inbox cursor by this one', () => {
    expect(decodeCursor(encodeCardsCursor(12))).toBeNull()
    expect(decodeCardsCursor(inbox)).toBeNull()
  })
})

describe('the criteria cursor', () => {
  it('round-trips, position 0 included, and is short', () => {
    for (const c of [
      { position: 0, number: 1 },
      { position: 7, number: 12 },
      { position: 2147483647, number: 2147483647 },
    ]) {
      const next = encodeCriteriaCursor(c)
      expect(next).not.toContain('=')
      expect(decodeCriteriaCursor(next)).toEqual(c)
    }
    expect(encodeCriteriaCursor({ position: 2147483647, number: 2147483647 }).length).toBeLessThanOrEqual(LIST_CURSOR_MAX_CHARS)
  })

  it('refuses whatever is not exactly one it made', () => {
    const next = encodeCriteriaCursor({ position: 3, number: 4 })
    const bad: [string, unknown][] = [
      ['not a string', {}],
      ['empty', ''],
      ['padded', `${next}=`],
      ['a trailing character', `${next}A`],
      ['65 characters', 'A'.repeat(65)],
      ['a cards cursor', encodeCardsCursor(5)],
      ['an inbox cursor', inbox],
      ['another version', raw('crit2|1|1')],
      ['no number', raw('crit1|1')],
      ['no position', raw('crit1||1')],
      ['a leading zero position', raw('crit1|01|1')],
      ['a leading zero number', raw('crit1|1|01')],
      ['zero number', raw('crit1|1|0')],
      ['position over int4', raw('crit1|2147483648|1')],
      ['number over int4', raw('crit1|1|2147483648')],
      ['a negative position', raw('crit1|-1|1')],
      ['an extra part', raw('crit1|1|1|1')],
      ['a space', raw('crit1|1| 1')],
      ['a trailing newline', raw('crit1|1|1\n')],
    ]
    for (const [what, v] of bad) expect(decodeCriteriaCursor(v), what).toBeNull()
  })

  it('decodes nothing of a value over the limit: the length is checked first, so a long value costs nothing', () => {
    const longs = ['A'.repeat(65), 'A'.repeat(1_000_000), `${encodeCardsCursor(1)}${'A'.repeat(60)}`]
    const honest = encodeCardsCursor(7)
    const from = vi.spyOn(Buffer, 'from')
    try {
      for (const long of longs) {
        expect(decodeCardsCursor(long)).toBeNull()
        expect(decodeCriteriaCursor(long)).toBeNull()
      }
      expect(from).not.toHaveBeenCalled()
      // A value within the limit is decoded (the spy sees it), so the check above is not blind.
      decodeCardsCursor(honest)
      expect(from).toHaveBeenCalled()
    } finally {
      from.mockRestore()
    }
  })

  it('refuses a long value whatever it would decode to', () => {
    // A well-formed text that is simply long: padded with a long number is still refused by length first.
    const long = raw(`crit1|1|${'1'.repeat(60)}`)
    expect(long.length).toBeGreaterThan(LIST_CURSOR_MAX_CHARS)
    expect(decodeCriteriaCursor(long)).toBeNull()
    expect(decodeCardsCursor(raw(`cards1|${'1'.repeat(60)}`))).toBeNull()
  })
})
