import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { RAW_HTML } from '@/lib/markdown/corpus'
import { markdownLink } from '@/lib/markdown/href'
import { findTags } from '@/lib/threads/tags'
import { Markdown } from './markdown'

const render = (text: string, level: 3 | 4 | 5 | 6 = 4) => renderToStaticMarkup(<Markdown text={text} headingLevel={level} />)

const FORBIDDEN = ['<script', '<style', '<img', '<iframe', '<object', '<embed', '<svg', '<math', '<form', '<input', '<link', '<meta', '<base', '<details']

describe('raw HTML is text', () => {
  for (const src of RAW_HTML) {
    it(JSON.stringify(src), () => {
      const html = render(src).toLowerCase()
      for (const tag of FORBIDDEN) expect(html, tag).not.toContain(tag)
      expect(html).not.toMatch(/<[^>]*\son[a-z]+=/)
    })
  }
  it('shows the source escaped', () => {
    expect(render('<script>alert(1)</script>')).toContain('&lt;script&gt;alert(1)&lt;/script&gt;')
    expect(render('<!-- hidden -->')).toContain('&lt;!-- hidden --&gt;')
    expect(render('<![CDATA[x]]>')).toContain('&lt;![CDATA[x]]&gt;')
  })
  it('entities show as the text', () => {
    expect(render('&lt;script&gt; and &#60;script&#62;')).toContain('&lt;script&gt; and &lt;script&gt;')
  })
})

describe('links', () => {
  const hrefs = (html: string) => [...html.matchAll(/href="([^"]*)"/g)].map((m) => m[1])
  const refusedCases: Record<string, string> = {
    'javascript:': '[x](javascript:alert(1))',
    'JaVaScRiPt:': '[x](JaVaScRiPt:alert(1))',
    'leading space': '[x](<  javascript:alert(1)>)',
    'tab in scheme': '[x](<java\tscript:alert(1)>)',
    'tab entity in scheme': '[x](java&#x09;script:alert(1))',
    'decimal entity scheme': '[x](&#106;avascript:alert(1))',
    'named colon': '[x](javascript&colon;alert(1))',
    'data:': '[x](data:text/html;base64,PHNjcmlwdD4=)',
    'vbscript:': '[x](vbscript:msgbox)',
    'file:': '[x](file:///etc/passwd)',
    'ftp:': '[x](ftp://a.example)',
    'tel:': '[x](tel:123)',
    'sms:': '[x](sms:123)',
    'intent:': '[x](intent://x)',
    'chrome:': '[x](chrome://settings)',
    'protocol-relative': '[x](//evil.example)',
    relative: '[x](/relative)',
    query: '[x](?q)',
    fragment: '[x](#frag)',
    'user in address': '[x](https://github.com@evil.example)',
    'user and password': '[x](https://user:pass@host.example)',
    'reference to javascript:': '[x][r]\n\n[r]: javascript:alert(1)',
    'angle autolink javascript': '<javascript:alert(1)>',
    'escaped link': '\\[x](javascript:alert(1))',
    'spaces before the address': '[x](  javascript:alert(1))',
    'nested image link': '[![x](javascript:alert(1))](javascript:alert(1))',
  }
  for (const [name, src] of Object.entries(refusedCases)) {
    it(`refuses ${name}`, () => {
      const html = render(src)
      expect(hrefs(html)).toEqual([])
      expect(html).not.toContain('<a ')
    })
  }

  it('a refused link keeps its text', () => {
    expect(render('[click me](javascript:alert(1))')).toContain('click me')
  })

  it('a web link has target, rel, a hidden note and the host', () => {
    const html = render('[docs](https://github.com/a/b)')
    expect(html).toContain('href="https://github.com/a/b"')
    expect(html).toContain('target="_blank"')
    expect(html).toContain('rel="noreferrer noopener"')
    expect(html).toContain('<span class="sr-only"> (opens in a new tab)</span>')
    expect(html).toContain('<span class="ao-md-host"> (<bdi>github.com</bdi>)</span>')
  })
  it('a link whose text is its address gets no host', () => {
    expect(render('<https://a.example/x>')).not.toContain('ao-md-host')
    expect(render('https://a.example/x')).not.toContain('ao-md-host')
    expect(render('[https://a.example/x](https://a.example/x)')).not.toContain('ao-md-host')
  })
  it('a deceptive text shows the real host', () => {
    expect(render('[github.com](https://evil.example/x)')).toContain('(<bdi>evil.example</bdi>)')
  })
  it('a mail link has no target or rel, and shows the address', () => {
    const html = render('[write me](mailto:a@b.example)')
    expect(html).toContain('href="mailto:a@b.example"')
    expect(html).not.toContain('target=')
    expect(html).not.toContain('rel=')
    expect(html).toContain('(<bdi>a@b.example</bdi>)')
  })
  it('drops the title', () => {
    expect(render('[x](https://a.example "tip")')).not.toContain('title=')
  })
  it('bare forms and angle autolinks become links', () => {
    expect(hrefs(render('<https://a.example>'))).toEqual(['https://a.example/'])
    expect(hrefs(render('see https://a.example/x now'))).toEqual(['https://a.example/x'])
    expect(hrefs(render('www.a.example'))).toEqual(['http://www.a.example/'])
    expect(hrefs(render('a@b.example'))).toEqual(['mailto:a@b.example'])
  })
  it('an upper-case scheme is allowed and normalised', () => {
    expect(hrefs(render('[x](HTTPS://A.EXAMPLE)'))).toEqual(['https://a.example/'])
  })
  it('a reference link works', () => {
    expect(hrefs(render('[x][r]\n\n[r]: https://a.example/p'))).toEqual(['https://a.example/p'])
  })
})

