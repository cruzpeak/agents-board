import { describe, expect, it } from 'vitest'
import { parseCreateInput, parseRenameInput } from './input'
import { suggestSlug } from './slug'

describe('suggestSlug', () => {
  it('slugifies the name', () => {
    expect(suggestSlug('My New App!')).toBe('my-new-app')
  })

  it('cuts to 40 characters without a trailing hyphen', () => {
    const slug = suggestSlug(`${'a'.repeat(39)} bbbb`)
    expect(slug).toBe('a'.repeat(39))
    expect(suggestSlug('word '.repeat(20)).length).toBeLessThanOrEqual(40)
  })

  it('is empty when nothing usable is left', () => {
    expect(suggestSlug('???')).toBe('')
  })
})

describe('parseCreateInput', () => {
  it('accepts a normal input and trims it', () => {
    expect(parseCreateInput({ name: '  Shop  ', slug: ' shop ', description: ' Sells things ' })).toEqual({
      ok: true,
      data: { name: 'Shop', slug: 'shop', description: 'Sells things' },
    })
  })

  it('fills an empty slug from the name and a missing description with empty text', () => {
    expect(parseCreateInput({ name: 'My Shop', slug: '' })).toEqual({
      ok: true,
      data: { name: 'My Shop', slug: 'my-shop', description: '' },
    })
  })

  it('asks for a name, and for a slug when none can be derived', () => {
    const r = parseCreateInput({ name: '   ', slug: '' })
    expect(r).toEqual({ ok: false, fields: { name: 'Enter a name', slug: 'Enter a slug' } })
  })

  it.each(['Upper', 'a_b', '-a', 'a-', 'a--b', 'a b', 'á'])('refuses the slug %j', (slug) => {
    const r = parseCreateInput({ name: 'X', slug })
    expect(r.ok === false && r.fields.slug).toBeTruthy()
  })

  it('refuses a slug over 40 characters and the reserved slug "new"', () => {
    expect(parseCreateInput({ name: 'X', slug: 'a'.repeat(41) })).toMatchObject({ ok: false })
    expect(parseCreateInput({ name: 'X', slug: 'a'.repeat(40) })).toMatchObject({ ok: true })
    expect(parseCreateInput({ name: 'X', slug: 'new' })).toEqual({ ok: false, fields: { slug: 'That slug is reserved' } })
  })

  it('counts characters, not UTF-16 units, for the 100-character name limit', () => {
    expect(parseCreateInput({ name: '😀'.repeat(100), slug: 'a' })).toMatchObject({ ok: true })
    expect(parseCreateInput({ name: '😀'.repeat(101), slug: 'a' })).toMatchObject({ ok: false })
    expect(parseCreateInput({ name: 'x'.repeat(101), slug: 'a' })).toMatchObject({ ok: false })
  })

  it('refuses control characters in the name and a null character in the description', () => {
    expect(parseCreateInput({ name: 'a\nb', slug: 'a' })).toMatchObject({ ok: false, fields: { name: expect.any(String) } })
    expect(parseCreateInput({ name: 'a', slug: 'a', description: 'x\u0000y' })).toMatchObject({
      ok: false,
      fields: { description: expect.any(String) },
    })
  })

  it('limits the description to 2000 characters but allows line breaks', () => {
    expect(parseCreateInput({ name: 'a', slug: 'a', description: 'x'.repeat(2000) })).toMatchObject({ ok: true })
    expect(parseCreateInput({ name: 'a', slug: 'a', description: 'x'.repeat(2001) })).toMatchObject({ ok: false })
    expect(parseCreateInput({ name: 'a', slug: 'a', description: 'one\ntwo' })).toMatchObject({ ok: true })
  })

  it('refuses values that are not strings', () => {
    expect(parseCreateInput({ name: 5, slug: {}, description: [] })).toMatchObject({ ok: false })
    expect(parseCreateInput(null)).toMatchObject({ ok: false })
    expect(parseCreateInput({ name: new File([], 'x'), slug: 'a' })).toMatchObject({ ok: false })
  })
})

