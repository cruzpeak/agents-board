import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { Markdown } from '@/components/markdown'
import { findTags } from './tags'

// The tag rules and the page read code with the same parser. Each case asserts the tags found and where the page
// shows `@qa`: inside `<code>` or `<pre>`, or as text.

const render = (text: string) => renderToStaticMarkup(<Markdown text={text} headingLevel={4} />)
/** The render with `<pre>` and `<code>` contents taken out. */
const outsideCode = (html: string) => html.replace(/<pre>[\s\S]*?<\/pre>/g, '').replace(/<code>[\s\S]*?<\/code>/g, '')
const insideCode = (html: string) => [...html.matchAll(/<(?:pre|code)>([\s\S]*?)<\/(?:pre|code)>/g)].map((m) => m[1]).join('\n')

const cases: Array<{ name: string; input: string; tags: string[]; inCode: boolean }> = [
  { name: 'multi-line code span', input: '`a\n@qa`', tags: [], inCode: true },
  { name: 'code span after text across a line', input: 'x `a\n@qa` y', tags: [], inCode: true },
  { name: 'fence in a quote', input: '> ```\n> @qa\n> ```', tags: [], inCode: true },
  { name: 'fence in a bullet list', input: '- ```\n  @qa\n  ```', tags: [], inCode: true },
  { name: 'fence in an ordered list', input: '1. x\n\n   ```\n   @qa\n   ```', tags: [], inCode: true },
  { name: 'unclosed fence in a list ends with the item', input: '- ```\n  @a\n\n@b', tags: ['b'], inCode: true },
  { name: 'indented code', input: '    @qa', tags: [], inCode: true },
  { name: 'indented code after a blank line', input: 'para\n\n    @qa', tags: [], inCode: true },
  { name: 'lazy continuation is not code', input: 'para\n    @qa', tags: ['qa'], inCode: false },
  { name: 'list continuation is not code', input: '- a\n\n    @qa', tags: ['qa'], inCode: false },
  { name: 'table cell', input: '| a |\n|---|\n| `@qa` |', tags: [], inCode: true },
  { name: 'link text', input: '[`@qa`](https://x.example)', tags: [], inCode: true },
  { name: 'HTML is text', input: '<code>@qa</code>', tags: [], inCode: false },
  { name: 'escaped backticks', input: '\\`@qa\\`', tags: [], inCode: false },
  { name: 'entity backticks', input: '&#96;@qa&#96;', tags: ['qa'], inCode: false },
  { name: 'plain', input: 'hello @qa, thanks', tags: ['qa'], inCode: false },
  { name: 'in emphasis', input: '**@qa** please', tags: ['qa'], inCode: false },
  { name: 'tilde fence', input: '~~~\n@qa\n~~~\n@dev', tags: ['dev'], inCode: true },
]

describe('tags agree with the rendered code', () => {
  for (const c of cases) {
    it(c.name, () => {
      expect(findTags(c.input)).toEqual(c.tags)
      const html = render(c.input)
      expect(insideCode(html).includes('@qa') || insideCode(html).includes('@a')).toBe(c.inCode)
      // Every tag found is shown as text, outside code.
      for (const t of c.tags) expect(outsideCode(html).toLowerCase()).toContain(`@${t}`)
      // Nothing shown as code is a tag.
      for (const t of findTags(insideCode(html))) expect(c.tags).not.toContain(t)
    })
  }

  it('code nested deeper than the limit is shown as source and is still not tagged', () => {
    const input = `${'> '.repeat(12)}\`@qa\``
    expect(findTags(input)).toEqual([])
  })

  it('text the parser cannot handle is plain text and tags follow the plain rules', () => {
    const input = `${'>'.repeat(20000)} @qa`
    expect(findTags(input)).toEqual(['qa'])
  })
})