describe('a web address inside HTML shown as text', () => {
  const anchors = (html: string) => [...html.matchAll(/<a href="([^"]*)"[^>]*>(.*?)<\/a>/g)].map((m) => ({ href: m[1], inner: m[2] }))
  const visible = (html: string) =>
    html
      .replace(/<span class="sr-only">[^<]*<\/span>/g, '')
      .replace(/<span class="ao-md-host">[^<]*<\/span>/g, '')
      .replace(/<[^>]+>/g, '')
      .replaceAll('&quot;', '"')
      .replaceAll('&lt;', '<')
      .replaceAll('&gt;', '>')
      .replaceAll('&amp;', '&')
  // The bare-URL autolinker ends a link at the next space; for the iframe it takes the closing quote and bracket with it,
  // so the href is percent-encoded (`%22%3E`). Still http(s), still text, nothing outside the safety rules.
  const pinned: Record<string, string> = {
    '<img src="https://tracker.invalid/pixel.png" onerror="x">': 'https://tracker.invalid/pixel.png',
    '<iframe src="https://tracker.invalid/frame">': 'https://tracker.invalid/frame%22%3E',
  }
  for (const [src, href] of Object.entries(pinned)) {
    it(src, () => {
      const html = render(src)
      expect(html).not.toMatch(/<(img|iframe)\b/)
      const found = anchors(html)
      expect(found.length).toBeGreaterThan(0)
      for (const a of found) expect(markdownLink(a.href!.replaceAll('&amp;', '&'))?.href).toBe(a.href!.replaceAll('&amp;', '&'))
      expect(visible(html)).toBe(src)
      expect(found.map((a) => a.href)).toEqual([href])
    })
  }
})

describe('bidirectional characters', () => {
  it('a mail address with a format character is text', () => {
    const html = render('[mail](mailto:%E2%80%AEmoc.buhtig@evil.example)')
    expect(html).not.toContain('<a ')
    expect(html).toContain('mail')
  })
  it('the host is isolated in a bdi, after a link whose text has an override', () => {
    const html = render('[x\u202E](https://moc.buhtig.evil.example) after')
    expect(html).toContain('(<bdi>moc.buhtig.evil.example</bdi>)')
  })
})

describe('mail links', () => {
  it('write the address only', () => {
    const html = render('[x](mailto:a@b.example?cc=c@d.example&subject=hi)')
    expect(html).toContain('href="mailto:a@b.example"')
    expect(html).not.toContain('cc=')
  })
})

