import { createHash, randomBytes } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { describeTokenFailure } from './failure'

// Tokens are made at run time and only ever compared with `includes`; nothing prints them.
const makeToken = () => `aoa_${randomBytes(32).toString('base64url')}`
const sha256 = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex')

describe('describeTokenFailure', () => {
  it('removes a token, its hash in either case, its prefix and a long secret', () => {
    const token = makeToken()
    const hash = sha256(token)
    const line = describeTokenFailure(new Error(`failed: ${token} | ${hash} | ${hash.toUpperCase()} | ${token.slice(0, 12)}`))
    for (const secret of [token, hash, hash.toUpperCase(), token.slice(0, 12)]) expect(line.includes(secret)).toBe(false)
    expect(line).toContain('[token]')
    expect(line).toContain('[hash]')
  })

  it('removes any long run of token characters that is left', () => {
    const long = randomBytes(60).toString('base64url')
    const line = describeTokenFailure(new Error(`failed: ${long}`))
    expect(line.includes(long)).toBe(false)
    expect(line).toContain('[secret]')
  })

  it('describes the innermost cause, so a wrapped driver error is scrubbed too', () => {
    const token = makeToken()
    const hash = sha256(token)
    const inner = Object.assign(new Error(`duplicate key value, hash ${hash}, prefix ${token.slice(0, 12)}`), { code: '23505', name: 'PostgresError' })
    const line = describeTokenFailure(new Error('Failed query: insert ... params: ...', { cause: new Error('mid', { cause: inner }) }))
    expect(line).toContain('code=23505')
    expect(line.includes(hash)).toBe(false)
    expect(line.includes(token.slice(0, 12))).toBe(false)
  })

  it('keeps the name and code of an ordinary error', () => {
    const line = describeTokenFailure(Object.assign(new Error('connection refused'), { code: 'ECONNREFUSED' }))
    expect(line).toContain('code=ECONNREFUSED')
    expect(line).toContain('connection refused')
  })

  it('copes with values that are not errors', () => {
    expect(describeTokenFailure('plain text')).toContain('plain text')
    expect(describeTokenFailure(null)).toMatch(/^name=unknown code=none/)
    expect(describeTokenFailure(undefined)).toMatch(/^name=unknown code=none/)
    const token = makeToken()
    expect(describeTokenFailure(token).includes(token)).toBe(false)
    expect(describeTokenFailure({ message: token }).includes(token)).toBe(false)
  })
})
