import { describe, expect, it } from 'vitest'
import { initialBase, nextBase } from './form-base'

const base = { values: { branch: 'a', prUrl: '' }, version: 3 }

describe('nextBase', () => {
  it('advances the version when the server values are the ones the form shows, dirty or clean', () => {
    for (const clean of [true, false]) {
      const next = nextBase(base, { values: { branch: 'a', prUrl: '' }, version: 7 }, clean)
      expect(next).toEqual({ values: base.values, version: 7 })
    }
  })

  it('keeps the same object when nothing changed', () => {
    expect(nextBase(base, { values: { ...base.values }, version: 3 }, true)).toBe(base)
    expect(nextBase(base, { values: { ...base.values }, version: 3 }, false)).toBe(base)
  })

  it('adopts the server values and version when they differ and the form is clean', () => {
    const server = { values: { branch: 'a', prUrl: 'https://example.test/1' }, version: 5 }
    expect(nextBase(base, server, true)).toBe(server)
  })

  it('keeps the base, and its old version, when they differ and the form is dirty or showing a refusal', () => {
    const server = { values: { branch: 'a', prUrl: 'https://example.test/1' }, version: 5 }
    expect(nextBase(base, server, false)).toBe(base)
  })

  it('never takes a version older than the base, even when clean', () => {
    expect(nextBase(base, { values: { branch: 'z', prUrl: '' }, version: 2 }, true)).toBe(base)
  })

  it('treats a missing key as different, so a new field is not silently adopted by a dirty form', () => {
    const server = { values: { branch: 'a' }, version: 4 } as unknown as typeof base
    expect(nextBase(base, server, false)).toBe(base)
    expect(nextBase(base, server, true)).toBe(server)
  })

  it('lets a clean form follow a second change after it advanced', () => {
    const advanced = nextBase(base, { values: base.values, version: 4 }, true)
    const changed = { values: { branch: 'b', prUrl: '' }, version: 5 }
    expect(nextBase(advanced, changed, true)).toBe(changed)
  })
})

describe('initialBase', () => {
  const server = { values: { branch: 'a', prUrl: '' }, version: 5 }

  it('is the server values and version when the form does not mount showing a refused post', () => {
    expect(initialBase(server, undefined)).toBe(server)
  })

  it('is the same when the refused post carried the card version: the values were typed against it', () => {
    expect(initialBase(server, 5)).toBe(server)
  })

  it('is the refused version with unknown values when the refused post was older than the card', () => {
    expect(initialBase(server, 3)).toEqual({ values: null, version: 3 })
  })

  it('treats a refused version newer than the card as the card (it cannot be)', () => {
    expect(initialBase(server, 9)).toBe(server)
  })
})

describe('nextBase with unknown values', () => {
  const unknown = { values: null, version: 3 }
  const server = { values: { branch: 'a' }, version: 5 }

  it('does not advance and does not adopt while the form is dirty or refusing: the next save is stale again', () => {
    expect(nextBase(unknown, server, false)).toBe(unknown)
    expect(nextBase(unknown, { values: { branch: 'a' }, version: 9 }, false)).toBe(unknown)
  })

  it('never advances, even when the server values look like whatever was shown (they are unknown)', () => {
    expect(nextBase(unknown, { values: {}, version: 5 }, false)).toBe(unknown)
  })

  it('adopts the server values and version when the form becomes clean', () => {
    expect(nextBase(unknown, server, true)).toBe(server)
  })
})