describe('guards keep honest texts', () => {
  it('a line of dashes or stars does not make the text plain, even inside a fence', () => {
    const src = '# Log\n\n```\nstart\n' + '-'.repeat(100) + '\n' + '*'.repeat(120) + '\nend @qa\n```\n\n- item **bold**'
    const html = render(src)
    expect(html).toContain('<h4>Log</h4>')
    expect(html).toContain('<pre><code>')
    expect(html).toContain('<ul><li>item <strong>bold</strong></li></ul>')
    expect(findTags(src)).toEqual([])
  })
  const honest: Record<string, string> = {
    'given/when/then': Array.from({ length: 330 }, (_, i) => `- **Given** a thing ${i}\n- **When** it runs\n- **Then** *ok*`).join('\n'),
    'python block': '```python\n' + 'class A:\n    def __init__(self):\n        self._x_y = 1 # @qa\n'.repeat(400) + '```\n\n- after',
    notes: Array.from({ length: 330 }, (_, i) => `_note_ *important* ~~old~~ ${i}`).join('\n\n'),
  }
  for (const [name, src] of Object.entries(honest)) {
    it(`${name}: lists and code survive above the emphasis threshold`, () => {
      const html = render(src)
      if (name === 'python block') {
        expect(html).toContain('<pre><code>class A:')
        expect(html).toContain('<ul><li>after</li></ul>')
        expect(findTags(src)).toEqual([])
      } else if (name === 'given/when/then') {
        expect(html).toContain('<ul>')
      } else {
        expect(html).toContain('<p>')
      }
      expect(html).not.toContain('class="ao-md"><p>- ')
    })
  }
  it('above the threshold emphasis is dropped (attention is really disabled), the rest stays', () => {
    const src = '- list\n\n`code @qa`\n\n' + '*a '.repeat(1600) + '\n\n[l](https://a.example)'
    const html = render(src)
    expect(html).not.toContain('<em>')
    expect(html).not.toContain('<strong>')
    expect(html).toContain('<ul><li>list</li></ul>')
    expect(html).toContain('<code>code @qa</code>')
    expect(html).toContain('href="https://a.example/"')
    expect(findTags(src)).toEqual([])
    // Under the threshold emphasis works.
    expect(render('*a* **b**')).toContain('<em>a</em>')
  })
})

describe('images', () => {
  it('never an img, shown as a label and a link', () => {
    const html = render('![logo](https://tracker.invalid/p.png)')
    expect(html).not.toContain('<img')
    expect(html).toContain('Image:')
    expect(html).toContain('href="https://tracker.invalid/p.png"')
    expect(html).toContain('>logo<')
  })
  it('an empty alt shows the address', () => {
    expect(render('![](https://tracker.invalid/p.png)')).toContain('>https://tracker.invalid/p.png<')
  })
  it('an unsafe image address leaves the label and the alt text', () => {
    const html = render('![logo](javascript:alert(1))')
    expect(html).toContain('Image:')
    expect(html).toContain('logo')
    expect(html).not.toContain('<a ')
  })
  it('reference images follow the same rule', () => {
    expect(render('![a][r]\n\n[r]: https://tracker.invalid/p.png')).toContain('href="https://tracker.invalid/p.png"')
    const bad = render('![a][r]\n\n[r]: javascript:alert(1)')
    expect(bad).not.toContain('<a ')
    expect(bad).not.toContain('<img')
  })
})

