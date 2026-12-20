import { expect, test as base, type Locator, type Page } from '@playwright/test'
import { seedCards } from './support/cards.ts'
import { runId, signInAsOwner } from './support/session.ts'

// Browser tests for Markdown in the card texts and criteria (docs/tech/markdown.md). Cards are seeded with plain SQL
// (support/cards.ts): the texts are stored as typed, and the page renders them. The attack card is the point: nothing
// typed may make an element, an attribute or a request the renderer does not write itself.

const test = base.extend<{ noBrowserProblems: void }>({
  noBrowserProblems: [
    async ({ page }, provide) => {
      const problems: string[] = []
      page.on('console', (message) => {
        const text = message.text()
        if (message.type() === 'error' || (message.type() === 'warning' && /hydrat/i.test(text))) {
          problems.push(`console ${message.type()}: ${text}`)
        }
      })
      page.on('pageerror', (error) => problems.push(`page error: ${error.message}`))
      await provide()
      expect(problems, 'console errors, hydration warnings or page errors').toEqual([])
    },
    { auto: true },
  ],
})

test.beforeEach(() => {
  test.slow()
})

async function signedIn(page: Page) {
  await page.goto('/projects')
  await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible()
  await signInAsOwner(page)
  await expect(page.getByRole('button', { name: 'Sign out' })).toBeVisible()
}

async function newProject(page: Page, name: string): Promise<string> {
  await page.goto('/projects/new')
  await page.getByLabel('Name').fill(name)
  await page.getByRole('button', { name: 'Create project' }).click()
  await expect(page.getByRole('heading', { name, level: 1 })).toBeVisible()
  return new URL(page.url()).pathname.split('/')[2] ?? ''
}

const SAMPLE = [
  '# Heading one',
  '',
  '## Heading two',
  '',
  'A paragraph with **bold**, *italic*, ~~gone~~ and `inline code`.',
  'Second line of the paragraph.',
  '',
  '- first',
  '- second',
  '',
  '1. one',
  '2. two',
  '',
  '| Name | Value |',
  '|:-----|------:|',
  '| a | 1 |',
  '| b | 2 |',
  '',
  '> a quoted line',
  '',
  '```',
  'const x = 1',
  '```',
  '',
  'See [the docs](https://github.com/example/docs) and write to [me](mailto:owner@example.test).',
].join('\n')

const ATTACK = [
  '<script>window.__x = 1</script>',
  '',
  '<img src="https://tracker.invalid/pixel.png" onerror="window.__x = 2">',
  '',
  '<iframe src="https://tracker.invalid/frame"></iframe>',
  '',
  '[click](javascript:window.__x=3)',
  '',
  '[data](data:text/html;base64,PHNjcmlwdD53aW5kb3cuX194PTQ8L3NjcmlwdD4=)',
  '',
  '![tracked](https://tracker.invalid/p.png)',
  '',
  '[deceptive](https://evil.example/login)',
  '',
  '<svg onload="window.__x = 5"></svg>',
].join('\n')

async function openCard(page: Page, slug: string, n = 1) {
  await page.goto(`/projects/${slug}/cards/${n}`)
  await expect(page.getByRole('heading', { level: 2 })).toBeVisible()
}

const forbidden = (scope: Locator) => scope.locator('img, iframe, svg, object, embed, script, style')

async function expectSafe(scope: Locator) {
  await expect(forbidden(scope)).toHaveCount(0)
  const hrefs = await scope.locator('a[href]').evaluateAll((links) => links.map((a) => a.getAttribute('href') ?? ''))
  for (const href of hrefs) expect(href).toMatch(/^(https?:\/\/|mailto:)/)
}

