import { expect, test as base, type Browser, type Page } from '@playwright/test'
import { seedCards } from './support/cards.ts'
import { addDeveloper, closeItems, itemClosedHow, seedHolds, seedItem, seedManyItems, type SeedItem } from './support/inbox.ts'
import { E2E_ORIGIN } from './support/local-stack.ts'
import { createPerson, type Person } from './support/non-owner.ts'
import { pressAndWait, pressPlain } from './support/press.ts'
import { runId, signInAsOwner, signInWith } from './support/session.ts'

// Browser tests for the owner's inbox (specs/features/threads.md, "The owner's inbox"): the header count, the page, Dismiss, and the holds list
// of the card page. The items are written by an agent's seeded entries (plain SQL, e2e/support/inbox.ts), and what the database holds is
// checked after each step. Nothing resets the database between runs, so every project name carries an id made for this run and every test
// works in a project of its own; each test closes the owner's items it seeded BY ID (afterEach), so the owner's inbox and header count do not
// fill up with the leftovers of earlier runs. A person made for a test takes their items away when removed.

const test = base.extend<{ noBrowserProblems: void }>({
  noBrowserProblems: [
    async ({ page }, provide) => {
      const problems: string[] = []
      page.on('console', (message) => {
        const text = message.text()
        if (message.type() === 'error' || (message.type() === 'warning' && /hydrat/i.test(text))) problems.push(`console ${message.type()}: ${text}`)
      })
      page.on('pageerror', (error) => problems.push(`page error: ${error.message}`))
      await provide()
      expect(problems, 'console errors, hydration warnings or page errors').toEqual([])
    },
    { auto: true },
  ],
})

/** The ids of the owner's items this test seeded: closed by id after it, whatever happened in it. */
const seeded: string[] = []