describe('structure', () => {
  it('maps headings from the given level and caps at h6', () => {
    const src = '# a\n\n## b\n\n### c\n\n#### d\n\n##### e\n\n###### f'
    const four = render(src, 4)
    expect(four).toContain('<h4>a</h4>')
    expect(four).toContain('<h5>b</h5>')
    for (const t of 'cdef') expect(four).toContain(`<h6>${t}</h6>`)
    expect(four).not.toMatch(/<h[123]/)
    const three = render('# a\n\n## b', 3)
    expect(three).toContain('<h3>a</h3>')
    expect(three).toContain('<h4>b</h4>')
  })
  it('setext headings follow the same rule', () => {
    const html = render('a\n===\n\nb\n---')
    expect(html).toContain('<h4>a</h4>')
    expect(html).toContain('<h5>b</h5>')
  })
  it('headings have no id', () => {
    expect(render('# a\n\n## b')).not.toContain('id=')
  })
  it('a line break is a br', () => {
    expect(render('Line one\nLine two')).toContain('Line one<br/>Line two')
  })
  it('an ordered list keeps its start', () => {
    expect(render('3. a\n4. b')).toContain('<ol start="3">')
    expect(render('1. a\n2. b')).toContain('<ol>')
  })
  it('lists, quotes, code, rules and strikethrough', () => {
    const html = render('- a\n- b\n\n> q\n\n```js\nx < y\n```\n\n---\n\n~~gone~~ `c`')
    expect(html).toContain('<ul><li>a</li><li>b</li></ul>')
    expect(html).toContain('<blockquote>')
    expect(html).toContain('<pre><code>x &lt; y</code></pre>')
    expect(html).not.toContain('js')
    expect(html).toContain('<hr/>')
    expect(html).toContain('<del>gone</del>')
    expect(html).toContain('<code>c</code>')
  })
  it('task lists and footnotes are plain text', () => {
    const html = render('- [x] done\n\ntext[^1]\n\n[^1]: note')
    expect(html).toContain('[x] done')
    expect(html).not.toContain('<input')
    // Nothing typed disappears: the footnote marker and its note are both shown.
    const fn = render('[^1]\n\n[^1]: note')
    expect(fn).toContain('[^1]')
    expect(fn).toContain('note')
    expect(fn.match(/\[\^1\]/g)).toHaveLength(2)
  })
  it('shows a definition that is not a usable address, and the reference to it', () => {
    const rel = render('See [docs]\n\n[docs]: ./README.md')
    expect(rel).toContain('See [docs]')
    expect(rel).toContain('[docs]: ./README.md')
    const js = render('ok\n\n[x]: javascript:alert(1)')
    expect(js).toContain('[x]: javascript:alert(1)')
    expect(js).not.toContain('<a ')
    // A refused or missing definition shows the reference as typed.
    expect(render('[x][r]\n\n[r]: javascript:alert(1)')).toContain('[x][r]')
    expect(render('![a][r]\n\n[r]: javascript:alert(1)')).toContain('![a][r]')
    // A usable definition is still hidden.
    const ok = render('[x][r]\n\n[r]: https://a.example/p')
    expect(ok).not.toContain('[r]:')
  })
  it('an unsafe image with no alt text shows its source, not an empty label', () => {
    const html = render('![](javascript:x)')
    expect(html).toContain('![](javascript:x)')
    expect(html).not.toContain('Image:')
  })
  it('a table has headers with scope, alignment from a fixed map, and a region wrapper', () => {
    const html = render('| a | b | c |\n|:--|--:|:-:|\n| 1 | 2 | 3 |')
    expect(html).toContain('<div class="ao-md-table" role="region" aria-label="Table" tabindex="0">')
    expect(html).toContain('<th scope="col" style="text-align:left">a</th>')
    expect(html).toContain('style="text-align:right"')
    expect(html).toContain('style="text-align:center"')
    expect(html).toContain('<td style="text-align:left">1</td>')
  })
  it('code fence language and meta are ignored', () => {
    const html = render('```" onclick="x\ncode\n```')
    expect(html).not.toContain('onclick')
    expect(html).not.toContain('class="language')
  })
  it('shows the source when nothing would render', () => {
    const html = render('[a]: https://a.example\n[b]: https://b.example')
    expect(html).toContain('[a]: https://a.example<br/>[b]: https://b.example')
  })
  it('an empty-looking text shows nothing odd', () => {
    expect(render('')).toContain('class="ao-md"')
  })
  it('is wrapped for auto direction', () => {
    expect(render('x')).toMatch(/^<div class="ao-md" dir="auto">/)
  })
})

