import { describe, expect, it } from 'vitest'
import { LABEL_MAX, parseCreateTokenFields } from './input'

const label = (value: unknown) => parseCreateTokenFields({ label: value })

describe('parseCreateTokenFields', () => {
  it('accepts and trims a label', () => {
    expect(label('  bot box  ')).toEqual({ ok: true, data: { label: 'bot box' } })
    expect(label('a')).toEqual({ ok: true, data: { label: 'a' } })
    expect(label('é'.repeat(LABEL_MAX))).toMatchObject({ ok: true })
  })

  it('refuses a blank or missing label', () => {
    for (const v of ['', '   ', undefined, null, 5, {}]) {
      expect(label(v), String(v)).toEqual({ ok: false, fields: { label: 'Give the token a label' } })
    }
    // Characters that draw nothing are refused too, with the shared rule's own message.
    for (const v of ['  ', '⠀', '​']) expect(label(v), JSON.stringify(v)).toMatchObject({ ok: false })
    expect(parseCreateTokenFields(undefined)).toMatchObject({ ok: false })
    expect(parseCreateTokenFields('label')).toMatchObject({ ok: false })
  })

  it('refuses more than 100 characters, counted as characters', () => {
    expect(label('x'.repeat(101))).toEqual({ ok: false, fields: { label: 'Use 100 characters or fewer' } })
    expect(label('😀'.repeat(100))).toMatchObject({ ok: true })
    expect(label('😀'.repeat(101))).toMatchObject({ ok: false })
  })

  it('refuses control characters and invisible or direction-changing ones, but allows ZWJ', () => {
    expect(label('a\nb')).toMatchObject({ ok: false })
    expect(label('a\u0000b')).toMatchObject({ ok: false })
    expect(label('a‮b')).toMatchObject({ ok: false })
    expect(label('a​b')).toMatchObject({ ok: false })
    expect(label('👩‍💻 bot')).toMatchObject({ ok: true })
  })
})