test.beforeEach(() => {
  test.slow()
})
test.afterEach(async () => {
  await closeItems(seeded.splice(0))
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

/** A project of this run with cards #1 to #`cards`, as the signed-in owner. */
async function projectWithCards(page: Page, name: string, cards = 1, o: { signIn?: boolean } = {}) {
  const id = runId()
  if (o.signIn !== false) await signedIn(page)
  const projectName = `E2E IB ${name} ${id}`
  const slug = await newProject(page, projectName)
  await seedCards(slug, Array.from({ length: cards }, (_, i) => ({ title: `${name} card ${i + 1} ${id}`, stage: 'refining' as const })))
  return { slug, name: projectName, title: (n: number) => `${name} card ${n} ${id}` }
}

/** Seeds an item for the owner and remembers its id for the clean-up. */
async function seedForOwner(slug: string, card: number, item: SeedItem) {
  const made = await seedItem(slug, card, item)
  seeded.push(made.id)
  return made
}

const status = (page: Page) => page.locator('#inbox-status')
const itemOf = (page: Page, slug: string, card: number, entry: number) => page.locator(`li[data-item="${slug}/${card}/${entry}"]`)
const sideways = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)
const headerLink = (page: Page) => page.getByRole('banner').getByRole('link', { name: /^Inbox/ })
const threadOf = (page: Page) => page.getByRole('region', { name: 'Thread', exact: true })
const entryOf = (page: Page, n: number) => threadOf(page).locator(`#m${n}`)
const waitingOf = (page: Page) => page.getByRole('region', { name: 'Waiting on', exact: true })

/** The number in the badge of the header's Inbox link; 0 when there is no badge. */
async function headerCount(page: Page): Promise<number> {
  const badge = headerLink(page).locator('.ao-badge')
  return (await badge.count()) === 0 ? 0 : Number(await badge.textContent())
}

/** A browser context with scripts off that reuses the signed-in session. Short timeouts: a post that never finishes fails in seconds. */
async function plainContext(browser: Browser, page: Page) {
  const context = await browser.newContext({ javaScriptEnabled: false, storageState: await page.context().storageState(), baseURL: E2E_ORIGIN })
  context.setDefaultTimeout(10_000)
  context.setDefaultNavigationTimeout(10_000)
  return context
}

/** A page signed in as a person who is not the owner, in a context of its own. */
async function signedInAs(browser: Browser, person: Person) {
  const context = await browser.newContext({ baseURL: E2E_ORIGIN })
  const page = await context.newPage()
  await page.goto('/projects')
  await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible()
  await signInWith(page, person.email, person.password)
  await expect(page.getByRole('button', { name: 'Sign out' })).toBeVisible()
  return { page, close: () => context.close() }
}

// ---------------------------------------------------------------- 1

test('a blocking question to the Approver role shows in the header and on the page, with who wrote it and what the owner can do', async ({ page }) => {
  const project = await projectWithCards(page, 'Question')
  await page.goto('/projects')
  const before = await headerCount(page)
  const made = await seedForOwner(project.slug, 1, { cause: 'question', blocking: true, authorName: 'Grok Bot' })

  await page.goto('/projects')
  expect(await headerCount(page)).toBe(before + 1)
  await expect(headerLink(page)).toHaveAttribute('aria-label', `Inbox, ${before + 1} open ${before + 1 === 1 ? 'item' : 'items'}`)
  // Inbox comes before Decisions, in one group.
  const names = await page.getByRole('banner').getByRole('link').evaluateAll((els) => els.map((e) => (e.textContent ?? '').trim()))
  expect(names.findIndex((n) => n.startsWith('Inbox'))).toBeGreaterThan(-1)
  expect(names.findIndex((n) => n.startsWith('Inbox'))).toBeLessThan(names.findIndex((n) => n.startsWith('Decisions')))

  await headerLink(page).click()
  await expect(page).toHaveURL(/\/inbox$/)
  await expect(page.getByRole('heading', { name: 'Inbox', level: 1 })).toBeVisible()
  await expect(headerLink(page)).toHaveAttribute('aria-current', 'page')
  const item = itemOf(page, project.slug, 1, made.entry)
  await expect(item.getByRole('heading', { level: 2 })).toHaveText(`m${made.entry} on #1 ${project.title(1)}, ${project.name}`)
  await expect(item).toContainText('Question to Approver, your role')
  await expect(item.locator('.ao-badge')).toHaveText(['Blocking'])
  await expect(item.locator('.ao-actor[data-kind="agent"]')).toHaveCount(1)
  await expect(item.locator('.ao-entry-meta')).toContainText('Agent Grok Bot')
  await expect(item).toContainText('You can answer it or withdraw it on the card.')
  await expect(item.getByRole('button')).toHaveCount(0) // the Dismiss disclosure is closed: its button is not shown yet

  await item.getByRole('link', { name: new RegExp(`^m${made.entry} on #1`) }).click()
  await expect(page).toHaveURL(new RegExp(`/projects/${project.slug}/cards/1\\?before=\\d+#m${made.entry}$`))
  await expect(entryOf(page, made.entry)).toBeVisible()
})

// ---------------------------------------------------------------- 2

test('dismissing a question asks first, leaves the question open on the card, and the count drops', async ({ page }) => {
  const project = await projectWithCards(page, 'Dismiss')
  await page.goto('/projects')
  const before = await headerCount(page)
  const made = await seedForOwner(project.slug, 1, { cause: 'question', blocking: true, authorName: 'Grok Bot' })
  await page.goto('/inbox')
  const item = itemOf(page, project.slug, 1, made.entry)
  await expect(item).toBeVisible()
  expect(await headerCount(page)).toBe(before + 1)

  await item.locator('summary', { hasText: /^Dismiss/ }).click()
  await expect(item).toContainText(`Dismiss m${made.entry} without answering? It leaves your inbox, but the question stays open on the card and still holds it.`)
  await pressAndWait(page, item.getByRole('button', { name: new RegExp(`^Yes, dismiss m${made.entry}`) }))

  await expect(page).toHaveURL(new RegExp(`/inbox\\?dismissed=${project.slug}\\.1\\.${made.entry}#inbox-status$`))
  await expect(status(page)).toHaveText(`Dismissed m${made.entry} on #1 in ${project.name}.`)
  await expect(status(page)).toBeFocused()
  // The note is one sentence in one element (it is a flex row): single spaces, the full stop attached, at a wide and a phone width.
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 900 })
    await expect(status(page).locator(':scope > *')).toHaveCount(1)
    const text = await status(page).evaluate((e) => (e as HTMLElement).innerText)
    expect(text, `the note at ${width}`).toBe(`Dismissed m${made.entry} on #1 in ${project.name}.`)
    expect(text).not.toMatch(/ {2}| \.$/)
    // One run of text, not columns: no taller than a few lines of text at 390.
    expect((await status(page).boundingBox())!.height, `the note at ${width}`).toBeLessThan(width === 390 ? 110 : 60)
  }
  await page.setViewportSize({ width: 1280, height: 720 })
  await expect(itemOf(page, project.slug, 1, made.entry)).toHaveCount(0)
  expect(await headerCount(page)).toBe(before)
  expect(await itemClosedHow(made.id)).toBe('dismissed')

  // Dismissing never answers: the question is still open and still holds the card, and Waiting on says so.
  await page.goto(`/projects/${project.slug}/cards/1`)
  await expect(entryOf(page, made.entry).locator('.ao-badge')).toHaveText(['Open', 'Blocking'])
  await expect(waitingOf(page)).toContainText('Blocking: 1 open item stops Moving forward, Send for approval and Approve until it is answered or withdrawn.')
})