describe('attributes are a closed list', () => {
  const SAMPLE = [
    '# H',
    'text <b>x</b> **bold** *it* ~~del~~ `code` [web](https://a.example/x) [mail](mailto:a@b.example) [bad](javascript:x) ![img](https://t.invalid/p.png)',
    '- one\n- two\n\n3. three\n4. four',
    '> quote\n>\n> > nested',
    '```\ncode\n```',
    '| a | b |\n|:-|-:|\n| 1 | 2 |',
    '---',
    'www.a.example a@b.example',
  ].join('\n\n')
  it('uses only the allowed attributes', () => {
    const html = render(SAMPLE)
    const names = new Set([...html.matchAll(/<[a-z0-9]+((?:\s+[a-z-]+(?:="[^"]*")?)+)\s*\/?>/g)].flatMap((m) => [...m[1]!.matchAll(/\s([a-z-]+)(?==|\s|$)/g)].map((a) => a[1]!)))
    const elements = new Set([...html.matchAll(/<([a-z0-9]+)[\s/>]/g)].map((m) => m[1]!))
    const allowedElements = new Set(['div', 'p', 'h4', 'h5', 'h6', 'hr', 'blockquote', 'ul', 'ol', 'li', 'pre', 'code', 'em', 'strong', 'del', 'br', 'a', 'span', 'bdi', 'table', 'thead', 'tbody', 'tr', 'th', 'td'])
    expect([...elements].filter((n) => !allowedElements.has(n))).toEqual([])
    const allowed = new Set(['href', 'rel', 'target', 'start', 'style', 'class', 'dir', 'tabindex', 'role', 'aria-label', 'scope'])
    expect([...names].filter((n) => !allowed.has(n))).toEqual([])
    expect(names.has('href')).toBe(true)
  })
  it('has no id and no event attribute, and every style is only text-align', () => {
    const html = render(SAMPLE)
    expect(html).not.toMatch(/\sid=/)
    expect(html).not.toMatch(/\son[a-z]+=/)
    for (const m of html.matchAll(/style="([^"]*)"/g)) expect(m[1]).toMatch(/^text-align:(left|right|center)$/)
  })
  it('every href is web or mail', () => {
    for (const m of render(SAMPLE).matchAll(/href="([^"]*)"/g)) expect(m[1]).toMatch(/^(https?:\/\/|mailto:)/)
  })
})

describe('size and nesting', () => {
  it('quotes deeper than the limit show their source text', () => {
    const src = `${'> '.repeat(12)}deep @qa`
    const html = render(src)
    expect((html.match(/<blockquote>/g) ?? []).length).toBe(10)
    expect(html).toContain('deep @qa')
  })
  it('lists deeper than the limit show their source text', () => {
    const src = Array.from({ length: 14 }, (_, i) => `${'  '.repeat(i)}- item${i}`).join('\n')
    const html = render(src)
    expect((html.match(/<ul>/g) ?? []).length).toBeLessThanOrEqual(10)
    expect(html).toContain('item13')
  })
  const patterns: Record<string, string> = {
    quotes: '> '.repeat(5000) + '@qa',
    'quotes, no space': '>'.repeat(10000),
    list: '- '.repeat(5000),
    brackets: '['.repeat(10000),
    emphasis: '*a'.repeat(5000),
    backticks: '`'.repeat(10000),
    lt: '<'.repeat(10000),
    pipes: '|'.repeat(10000),
    entities: '&#'.repeat(5000),
    'stars and brackets': '*['.repeat(5000),
    'nested links': '[a](b'.repeat(2000),
    'underscore star': '_*a'.repeat(3333),
  }
  for (const [name, src] of Object.entries(patterns)) {
    it(`${name} renders within a second and findTags too`, () => {
      const t0 = performance.now()
      const html = render(src.slice(0, 10000))
      expect(html.length).toBeGreaterThan(0)
      findTags(src.slice(0, 10000))
      expect(performance.now() - t0).toBeLessThan(1000)
    })
  }
  it('a realistic sample repeated to 20,000 characters', () => {
    const sample = '# Title\n\n- a **b** [c](https://a.example)\n- `d`\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n> q @qa\n\n```\ncode\n```\n\n'
    const src = sample.repeat(Math.ceil(20000 / sample.length))
    const t0 = performance.now()
    render(src)
    findTags(src)
    expect(performance.now() - t0).toBeLessThan(1000)
  })
})
