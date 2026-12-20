import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { canonicalJson, parseIdempotencyKey, requestHash } from './idempotency'

describe('parseIdempotencyKey', () => {
  it.each(['12345678', 'a'.repeat(128), crypto.randomUUID(), 'a_b.c:d-e1', 'A-Z_a-z.0-9:'])('accepts %s', (k) => {
    expect(parseIdempotencyKey(k)).toBe(k)
  })
  it.each([
    ['7 characters', '1234567'],
    ['129 characters', 'a'.repeat(129)],
    ['a space', 'abcd efgh'],
    ['two headers joined', 'abcdefgh, abcdefgh'],
    ['non-ASCII', 'abcdefghé'],
    ['empty', ''],
    ['a newline', 'abcdefgh\n'],
    ['a slash', 'abcd/efgh'],
  ])('refuses %s', (_name, k) => {
    expect(parseIdempotencyKey(k)).toBeNull()
  })
  it('refuses a missing header', () => expect(parseIdempotencyKey(null)).toBeNull())
})

describe('canonicalJson', () => {
  it('sorts keys at every depth and keeps arrays in order', () => {
    expect(canonicalJson({ b: 1, a: { d: [3, 1, { z: 1, y: 2 }], c: null } })).toBe('{"a":{"c":null,"d":[3,1,{"y":2,"z":1}]},"b":1}')
  })
  it('does not depend on the order keys were written in', () => {
    expect(canonicalJson(JSON.parse('{"a":1,"b":{"x":1,"y":2}}'))).toBe(canonicalJson(JSON.parse('{ "b" : {"y":2, "x":1}, "a":1 }')))
  })
  it('keeps a different array order different', () => {
    expect(canonicalJson([1, 2])).not.toBe(canonicalJson([2, 1]))
  })
})

describe('requestHash', () => {
  const base = { op: 'create-card', card: null, body: { title: 't', type: 'bug', priority: null } }
  it('is 64 lowercase hex characters', () => expect(requestHash(base)).toMatch(/^[0-9a-f]{64}$/))
  it('does not change with key order or whitespace of the body', () => {
    const same = { op: 'create-card', card: null, body: JSON.parse('{ "priority": null,\n "type": "bug", "title": "t" }') }
    expect(requestHash(same)).toBe(requestHash(base))
  })
  it('changes with a value, the path number and the operation', () => {
    expect(requestHash({ ...base, body: { ...base.body, title: 'u' } })).not.toBe(requestHash(base))
    expect(requestHash({ ...base, card: 1 })).not.toBe(requestHash(base))
    expect(requestHash({ ...base, card: 2 })).not.toBe(requestHash({ ...base, card: 1 }))
    expect(requestHash({ ...base, op: 'post-comment' })).not.toBe(requestHash(base))
  })

  it('keeps the hash of a request without a second path number (pinned, computed here, not a constant)', () => {
    const literal = '{"body":{"body":"x"},"op":"post-comment","path":{"card":5}}'
    const expected = createHash('sha256').update(literal).digest('hex')
    expect(requestHash({ op: 'post-comment', card: 5, body: { body: 'x' } })).toBe(expected)
    expect(requestHash({ op: 'post-comment', card: 5, criterion: undefined, entry: undefined, body: { body: 'x' } })).toBe(expected)
  })

  it('puts the criterion number and the entry number into the hash', () => {
    const at = { op: 'edit-criterion', card: 5, body: { text: 't' } }
    expect(requestHash({ ...at, criterion: 1 })).not.toBe(requestHash(at))
    expect(requestHash({ ...at, criterion: 1 })).not.toBe(requestHash({ ...at, criterion: 2 }))
    expect(requestHash({ ...at, entry: 1 })).not.toBe(requestHash({ ...at, entry: 2 }))
    expect(requestHash({ ...at, entry: 1 })).not.toBe(requestHash({ ...at, criterion: 1 }))
  })

  it('reads 7, 7.0, 7e0 and 70e-1 as one number', () => {
    const hashes = ['7', '7.0', '7e0', '70e-1'].map((n) => requestHash({ op: 'edit-card', card: 1, body: JSON.parse(`{"baseVersion":${n}}`) }))
    expect(new Set(hashes).size).toBe(1)
  })

  it('keeps the order of an array and the difference between null, empty and absent', () => {
    const body = (options: unknown[]) => ({ options })
    expect(requestHash({ op: 'o', card: 1, body: body([{ a: 1 }, { a: 2 }]) })).not.toBe(requestHash({ op: 'o', card: 1, body: body([{ a: 2 }, { a: 1 }]) }))
    expect(requestHash({ op: 'o', card: 1, body: { priority: null } })).not.toBe(requestHash({ op: 'o', card: 1, body: {} }))
    expect(requestHash({ op: 'o', card: 1, body: { branch: null } })).not.toBe(requestHash({ op: 'o', card: 1, body: { branch: '' } }))
    expect(requestHash({ op: 'o', card: 1, body: { note: 'a ' } })).not.toBe(requestHash({ op: 'o', card: 1, body: { note: 'a' } }))
  })
})