// ---------------------------------------------------------------- 3

test('a tag is dismissed with one press and the page says so', async ({ page }) => {
  const project = await projectWithCards(page, 'Tag')
  const made = await seedForOwner(project.slug, 1, { cause: 'tag', authorName: 'Grok Bot' })
  await page.goto('/inbox')
  const item = itemOf(page, project.slug, 1, made.entry)
  await expect(item).toContainText('You were tagged')
  await expect(item.locator('details')).toHaveCount(0)
  await pressAndWait(page, item.getByRole('button', { name: `Dismiss m${made.entry} on #1 in ${project.name}` }))
  await expect(status(page)).toHaveText(`Dismissed m${made.entry} on #1 in ${project.name}.`)
  await expect(itemOf(page, project.slug, 1, made.entry)).toHaveCount(0)
  expect(await itemClosedHow(made.id)).toBe('dismissed')
})

test('a withdrawn question names who withdrew it and is dismissed with one press', async ({ page }) => {
  const project = await projectWithCards(page, 'Withdrawn')
  const made = await seedForOwner(project.slug, 1, { cause: 'withdrawn', authorName: 'Grok Bot' })
  await page.goto('/inbox')
  const item = itemOf(page, project.slug, 1, made.entry)
  await expect(item.locator('.ao-inbox-cause')).toHaveText('Your question was withdrawn by Grok Bot')
  await expect(item.locator('.ao-inbox-cause bdi')).toHaveText('Grok Bot')
  await expect(item).not.toContainText('You can')
  await expect(item.locator('details')).toHaveCount(0)
  await pressAndWait(page, item.getByRole('button', { name: `Dismiss m${made.entry} on #1 in ${project.name}` }))
  await expect(status(page)).toHaveText(`Dismissed m${made.entry} on #1 in ${project.name}.`)
  expect(await itemClosedHow(made.id)).toBe('dismissed')
})

// ---------------------------------------------------------------- 4

test('answering the question on the card page removes its item and the header count drops after the answer, without a reload', async ({ page }) => {
  const project = await projectWithCards(page, 'Answer')
  await page.goto('/projects')
  const before = await headerCount(page)
  const made = await seedForOwner(project.slug, 1, { cause: 'question', blocking: true })
  await page.goto(`/projects/${project.slug}/cards/1`)
  expect(await headerCount(page)).toBe(before + 1)

  const q = entryOf(page, made.entry)
  await q.locator('summary', { hasText: /^Answer/ }).click()
  await q.getByLabel(new RegExp(`^Answer to m${made.entry}`)).fill('Yes, go ahead.')
  await q.getByRole('button', { name: `Post answer to m${made.entry}` }).click()
  await expect(page).toHaveURL(new RegExp(`\\?done=answered&entry=${made.entry}#thread-status$`))
  // The page it lands on was drawn after the answer: no reload by the test.
  await expect.poll(() => headerCount(page)).toBe(before)
  expect(await itemClosedHow(made.id)).toBe('acted')

  await page.goto('/inbox')
  await expect(itemOf(page, project.slug, 1, made.entry)).toHaveCount(0)
})

// ---------------------------------------------------------------- 5

