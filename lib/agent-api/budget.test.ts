import { describe, expect, it } from 'vitest'
import { fitPrefix, jsonBytes } from './budget'

// The fitting helper of the read budgets (task A8d). Pure.

const item = (n: number) => 'x'.repeat(n) // JSON: n + 2 bytes (the quotes)

describe('fitPrefix', () => {
  it('keeps everything that fits, counting the commas', () => {
    const items = [item(8), item(8), item(8)] // 10 bytes each, 2 commas
    expect(fitPrefix(items, { baseBytes: 2, maxBytes: 2 + 30 + 2, atLeastOne: false })).toEqual({ kept: 3, bytes: 34 })
    // One byte short for the last comma-and-item stops before it.
    expect(fitPrefix(items, { baseBytes: 2, maxBytes: 2 + 30 + 1, atLeastOne: false })).toEqual({ kept: 2, bytes: 23 })
  })

  it('stops before the first item that does not fit, and keeps none after it even if a later one is small', () => {
    const items = [item(8), item(100), item(1)]
    expect(fitPrefix(items, { baseBytes: 0, maxBytes: 50, atLeastOne: false })).toEqual({ kept: 1, bytes: 10 })
  })

  it('takes the base into account', () => {
    expect(fitPrefix([item(8)], { baseBytes: 95, maxBytes: 100, atLeastOne: false }).kept).toBe(0)
    expect(fitPrefix([item(8)], { baseBytes: 90, maxBytes: 100, atLeastOne: false }).kept).toBe(1)
  })

  it('keeps the first item with atLeastOne even when it alone is over, and only that one', () => {
    const items = [item(1000), item(1), item(1)]
    expect(fitPrefix(items, { baseBytes: 0, maxBytes: 10, atLeastOne: true })).toEqual({ kept: 1, bytes: 1002 })
  })

  it('keeps none without atLeastOne when the first alone is over', () => {
    expect(fitPrefix([item(1000)], { baseBytes: 0, maxBytes: 10, atLeastOne: false })).toEqual({ kept: 0, bytes: 0 })
  })

  it('handles an empty list', () => {
    expect(fitPrefix([], { baseBytes: 5, maxBytes: 100, atLeastOne: true })).toEqual({ kept: 0, bytes: 5 })
    expect(fitPrefix([], { baseBytes: 5, maxBytes: 100, atLeastOne: false })).toEqual({ kept: 0, bytes: 5 })
  })

  it('counts bytes, not characters', () => {
    const emoji = '\u{1F600}'.repeat(10) // 10 characters, 40 bytes, 42 as JSON
    expect(jsonBytes(emoji)).toBe(42)
    expect(fitPrefix([emoji, emoji], { baseBytes: 0, maxBytes: 50, atLeastOne: false }).kept).toBe(1)
    expect(fitPrefix([emoji, emoji], { baseBytes: 0, maxBytes: 85, atLeastOne: false }).kept).toBe(2)
    const euro = '€'.repeat(10) // 10 characters, 30 bytes
    expect(jsonBytes(euro)).toBe(32)
  })

  it('agrees with the real size of the answer it measures', () => {
    const items = Array.from({ length: 20 }, (_, i) => ({ n: i, t: item(30 + i) }))
    const base = jsonBytes({ list: [], tail: true })
    const { kept, bytes } = fitPrefix(items, { baseBytes: base, maxBytes: 600, atLeastOne: false })
    expect(bytes).toBe(jsonBytes({ list: items.slice(0, kept), tail: true }))
    expect(bytes).toBeLessThanOrEqual(600)
    expect(jsonBytes({ list: items.slice(0, kept + 1), tail: true })).toBeGreaterThan(600)
  })
})