test('the sample renders as Markdown on the card page', async ({ page }) => {
  const id = runId()
  await signedIn(page)
  const slug = await newProject(page, `E2E Markdown ${id}`)
  await seedCards(slug, [
    { title: `Sample ${id}`, texts: { problem: SAMPLE }, criteria: ['Works:\n\n- on a phone\n- on a desktop', 'Plain **bold** criterion'] },
  ])
  await openCard(page, slug)
  const problem = page.locator('.ao-md').first()
  // The page outline is untouched (h1 project, h2 card, h3 section); Markdown starts at h4.
  await expect(problem.getByRole('heading', { name: 'Heading one', level: 4 })).toBeVisible()
  await expect(problem.getByRole('heading', { name: 'Heading two', level: 5 })).toBeVisible()
  await expect(page.getByRole('heading', { level: 1 })).toHaveCount(1)
  await expect(problem.locator('ul > li')).toHaveText(['first', 'second'])
  await expect(problem.locator('ol > li')).toHaveText(['one', 'two'])
  await expect(problem.locator('strong')).toHaveText('bold')
  await expect(problem.locator('del')).toHaveText('gone')
  await expect(problem.locator('p br')).toHaveCount(1)
  await expect(problem.getByRole('columnheader')).toHaveText(['Name', 'Value'])
  await expect(problem.getByRole('cell')).toHaveText(['a', '1', 'b', '2'])
  await expect(problem.locator('blockquote')).toHaveText('a quoted line')
  await expect(problem.locator('pre code')).toHaveText('const x = 1')
  await expect(problem.locator('p code')).toHaveText('inline code')
  const web = problem.getByRole('link', { name: /the docs/ })
  await expect(web).toHaveAttribute('href', 'https://github.com/example/docs')
  await expect(web).toHaveAttribute('target', '_blank')
  await expect(web).toHaveAttribute('rel', 'noreferrer noopener')
  await expect(web).toContainText('(opens in a new tab)')
  await expect(problem.locator('.ao-md-host').first()).toHaveText('(github.com)')
  const mail = problem.getByRole('link', { name: 'me' })
  await expect(mail).toHaveAttribute('href', 'mailto:owner@example.test')
  expect(await mail.getAttribute('target')).toBeNull()
  // A criterion with a list in it, and one with emphasis.
  await expect(page.locator('#criterion-1 .ao-md li')).toHaveText(['on a phone', 'on a desktop'])
  await expect(page.locator('#criterion-2 .ao-md strong')).toHaveText('bold')
})

test('the attack card shows its HTML as text and runs nothing, and the edit form keeps the source', async ({ page }) => {
  const id = runId()
  const hosts: string[] = []
  let dialogs = 0
  page.on('dialog', async (dialog) => {
    dialogs += 1
    await dialog.dismiss()
  })
  page.on('request', (request) => {
    if (request.url().includes('tracker.invalid')) hosts.push(request.url())
  })
  await signedIn(page)
  const slug = await newProject(page, `E2E Markdown Attack ${id}`)
  await seedCards(slug, [{ title: `Attack ${id}`, texts: { problem: ATTACK, technicalApproach: ATTACK }, criteria: [ATTACK] }])
  await openCard(page, slug)
  const all = page.locator('.ao-md')
  for (const scope of await all.all()) await expectSafe(scope)
  expect(await page.evaluate(() => (window as unknown as { __x?: number }).__x)).toBeUndefined()
  const problem = all.first()
  await expect(problem).toContainText('<script>window.__x = 1</script>')
  // A web address inside HTML shown as text is an ordinary link (docs/tech/markdown.md), so check the pieces around it.
  await expect(problem).toContainText('<img src="')
  await expect(problem).toContainText('onerror="window.__x = 2">')
  await expect(problem).toContainText('click')
  await expect(problem.getByRole('link', { name: /click/ })).toHaveCount(0)
  await expect(problem.getByText('Image:')).toBeVisible()
  await expect(problem.getByRole('link', { name: /tracked/ })).toHaveAttribute('href', 'https://tracker.invalid/p.png')
  await expect(problem.locator('a[href^="https://evil.example"] + .ao-md-host')).toHaveText('(evil.example)')
  // Nothing fetched the image host: the image is a link, not a load.
  expect(hosts).toEqual([])
  expect(dialogs).toBe(0)

  // Through the real edit form: what was typed is what comes back.
  await page.getByRole('link', { name: 'Edit card #1' }).click()
  await expect(page.getByRole('heading', { name: 'Edit card #1', level: 2 })).toBeVisible()
  const textarea = page.getByLabel('Problem', { exact: true })
  const typed = '<script>window.__x = 9</script>\n\n[x](javascript:alert(1)) and **bold**'
  await textarea.fill(typed)
  await page.getByRole('button', { name: 'Save changes' }).click()
  await expect(page).toHaveURL(new RegExp(`/projects/${slug}/cards/1\\?saved=2#card-status$`))
  await expectSafe(page.locator('.ao-md').first())
  await page.getByRole('link', { name: 'Edit card #1' }).click()
  await expect(page.getByRole('heading', { name: 'Edit card #1', level: 2 })).toBeVisible()
  await expect(page.getByLabel('Problem', { exact: true })).toHaveValue(typed)
  expect(await page.evaluate(() => (window as unknown as { __x?: number }).__x)).toBeUndefined()
})

test('the Markdown hint is in the edit form', async ({ page }) => {
  const id = runId()
  await signedIn(page)
  const slug = await newProject(page, `E2E Markdown Hint ${id}`)
  await seedCards(slug, [{ title: `Hint ${id}` }])
  await page.setViewportSize({ width: 768, height: 900 })
  await page.goto(`/projects/${slug}/cards/1/edit`)
  await expect(page.getByText('Texts and criteria use Markdown: headings, lists, tables, quotes, code and links. HTML is shown as text.')).toBeVisible()
})