test('a person sees their items newest first across two projects, 50 to a page with older and newest links, and the empty state', async ({ page, browser }) => {
  const id = runId()
  await signedIn(page)
  const a = await newProject(page, `E2E IB Paging A ${id}`)
  const b = await newProject(page, `E2E IB Paging B ${id}`)
  await seedCards(a, [{ title: `A one ${id}`, stage: 'refining' }, { title: `A two ${id}`, stage: 'refining' }])
  await seedCards(b, [{ title: `B one ${id}`, stage: 'refining' }])
  const person = await createPerson(a)
  try {
    await addDeveloper(b, person.handle)
    const me = { handle: person.handle }
    const view = await signedInAs(browser, person)
    try {
      // Empty first.
      await view.page.goto('/inbox')
      await expect(view.page.locator('.ao-empty-box')).toHaveText('Nothing in your inbox.')
      await expect(view.page.getByRole('link', { name: 'Decisions page' })).toHaveAttribute('href', '/decisions')
      expect(await headerCount(view.page)).toBe(0)

      // Five items, written in an order that matches neither the order shown nor its reverse (newest first: B1, A2, A1-late, B1-early, A1).
      const t = (s: string) => `2026-12-10T10:00:${s}Z`
      const x1 = await seedItem(a, 1, { for: me, cause: 'answer', at: t('03.000000') })
      const x2 = await seedItem(b, 1, { for: me, cause: 'answer', at: t('01.000000') })
      const x3 = await seedItem(a, 2, { for: me, cause: 'answer', at: t('05.000000') })
      const x4 = await seedItem(b, 1, { for: me, cause: 'answer', at: t('04.000000') })
      const x5 = await seedItem(a, 1, { for: me, cause: 'answer', at: t('02.000000') })
      await view.page.goto('/inbox')
      await expect(view.page.getByText('5 open items.')).toBeVisible()
      const order = await view.page.locator('li[data-item]').evaluateAll((els) => els.map((e) => (e as HTMLElement).dataset.item))
      expect(order).toEqual([`${a}/2/${x3.entry}`, `${b}/1/${x4.entry}`, `${a}/1/${x1.entry}`, `${a}/1/${x5.entry}`, `${b}/1/${x2.entry}`])
      expect(await headerCount(view.page)).toBe(5)
    } finally {
      await view.close()
    }
  } finally {
    await person.remove()
  }
})

test('55 items are 50 on the first page and 5 on the second, with a link each way', async ({ page, browser }) => {
  const id = runId()
  await signedIn(page)
  const slug = await newProject(page, `E2E IB Many ${id}`)
  await seedCards(slug, [{ title: `Many ${id}`, stage: 'refining' }])
  const person = await createPerson(slug)
  try {
    await seedManyItems(slug, 1, 55, { handle: person.handle })
    const view = await signedInAs(browser, person)
    try {
      await view.page.goto('/inbox')
      await expect(view.page.getByText('55 open items.')).toBeVisible()
      await expect(view.page.locator('li[data-item]')).toHaveCount(50)
      expect(await headerCount(view.page)).toBe(55)
      await expect(view.page.getByRole('link', { name: 'Show the newest items' })).toHaveCount(0)
      await view.page.getByRole('link', { name: 'Show older items' }).click()
      await expect(view.page).toHaveURL(/\/inbox\?before=[A-Za-z0-9_-]+$/)
      await expect(view.page.locator('li[data-item]')).toHaveCount(5)
      await expect(view.page.getByRole('link', { name: 'Show older items' })).toHaveCount(0)
      await view.page.getByRole('link', { name: 'Show the newest items' }).click()
      await expect(view.page).toHaveURL(/\/inbox$/)
      await expect(view.page.locator('li[data-item]')).toHaveCount(50)
      // An older page with nothing on it (an address written by hand that points beyond the end).
      await view.page.goto(`/inbox?before=${Buffer.from('v1|2020-01-01T00:00:00.000000Z|00000000-0000-4000-8000-000000000000', 'utf8').toString('base64url')}`)
      await expect(view.page.getByText('No older items.')).toBeVisible()
      await expect(view.page.getByRole('link', { name: 'Show the newest items' })).toBeVisible()
    } finally {
      await view.close()
    }
  } finally {
    await person.remove()
  }
})

// ---------------------------------------------------------------- 7