describe('parseRenameInput', () => {
  it('accepts a name and description and ignores any slug', () => {
    expect(parseRenameInput({ name: 'New', description: '', slug: 'changed' })).toEqual({
      ok: true,
      data: { name: 'New', description: '' },
    })
  })

  it('refuses an empty name', () => {
    expect(parseRenameInput({ name: '', description: '' })).toEqual({ ok: false, fields: { name: 'Enter a name' } })
  })
})

describe('descriptions with line breaks', () => {
  it('turns \r\n and lone \r into \n before trimming and counting', () => {
    expect(parseCreateInput({ name: 'a', slug: 'a', description: '\r\none\r\ntwo\rthree\r\n' })).toEqual({
      ok: true,
      data: { name: 'a', slug: 'a', description: 'one\ntwo\nthree' },
    })
    expect(parseRenameInput({ name: 'a', description: 'x\r\ny' })).toEqual({ ok: true, data: { name: 'a', description: 'x\ny' } })
  })

  it('accepts what a textarea with maxlength 2000 allows: 2000 characters whose line breaks are submitted as \r\n', () => {
    const typed = `${'x'.repeat(980)}${'\n'.repeat(20)}${'x'.repeat(1000)}` // 2000 characters in the textarea
    const submitted = typed.replace(/\n/g, '\r\n') // what the browser sends
    expect(typed.length).toBe(2000)
    expect(parseCreateInput({ name: 'a', slug: 'a', description: submitted })).toMatchObject({ ok: true })
    expect(parseRenameInput({ name: 'a', description: `${'x'.repeat(1980)}${'\r\n'.repeat(20)}y` })).toMatchObject({ ok: false })
  })
})

describe('names with no visible character or with invisible characters', () => {
  const create = (n: string) => parseCreateInput({ name: n, slug: 'a' })

  it.each([
    ['zero-width space', '\u200B'],
    ['Braille blank', '\u2800'],
    ['Hangul filler', '\u3164'],
    ['word joiner and BOM', '\u2060\uFEFF'],
    ['joiners only', '\u200D\u200C'],
    ['line separator', '\u2028'],
    ['variation selector', '\uFE0F'],
    ['combining marks', '\u0301\u0300'],
    ['a combining mark and a variation selector', '\u20E3\uFE0F'],
  ])('refuses a name made only of a %s', (_label, value) => {
    expect(create(value)).toMatchObject({ ok: false, fields: { name: expect.any(String) } })
    expect(create(`  ${value}  `)).toMatchObject({ ok: false })
  })

  it.each([
    ['a zero-width space inside', 'Bil\u200Bling'],
    ['a right-to-left override', 'abc\u202Edef'],
    ['a bidi isolate', 'a\u2066b'],
    ['a left-to-right mark', 'a\u200Eb'],
    ['a paragraph separator', 'a\u2029b'],
  ])('refuses %s', (_label, value) => {
    expect(create(value)).toMatchObject({ ok: false, fields: { name: expect.any(String) } })
  })

  it('says tag-character flags are not supported, instead of calling them invisible', () => {
    const flag = '\u{1F3F4}\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}'
    expect(create(flag)).toEqual({ ok: false, fields: { name: 'Flags made of tag characters are not supported in names' } })
  })

  it('accepts a mark or variation selector after a visible character', () => {
    for (const ok of ['e\u0301', '\u2764\uFE0F', '1\uFE0F\u20E3 Plan']) expect(create(ok), ok).toMatchObject({ ok: true })
  })

  it('keeps emoji (also joined with ZWJ), accents and non-Latin scripts working', () => {
    for (const ok of ['Café ☕', '👨\u200D👩\u200D👧 Family', '👍🏽 Thumbs', '日本語プロジェクト', 'مشروع', 'می\u200Cخواهم', 'Проект']) {
      expect(create(ok), ok).toMatchObject({ ok: true })
    }
  })
})
