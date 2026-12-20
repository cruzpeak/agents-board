import { describe, expect, it } from 'vitest'
import { INBOX_PAGE_DEFAULT, INBOX_PAGE_MAX, inboxLimit } from './limits'

describe('inboxLimit', () => {
  it('keeps a whole number from 1 to the maximum', () => {
    expect(inboxLimit(1)).toBe(1)
    expect(inboxLimit(37)).toBe(37)
    expect(inboxLimit(INBOX_PAGE_MAX)).toBe(INBOX_PAGE_MAX)
  })

  it('clamps and truncates', () => {
    expect(inboxLimit(0)).toBe(1)
    expect(inboxLimit(-5)).toBe(1)
    expect(inboxLimit(101)).toBe(INBOX_PAGE_MAX)
    expect(inboxLimit(2.9)).toBe(2)
  })

  it('never lets NaN or an infinity reach the query: the default', () => {
    expect(inboxLimit(Number.NaN)).toBe(INBOX_PAGE_DEFAULT)
    expect(inboxLimit(Number.POSITIVE_INFINITY)).toBe(INBOX_PAGE_DEFAULT)
    expect(inboxLimit(Number.NEGATIVE_INFINITY)).toBe(INBOX_PAGE_DEFAULT)
  })
})
