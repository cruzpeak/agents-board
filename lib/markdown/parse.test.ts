import { describe, expect, it } from 'vitest'
import { RAW_HTML } from './corpus'
import { codeRanges, parseMarkdown } from './parse'

function types(node: unknown, out = new Set<string>()): Set<string> {
  const n = node as { type: string; children?: unknown[] }
  out.add(n.type)
  for (const c of n.children ?? []) types(c, out)
  return out
}

describe('parseMarkdown', () => {
  it('never produces an html node, whatever the raw HTML', () => {
    for (const s of RAW_HTML) expect(types(parseMarkdown(s)).has('html'), s).toBe(false)
  })
  it('keeps raw HTML as text', () => {
    expect(JSON.stringify(parseMarkdown('<script>alert(1)</script>'))).toContain('<script>alert(1)</script>')
  })
  it('an autolink in angle brackets is still a link', () => {
    const p = parseMarkdown('<https://a.example>').children[0] as { children: Array<{ type: string; url: string }> }
    expect(p.children[0]).toMatchObject({ type: 'link', url: 'https://a.example' })
  })
  it('footnotes and task lists are not parsed', () => {
    const t = types(parseMarkdown('- [x] done\n\n[^1]\n\n[^1]: note'))
    expect(t.has('footnoteReference')).toBe(false)
    expect(t.has('footnoteDefinition')).toBe(false)
  })
})

describe('codeRanges', () => {
  const slices = (text: string) => codeRanges(parseMarkdown(text)).map(([s, e]) => text.slice(s, e))
  const cases: Array<[string, string, string[]]> = [
    ['an inline span', 'a `@qa` b', ['`@qa`']],
    ['an inline span across a line', 'x `a\n@qa` y', ['`a\n@qa`']],
    ['a fence', '```\n@qa\n```', ['```\n@qa\n```']],
    ['a tilde fence', '~~~\n@qa\n~~~', ['~~~\n@qa\n~~~']],
    ['an unclosed fence runs to the end', '```\n@qa', ['```\n@qa']],
    ['a fence in a quote', '> ```\n> @qa\n> ```', ['```\n> @qa\n> ```']],
    ['an indented block', '    @qa', ['    @qa']],
    ['no code after a lazy line', 'para\n    @qa', []],
    ['code in a table cell', '| a |\n|---|\n| `@qa` |', ['`@qa`']],
    ['no code in escaped backticks', '\\`@qa\\`', []],
    ['no code in an entity', '&#96;@qa&#96;', []],
  ]
  for (const [name, text, expected] of cases) it(name, () => expect(slices(text)).toEqual(expected))

  it('offsets count UTF-16 units of the input', () => {
    const text = '😀 `a`'
    const [r] = codeRanges(parseMarkdown(text))
    expect(text.slice(r![0], r![1])).toBe('`a`')
  })
})