test('the same elements and the same absences with JavaScript off', async ({ page, browser }) => {
  const id = runId()
  await signedIn(page)
  const slug = await newProject(page, `E2E Markdown NoJS ${id}`)
  await seedCards(slug, [{ title: `NoJS ${id}`, texts: { problem: SAMPLE, technicalApproach: ATTACK }, criteria: ['A\n\n- b\n- c'] }])
  const context = await browser.newContext({ javaScriptEnabled: false, storageState: await page.context().storageState() })
  context.setDefaultTimeout(10_000)
  context.setDefaultNavigationTimeout(10_000)
  try {
    const plain = await context.newPage()
    await plain.goto(`/projects/${slug}/cards/1`)
    const sample = plain.locator('.ao-md').first()
    await expect(sample.getByRole('heading', { name: 'Heading one', level: 4 })).toBeVisible()
    await expect(sample.locator('ul > li')).toHaveCount(2)
    await expect(sample.getByRole('columnheader')).toHaveCount(2)
    await expect(sample.getByRole('link', { name: /the docs/ })).toHaveAttribute('target', '_blank')
    await expect(plain.locator('#criterion-1 .ao-md li')).toHaveCount(2)
    for (const scope of await plain.locator('.ao-md').all()) await expectSafe(scope)
    await expect(plain.locator('.ao-md').nth(1)).toContainText('<script>window.__x = 1</script>')
  } finally {
    await context.close()
  }
})

for (const width of [390, 768, 1280]) {
  test(`no sideways page scroll at ${width}px with a wide table, a long code line and a long address; the table scrolls by keyboard`, async ({ page }) => {
    const id = runId()
    await signedIn(page)
    const slug = await newProject(page, `E2E Markdown Wide ${width} ${id}`)
    const cols = Array.from({ length: 12 }, (_, i) => `Column number ${i + 1}`)
    const table = [`| ${cols.join(' | ')} |`, `|${cols.map(() => '---').join('|')}|`, `| ${cols.map((_, i) => `cell value ${i + 1}`).join(' | ')} |`].join('\n')
    // A link in the last column: its hidden "(opens in a new tab)" note must be clipped by the table region, not widen the page.
    const linked = [`| ${cols.join(' | ')} |`, `|${cols.map(() => '---').join('|')}|`, `| ${cols.map((_, i) => (i === 11 ? '[last link](https://example.test/last)' : `cell ${i + 1}`)).join(' | ')} |`].join('\n')
    const text = [table, linked, '```\n' + 'x'.repeat(300) + '\n```', 'https://example.test/' + 'a'.repeat(300), '[' + 'w'.repeat(200) + '](https://example.test/' + 'b'.repeat(200) + ')'].join('\n\n')
    await seedCards(slug, [{ title: `Wide ${id}`, texts: { problem: text }, criteria: [text] }])
    await page.setViewportSize({ width, height: 900 })
    await openCard(page, slug)
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0)
    const region = page.locator('.ao-md-table').first()
    await expect(page.locator('.ao-md-table').nth(1).getByRole('link', { name: 'last link' })).toHaveCount(1)
    await region.focus()
    await expect(region).toBeFocused()
    await page.keyboard.press('ArrowRight')
    await expect.poll(() => region.evaluate((e) => e.scrollLeft)).toBeGreaterThan(0)
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0)
  })
}

test('the keyboard reaches the Markdown links and the table in reading order, each with the 2px ring', async ({ page }) => {
  const id = runId()
  await signedIn(page)
  const slug = await newProject(page, `E2E Markdown Keys ${id}`)
  await seedCards(slug, [
    { title: `Keys ${id}`, texts: { problem: '[first](https://a.example/one)\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n[second](https://a.example/two)' } },
  ])
  await openCard(page, slug)
  const stops: string[] = []
  await page.locator('body').click({ position: { x: 1, y: 1 } })
  for (let i = 0; i < 60 && stops.length < 3; i++) {
    await page.keyboard.press('Tab')
    const info = await page.evaluate(() => {
      const e = document.activeElement as HTMLElement
      if (!e.closest('.ao-md')) return null
      const s = getComputedStyle(e)
      return { label: e.matches('a') ? (e.textContent ?? '').replace(/\s*\(opens in a new tab\)$/, '') : 'table', width: s.outlineWidth, style: s.outlineStyle }
    })
    if (info) {
      expect(info.width).toBe('2px')
      expect(info.style).toBe('solid')
      stops.push(info.label)
    }
  }
  expect(stops).toEqual(['first', 'table', 'second'])
})
