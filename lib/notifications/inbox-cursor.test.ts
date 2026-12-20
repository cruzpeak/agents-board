import { describe, expect, it, vi } from 'vitest'
import { INBOX_BEFORE_MAX_CHARS, inboxBeforeParam, isInboxPageCursor, parseInboxBefore } from './inbox-cursor'

const cursor = { at: '2026-12-15T10:00:00.123456Z', id: '3f1c9a52-5b1e-4d0c-9a4e-0b7f6d2a1c11' }
const encode = (text: string) => Buffer.from(text, 'utf8').toString('base64url')

describe('the inbox page cursor', () => {
  it('round-trips', () => {
    expect(parseInboxBefore(inboxBeforeParam(cursor))).toEqual(cursor)
    expect(inboxBeforeParam(cursor).length).toBeLessThan(INBOX_BEFORE_MAX_CHARS)
  })
  it('is opaque: neither the time nor the id shows in the address', () => {
    const param = inboxBeforeParam(cursor)
    expect(param).not.toContain('2026')
    expect(param).not.toContain(cursor.id)
    expect(param).toMatch(/^[A-Za-z0-9_-]+$/)
  })
  it('refuses everything that is not exactly one it made', () => {
    const good = inboxBeforeParam(cursor)
    const text = `v1|${cursor.at}|${cursor.id}`
    const bad: unknown[] = [
      undefined,
      null,
      '',
      [],
      [good],
      [good, good],
      42,
      `${good}=`,
      `${good}A`,
      good.slice(0, -2),
      'a'.repeat(INBOX_BEFORE_MAX_CHARS + 1),
      '../..',
      '%2e%2e',
      "' or 1=1 --",
      encode('v2|' + text.slice(3)),
      encode(text.replace('.123456Z', 'Z')),
      encode(text.replace('.123456Z', '.123Z')),
      encode(text.replace('2026-12-15', '2026-13-15')),
      encode(text.replace('2026-12-15', '2026-02-31')),
      encode(text.replace('T10:00', 'T24:00')),
      encode(text.replace('2026', '1969')),
      encode(text.replace(cursor.id, cursor.id.toUpperCase())),
      encode(text.replace(cursor.id, cursor.id.slice(1))),
      encode(`${text}|extra`),
      encode(`${text} `),
      encode(text.replace('|', '||')),
    ]
    for (const value of bad) expect(parseInboxBefore(value), JSON.stringify(value)).toBeNull()
  })
  it('refuses another spelling of the same bytes: stray trailing bits in the last character', () => {
    const good = inboxBeforeParam(cursor)
    const bytes = Buffer.from(good, 'base64url')
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'
    const spellings = [...alphabet].map((ch) => good.slice(0, -1) + ch).filter((v) => v !== good && Buffer.from(v, 'base64url').equals(bytes))
    // The cursor's text is 67 bytes, 90 characters: the last character has four unused bits, so fifteen other spellings decode alike.
    expect(spellings.length).toBeGreaterThan(0)
    for (const v of spellings) expect(parseInboxBefore(v), v).toBeNull()
  })
  it('checks the length before it decodes anything', () => {
    const decode = vi.spyOn(Buffer, 'from')
    try {
      expect(parseInboxBefore('A'.repeat(INBOX_BEFORE_MAX_CHARS + 1))).toBeNull()
      expect(parseInboxBefore('A'.repeat(1_000_000))).toBeNull()
      expect(decode).not.toHaveBeenCalled()
    } finally {
      decode.mockRestore()
    }
  })
  it('isInboxPageCursor is what the data layer checks again', () => {
    expect(isInboxPageCursor(cursor)).toBe(true)
    for (const c of [null, undefined, {}, { at: cursor.at }, { id: cursor.id }, { at: 'now', id: cursor.id }, { at: cursor.at, id: 'x' }, { at: cursor.at, id: cursor.id.toUpperCase() }, 'x']) expect(isInboxPageCursor(c)).toBe(false)
  })
})
