import { describe, expect, it } from 'vitest'
import { slugify } from '@/lib/format'

describe('slugify', () => {
  it('lowercases and joins words with hyphens', () => {
    expect(slugify('Fix the login bug!')).toBe('fix-the-login-bug')
  })

  it('strips accents and trims separators', () => {
    expect(slugify('  Añadir sesión  ')).toBe('anadir-sesion')
  })

  it('returns an empty string when nothing usable is left', () => {
    expect(slugify('!!!')).toBe('')
  })
})