test('with JavaScript off: a question is dismissed through the disclosure and a tag with one press, and the notes show', async ({ page, browser }) => {
  const project = await projectWithCards(page, 'No JS', 2)
  const question = await seedForOwner(project.slug, 1, { cause: 'question', blocking: false })
  const tag = await seedForOwner(project.slug, 2, { cause: 'tag' })
  const context = await plainContext(browser, page)
  try {
    const plain = await context.newPage()
    await plain.goto('/inbox')
    const q = itemOf(plain, project.slug, 1, question.entry)
    await q.locator('summary', { hasText: /^Dismiss/ }).click()
    await expect(q).toContainText('the question stays open on the card.')
    await pressPlain(plain, q.getByRole('button', { name: new RegExp(`^Yes, dismiss m${question.entry}`) }))
    await expect(plain).toHaveURL(new RegExp(`/inbox\\?dismissed=${project.slug}\\.1\\.${question.entry}#inbox-status$`))
    await expect(status(plain)).toHaveText(`Dismissed m${question.entry} on #1 in ${project.name}.`)
    await expect(itemOf(plain, project.slug, 1, question.entry)).toHaveCount(0)

    const t = itemOf(plain, project.slug, 2, tag.entry)
    await pressPlain(plain, t.getByRole('button', { name: new RegExp(`^Dismiss m${tag.entry}`) }))
    await expect(status(plain)).toHaveText(`Dismissed m${tag.entry} on #2 in ${project.name}.`)
    await expect(itemOf(plain, project.slug, 2, tag.entry)).toHaveCount(0)
  } finally {
    await context.close()
  }
  expect(await itemClosedHow(question.id)).toBe('dismissed')
  expect(await itemClosedHow(tag.id)).toBe('dismissed')
})

test('a person who is not the owner cannot dismiss: the form says so, with scripts and without, and the item stays open', async ({ page, browser }) => {
  const id = runId()
  await signedIn(page)
  const slug = await newProject(page, `E2E IB Forbidden ${id}`)
  await seedCards(slug, [{ title: `Forbidden ${id}`, stage: 'refining' }])
  const person = await createPerson(slug)
  try {
    const made = await seedItem(slug, 1, { for: { handle: person.handle }, cause: 'answer' })
    const view = await signedInAs(browser, person)
    try {
      const item = (p: Page) => itemOf(p, slug, 1, made.entry)
      const button = (p: Page) => item(p).getByRole('button', { name: new RegExp(`^Dismiss m${made.entry}`) })
      await view.page.goto('/inbox')
      await pressAndWait(view.page, button(view.page))
      await expect(item(view.page).locator('[role="alert"]')).toHaveText("You can't change anything in this project.")
      expect(await itemClosedHow(made.id)).toBeNull()

      // Without scripts the post comes back as a page with the same sentence in the form (a bound action that is a new function on every render would never finish).
      const plainContext = await browser.newContext({ javaScriptEnabled: false, storageState: await view.page.context().storageState(), baseURL: E2E_ORIGIN })
      plainContext.setDefaultTimeout(10_000)
      plainContext.setDefaultNavigationTimeout(10_000)
      try {
        const plain = await plainContext.newPage()
        await plain.goto('/inbox')
        await pressPlain(plain, button(plain))
        await expect(item(plain).locator('[role="alert"]')).toHaveText("You can't change anything in this project.")
        expect(await itemClosedHow(made.id)).toBeNull()
      } finally {
        await plainContext.close()
      }
    } finally {
      await view.close()
    }
  } finally {
    await person.remove()
  }
})

// ---------------------------------------------------------------- 8

test('an address that names an item or a page that is not there never makes the page say or show something false', async ({ page }) => {
  const mine = await projectWithCards(page, 'Forged mine')
  const other = await projectWithCards(page, 'Forged other', 1, { signIn: false })
  const open = await seedForOwner(mine.slug, 1, { cause: 'tag' })
  const elsewhere = await seedForOwner(other.slug, 1, { cause: 'tag' })

  for (const query of [
    // An item that is open, an entry that does not exist, a card that does not exist, a project that does not exist, malformed.
    `dismissed=${mine.slug}.1.${open.entry}`,
    `dismissed=${other.slug}.1.${elsewhere.entry}`,
    `dismissed=${mine.slug}.1.999`,
    `dismissed=${mine.slug}.99.${open.entry}`,
    `dismissed=nope.1.1`,
    `dismissed=${mine.slug}.1`,
    `dismissed=${mine.slug}.01.${open.entry}`,
    `dismissed=${mine.slug}.1.${open.entry}&dismissed=${other.slug}.1.${elsewhere.entry}`,
    `dismissed=${'a'.repeat(300)}`,
    `dismissed=%2e%2e%2f`,
    // A position that cannot be read, repeated, too long, or from nowhere.
    `before=zzz`,
    `before=${'A'.repeat(400)}`,
    `before=a&before=b`,
    `before=%27%20or%201%3D1`,
    `before=${Buffer.from('v1|2099-01-01T00:00:00.000000Z|00000000-0000-4000-8000-000000000000', 'utf8').toString('base64url').slice(0, -3)}`,
  ]) {
    const response = await page.goto(`/inbox?${query}`)
    expect(response?.status(), query).toBe(200)
    await expect(page.getByRole('heading', { name: 'Inbox', level: 1 })).toBeVisible()
    await expect(status(page), query).toHaveCount(0)
    // The newest page, with the owner's own open items on it.
    await expect(itemOf(page, mine.slug, 1, open.entry), query).toBeVisible()
    await expect(page.getByText('No older items.'), query).toHaveCount(0)
  }
  // Nothing was closed by any of it.
  expect(await itemClosedHow(open.id)).toBeNull()
  expect(await itemClosedHow(elsewhere.id)).toBeNull()
})

