import { describe, expect, it } from 'vitest'
import { signInSchema } from './sign-in-input'

describe('signInSchema', () => {
  it('accepts an email and a password, trimming and lowercasing the email', () => {
    expect(signInSchema.parse({ email: '  Owner@Example.test ', password: 'x' })).toEqual({
      email: 'owner@example.test',
      password: 'x',
    })
  })

  it('refuses a missing, empty or malformed email', () => {
    for (const email of [undefined, null, '', '   ', 'owner', 'owner@', '@example.test', 'a b@example.test', 42]) {
      expect(signInSchema.safeParse({ email, password: 'x' }).success).toBe(false)
    }
  })

  it('refuses a missing or empty password and one that is far too long', () => {
    for (const password of [undefined, null, '', 7, 'p'.repeat(257)]) {
      expect(signInSchema.safeParse({ email: 'owner@example.test', password }).success).toBe(false)
    }
  })

  it('does not trim the password', () => {
    expect(signInSchema.parse({ email: 'owner@example.test', password: ' a ' }).password).toBe(' a ')
  })

  it('refuses an overly long email', () => {
    const email = `${'a'.repeat(250)}@example.test`
    expect(signInSchema.safeParse({ email, password: 'x' }).success).toBe(false)
  })
})
