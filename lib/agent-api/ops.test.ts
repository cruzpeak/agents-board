import { describe, expect, it } from 'vitest'
import { cardOut, contentOut, entryOut, taggedOut } from './ops'

// The pure builders of the write answers (task A7b1). The operations themselves are tested against the database.

const handles = (n: number) => Array.from({ length: n }, (_, i) => `h${i}`)

describe('taggedOut', () => {
  it('keeps 49 and 50 handles whole, without truncated', () => {
    for (const n of [0, 49, 50]) expect(taggedOut({ users: handles(n), roles: [] })).toEqual({ users: handles(n), roles: [] })
  })
  it('cuts 51 handles to 50 and says so', () => {
    expect(taggedOut({ users: handles(51), roles: [] })).toEqual({ users: handles(50), roles: [], truncated: true })
  })
  it('cuts role keys separately and says so', () => {
    expect(taggedOut({ users: handles(2), roles: handles(51) })).toEqual({ users: handles(2), roles: handles(50), truncated: true })
  })
  it('does not add truncated when nothing was cut', () => {
    expect('truncated' in taggedOut({ users: handles(50), roles: handles(50) })).toBe(false)
  })
})

describe('the answer builders', () => {
  it('entryOut gives null for an unchanged write and the number for a written one', () => {
    expect(entryOut(undefined)).toBeNull()
    expect(entryOut(41)).toEqual({ number: 41 })
  })
  it('pick their fields by name and carry nothing else', () => {
    const w = { number: 12, version: 8, changed: true, returned: false, entry: 41, extra: 'x', id: 'secret' }
    expect(cardOut(w)).toEqual({ number: 12, version: 8, changed: true })
    expect(contentOut(w)).toEqual({ number: 12, version: 8, changed: true, returned: false })
  })
})