// ---------------------------------------------------------------- 9

test('at 390, 768 and 1280 the inbox and the header have no sideways scroll, the switcher keeps room and nothing in the header touches', async ({ page }) => {
  const project = await projectWithCards(page, 'Widths')
  await seedForOwner(project.slug, 1, { cause: 'question', blocking: true, authorName: 'An Agent With A Very Long Display Name That Goes On And On Beyond The Width Of Any Phone' })
  for (const width of [390, 768, 1280]) {
    await page.setViewportSize({ width, height: 900 })
    for (const path of ['/inbox', `/projects/${project.slug}`]) {
      await page.goto(path)
      await expect(headerLink(page)).toBeVisible()
      await expect(page.getByRole('banner').getByRole('link', { name: /^Decisions/ })).toBeVisible()
      await expect(page.getByRole('button', { name: 'Sign out' })).toBeVisible()
      expect(await sideways(page), `${path} at ${width}`).toBeLessThanOrEqual(0)
      // On a phone the switcher is the bar beside the links on the second row: it keeps at least 8rem. From 640px it is as wide as its text.
      const trigger = await page.getByRole('banner').locator('[data-slot="menu-trigger"]').boundingBox()
      if (width < 640) expect(trigger!.width, `the switcher is too narrow at ${width}`).toBeGreaterThanOrEqual(128)
      const boxes = await page.getByRole('banner').locator('a, button, span.max-w-24').evaluateAll((els) =>
        els.filter((e) => (e as HTMLElement).offsetParent !== null).map((e) => { const r = e.getBoundingClientRect(); return { name: (e.textContent ?? '').trim().slice(0, 20), left: r.left, right: r.right, top: r.top, bottom: r.bottom } }),
      )
      for (const [i, x] of boxes.entries()) {
        for (const y of boxes.slice(i + 1)) {
          const sameLine = x.top < y.bottom && y.top < x.bottom
          const gap = Math.max(y.left - x.right, x.left - y.right)
          expect(sameLine && gap < 4, `${x.name} and ${y.name} touch or overlap in the header at ${width}`).toBe(false)
        }
      }
    }
  }
})

// ---------------------------------------------------------------- 10

test('a card with 25 open blocking questions lists 20 holds with who can lift each, "and 5 more", a hint with three numbers and a board badge with three', async ({ page }) => {
  const project = await projectWithCards(page, 'Holds')
  const numbers = await seedHolds(project.slug, 1, 25)
  expect(numbers).toHaveLength(25)
  const [first, second, third] = numbers as [number, number, number]
  await page.goto(`/projects/${project.slug}/cards/1`)
  const waiting = waitingOf(page)
  await expect(waiting).toContainText('Blocking: 25 open items stop Moving forward, Send for approval and Approve until they are answered or withdrawn.')
  await expect(waiting.locator('li[data-hold]')).toHaveCount(20)
  await expect(waiting.locator('li[data-hold]').first()).toHaveText(`m${first} question from Agent Inbox Test Bot to Role Approver. Answer: you. Withdraw: Agent Inbox Test Bot or you.`)
  await expect(waiting).toContainText('and 5 more. The thread lists every entry.')
  await expect(page.locator('.ao-actions-hint')).toHaveText(`Blocked by m${first}, m${second}, m${third} and 22 more: see Waiting on.`)
  // The links in the hint and in the rows go to the entries.
  await expect(page.locator('.ao-actions-hint').getByRole('link')).toHaveCount(3)
  expect(await sideways(page)).toBeLessThanOrEqual(0)

  await page.goto(`/projects/${project.slug}/board`)
  await expect(page.locator('.ao-badge-limit .sr-only').first()).toHaveText(`: m${first}, m${second}, m${third} and 22 more`)
})
