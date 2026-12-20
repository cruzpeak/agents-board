import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { isWellFormed, tooLong, visibleText } from './visible-text'

const text = visibleText({ max: 10, empty: 'Enter it' })
const parse = (v: unknown) => text.safeParse(v)

describe('visibleText', () => {
  it('trims and accepts normal text, emoji and joined sequences', () => {
    expect(parse('  Grok  ')).toMatchObject({ success: true, data: 'Grok' })
    expect(parse('\u{1F680}')).toMatchObject({ success: true })
    expect(parse('\u{1F469}‍\u{1F4BB}')).toMatchObject({ success: true })
  })

  it('uses the given message for missing or blank values', () => {
    for (const v of [undefined, 3, '', '   ']) {
      const r = parse(v)
      expect(r.success).toBe(false)
      if (!r.success) expect(r.error.issues[0]!.message).toBe('Enter it')
    }
  })

  it('counts characters, not UTF-16 units', () => {
    expect(parse('\u{1F600}'.repeat(10)).success).toBe(true)
    expect(parse('\u{1F600}'.repeat(11)).success).toBe(false)
    expect(tooLong('a'.repeat(11), 10)).toBe(true)
  })

  it.each([
    ['line break', 'a\nb'],
    ['zero-width space', 'a​b'],
    ['bidi override', 'a‮b'],
    ['tag flag', '\u{1F3F4}\u{E0067}\u{E0062}'],
    ['braille blank only', '⠀'],
    ['hangul filler only', 'ㅤ'],
    ['variation selector only', '️'],
  ])('refuses %s', (_label, value) => {
    expect(parse(value).success).toBe(false)
  })
})

// An editor can strip or normalise invisible characters. Every special character in the
// rule's source must therefore be written as an escape: the file may hold printable ASCII only.
describe('source files with invisible characters', () => {
  const root = path.resolve(import.meta.dirname, '..')
  const files = [
    'lib/visible-text.ts',
    ...readdirSync(path.join(root, 'lib/members'))
      .filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts'))
      .map((f) => `lib/members/${f}`),
  ]
  it.each(files)('%s holds only printable ASCII and newlines', (file) => {
    const bytes = readFileSync(path.join(root, file))
    const bad = [...bytes].map((b, i) => ({ b, i })).filter(({ b }) => !(b === 0x0a || (b >= 0x20 && b <= 0x7e)))
    expect(bad.map(({ b, i }) => `byte 0x${b.toString(16)} at ${i}`)).toEqual([])
  })

  it('still refuses the characters the escapes stand for', () => {
    for (const c of ['\u2800', '\u3164', '\u115F', '\u1160', '\uFFA0']) expect(parse(c).success).toBe(false)
    expect(parse('a\u200Cb').success).toBe(true)
    expect(parse('a\u200Db').success).toBe(true)
  })

  it('refuses a lone surrogate, high or low, and accepts a valid pair', () => {
    for (const v of ['a\uD800', '\uD800a', 'a\uDC00', '\uDBFF\uDBFF', '\uDC00\uD800']) {
      const r = parse(v)
      expect(r.success).toBe(false)
      if (!r.success) expect(r.error.issues[0]!.message).toBe('Use a name without invalid characters')
    }
    expect(parse('a\uD83D\uDE00')).toMatchObject({ success: true })
  })
})

describe('isWellFormed', () => {
  it('tells lone surrogates from pairs', () => {
    expect(isWellFormed('plain')).toBe(true)
    expect(isWellFormed('\u{1F600}')).toBe(true)
    expect(isWellFormed('\uD800')).toBe(false)
    expect(isWellFormed('\uDC00')).toBe(false)
    expect(isWellFormed('\uDC00\uD800')).toBe(false)
  })
})
