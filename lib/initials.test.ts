import { describe, expect, it, vi } from 'vitest'
import { initialsOf } from './initials'

const count = (text: string) => [...new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(text)].length

const names: [string, string][] = [
  ['Ana Gomez', 'AG'],
  ['ana', 'A'],
  ['  Juan  Carlos  Cruz ', 'JC'],
  ["Élodie d'Arcy", 'ÉD'],
  ['Zoë Ñandú', 'ZÑ'],
  ['"Bob" Smith', 'BS'],
  ['(Ana) -- Gomez', 'AG'],
  ['王小明', '王'],
  ['王 小明', '王小'],
  ['محمد علي', 'مع'],
  ['한국 어', '한어'],
  ['🤖 Helper', 'H'],
  ['Ana 🚀 Gomez', 'AG'],
  ['🤖Helper', 'H'],
  ['🤖', '🤖'],
  ['🤖 🚀', '🤖'],
  ['👩🏽‍💻 Dev', 'D'],
  ['👩🏽‍💻', '👩🏽‍💻'],
  ['! 🚀 ?', '🚀'],
  ['🇪🇸', '🇪🇸'],
  ['🇪🇸 🇫🇷', '🇪🇸'],
  ['Spain 🇪🇸', 'S'],
  // Characters that grow when upper-cased keep their own form, so a pick is always one unit.
  ['ß ß', 'ßß'],
  ['ﬁona ﬂ', 'ﬁﬂ'],
  ['ŉ x', 'ŉX'],
  ['ßeta Ana', 'ßA'],
  ['...', ''],
  ['  - ! ?  ', ''],
  ['', ''],
  ['   ', ''],
  ['x'.repeat(5000), 'X'],
]

describe('initialsOf', () => {
  it.each(names)('%j gives %j', (name, expected) => {
    expect(initialsOf(name)).toBe(expected)
  })

  it('never returns more than two graphemes, for any of these names', () => {
    for (const [name] of [...names, ['a b c d e f', ''], ['ß ß ß', ''], ['ﬁ ﬂ ﬁ', '']] as [string, string][]) {
      expect(count(initialsOf(name))).toBeLessThanOrEqual(2)
    }
    expect(initialsOf('a b c d e f')).toBe('AF')
  })

  it('does not follow the locale of the server (Turkish i stays I)', () => {
    const spy = vi.spyOn(String.prototype, 'toLocaleUpperCase').mockImplementation(function (this: string) {
      return this.replace(/i/g, 'İ')
    })
    try {
      expect(initialsOf('ilker istanbul')).toBe('II')
    } finally {
      spy.mockRestore()
    }
  })

  it('does not split a combining sequence', () => {
    expect(initialsOf('émile')).toBe('É')
  })
})
