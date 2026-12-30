import { expect, test as base, type Page } from '@playwright/test'
import { archiveProjectElsewhere, seedCards } from './support/cards.ts'
import { decisionRows, seedDecision, withdrawOpenDecisions } from './support/decisions.ts'
import { closeItems, seedItem } from './support/inbox.ts'
import { askAgentBlocking, seedOwnerItems } from './support/live-pages.ts'
import { E2E_ORIGIN } from './support/local-stack.ts'
import { pressAndWait } from './support/press.ts'
import { runId, signInAsOwner } from './support/session.ts'

// Browser tests for the pages that refresh themselves (specs/features/threads.md, "Pages that refresh"): the board, the Decisions page and the
// newest inbox page poll a stamp of their own, and every poll carries the header counts. Writes "behind the page's back" are plain SQL on
// the local stack (e2e/support); the ones that need the real write path go through a second page. Every test works in a project of its own,
// counts only what it made, and closes by id every inbox item and Decision it created (afterEach). Tests that count requests use the
// browser's fake clock (`page.clock`), as e2e/live.spec.ts does; the others wait for a real poll (five seconds) with a generous timeout.

const test = base.extend<{ noise: { allow: (pattern: RegExp) => void }; noBrowserProblems: void }>({
  noise: async ({}, provide) => {
    await provide({ allow: () => {} })
  },
  noBrowserProblems: [
    async ({ page, noise }, provide) => {
      const problems: string[] = []
      const tolerated = [] as RegExp[]
      noise.allow = (pattern) => tolerated.push(pattern)
      page.on('console', (message) => {
        const text = message.text()
        const bad = message.type() === 'error' || (message.type() === 'warning' && /hydrat/i.test(text))
        if (bad && !tolerated.some((t) => t.test(text))) problems.push(`console ${message.type()}: ${text}`)
      })
      page.on('pageerror', (error) => problems.push(`page error: ${error.message}`))
      await provide()
      expect(problems, 'console errors, hydration warnings or page errors').toEqual([])
    },
    { auto: true },
  ],
})

/** What this test seeded in the owner's inbox and Decisions: closed by id / by project after it, whatever happened in it. */
const seededItems: string[] = []
const decisionProjects: string[] = []

test.beforeEach(() => {
  test.slow()
})
test.afterEach(async () => {
  await closeItems(seededItems.splice(0))
  await withdrawOpenDecisions(decisionProjects.splice(0))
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

/** A project of this run with `cards` cards in Backlog (#1 to #cards), the owner signed in. */
async function projectWithCards(page: Page, name: string, cards = 1, signIn = true) {
  const id = runId()
  if (signIn) await signedIn(page)
  const slug = await newProject(page, `E2E LP ${name} ${id}`)
  await seedCards(slug, Array.from({ length: cards }, (_, i) => ({ title: `${name} card ${i + 1} ${id}`, stage: 'backlog' as const })))
  return { slug, id }
}

const region = (page: Page) => page.locator('[data-live-region]')
const showNew = (page: Page) => page.getByRole('button', { name: 'Show new activity' })
const boardCards = (page: Page) => page.locator('li.ao-card')
const headerLink = (page: Page, name: 'Inbox' | 'Decisions') => page.getByRole('banner').getByRole('link', { name: new RegExp(`^${name}`) })
const POLL = { timeout: 25_000 }

async function headerCount(page: Page, name: 'Inbox' | 'Decisions'): Promise<number> {
  const badge = headerLink(page, name).locator('.ao-badge')
  return (await badge.count()) === 0 ? 0 : Number(await badge.textContent())
}

const stampRequests = (page: Page, pattern: RegExp) => {
  const seen: string[] = []
  page.on('request', (request) => {
    if (pattern.test(new URL(request.url()).pathname)) seen.push(request.url())
  })
  return seen
}
const BOARD_STAMP = /\/api\/web\/projects\/.+\/stamp$/
const INBOX_STAMP = /\/api\/web\/inbox\/stamp$/

/** Lets what a response set going finish without moving the page's clock. */
const settle = (page: Page) => page.waitForTimeout(250)

/** Stops the page's clock where it is, so only `runFor` moves it. */
async function freeze(page: Page) {
  await page.clock.pauseAt(new Date(Date.now() + 1000))
  await settle(page)
}

const DECISION = { context: 'Which way do we go?', options: [['Queue it', 'Slower, but safe'], ['Call it', 'Fast, but coupled']] as [string, string][], recommended: 1 }

// ---------------------------------------------------------------- 1

test('the board redraws when a card is made behind its back, and says "This page was updated."', async ({ page }) => {
  const { slug, id } = await projectWithCards(page, 'Board', 1)
  await page.goto(`/projects/${slug}/board`)
  await expect(boardCards(page)).toHaveCount(1)
  await seedCards(slug, [{ title: `Arrived ${id}`, stage: 'backlog' }])
  await expect(boardCards(page)).toHaveCount(2, POLL)
  await expect(page.getByText(`Arrived ${id}`)).toBeVisible()
  await expect(region(page)).toHaveText('This page was updated.')
  await expect(showNew(page)).toHaveCount(0)
})

// ---------------------------------------------------------------- 2

test('a Move form being used (focus in its select) holds the redraw behind "Show new activity"; pressing it redraws and focus goes to the board heading', async ({ page }) => {
  const { slug, id } = await projectWithCards(page, 'Busy', 2)
  await page.goto(`/projects/${slug}/board`)
  const first = page.locator('[data-card="1"]')
  await first.locator('summary').click()
  // A Backlog card's Move form offers one stage and already has it chosen (the server's own choice), so nothing is dirty; the person is
  // using the control, though: focus is in the select, which is what makes the page busy.
  await first.getByLabel(/^Move to/).focus()
  await seedCards(slug, [{ title: `Waiting ${id}`, stage: 'backlog' }])
  await expect(showNew(page)).toBeVisible(POLL)
  await expect(boardCards(page)).toHaveCount(2)
  await expect(region(page)).toContainText('New activity on this page')
  await showNew(page).click()
  await expect(boardCards(page)).toHaveCount(3)
  await expect(page.locator('#board-heading')).toBeFocused()
  await expect(showNew(page)).toHaveCount(0)
})

// ---------------------------------------------------------------- 3

test('the Decisions page redraws when a Decision is picked in another tab; with an option chosen it waits behind the button; the "is decided" note survives a poll', async ({ page, browser }) => {
  const { slug } = await projectWithCards(page, 'Decide', 1)
  decisionProjects.push(slug)
  await seedDecision(slug, 1, DECISION)
  await seedDecision(slug, 1, { ...DECISION, context: 'And then?' })
  await page.goto('/decisions')
  const item = (n: number) => page.locator(`li[data-decision="${slug}/1/${n}"]`)
  await expect(item(1)).toBeVisible()
  await expect(item(2)).toBeVisible()

  // Another tab picks m1: this page drops it by itself.
  const second = await browser.newContext({ storageState: await page.context().storageState(), baseURL: E2E_ORIGIN })
  try {
    const other = await second.newPage()
    await other.goto('/decisions')
    await other.locator(`li[data-decision="${slug}/1/1"]`).getByLabel('Option 2', { exact: true }).check()
    await pressAndWait(other, other.locator(`li[data-decision="${slug}/1/1"]`).getByRole('button', { name: /^Pick option for m1/ }))
    await expect(item(1)).toHaveCount(0, POLL)
    await expect(region(page)).toHaveText('This page was updated.')
    expect((await decisionRows(slug, 1))[0]).toMatchObject({ closedHow: 'picked', pickedPosition: 2 })

    // An option chosen here holds the next redraw behind the button.
    await item(2).getByLabel('Option 1', { exact: true }).check()
    await other.reload()
    await other.locator(`li[data-decision="${slug}/1/2"]`).getByLabel('Option 2', { exact: true }).check()
    await pressAndWait(other, other.locator(`li[data-decision="${slug}/1/2"]`).getByRole('button', { name: /^Pick option for m2/ }))
    await expect(showNew(page)).toBeVisible(POLL)
    await expect(item(2)).toBeVisible()
    await showNew(page).click()
    await expect(item(2)).toHaveCount(0)
    await expect(page.getByRole('heading', { name: 'Decisions', level: 1 })).toBeFocused()
  } finally {
    await second.close()
  }

  // A pick from this page leaves a note on it; a poll's redraw keeps it.
  await seedDecision(slug, 1, { ...DECISION, context: 'One more?' })
  await page.goto('/decisions')
  await expect(item(3)).toBeVisible()
  await item(3).getByLabel('Option 1', { exact: true }).check()
  await pressAndWait(page, item(3).getByRole('button', { name: /^Pick option for m3/ }))
  await expect(page.locator('#decisions-status')).toContainText('is decided: option 1.')
  await seedDecision(slug, 1, { ...DECISION, context: 'Last one?' })
  await expect(item(4)).toBeVisible(POLL)
  await expect(page.locator('#decisions-status')).toContainText('is decided: option 1.')
})

// ---------------------------------------------------------------- 4

test('the newest inbox page redraws when an item is seeded, and a dismissed note survives; an older page asks nothing and says so', async ({ page }) => {
  const { slug } = await projectWithCards(page, 'Inbox', 2)
  const first = await seedItem(slug, 1, { cause: 'answer' })
  seededItems.push(first.id)
  await page.goto('/inbox')
  const item = (card: number, entry: number) => page.locator(`li[data-item="${slug}/${card}/${entry}"]`)
  await expect(item(1, first.entry)).toBeVisible()

  const second = await seedItem(slug, 2, { cause: 'answer' })
  seededItems.push(second.id)
  await expect(item(2, second.entry)).toBeVisible(POLL)
  await expect(region(page)).toHaveText('This page was updated.')

  // Dismiss one: the note stays through the next poll's redraw.
  await pressAndWait(page, item(1, first.entry).getByRole('button', { name: /^Dismiss/ }))
  await expect(page.locator('#inbox-status')).toContainText('Dismissed')
  const third = await seedItem(slug, 1, { cause: 'tag' })
  seededItems.push(third.id)
  await expect(item(1, third.entry)).toBeVisible(POLL)
  await expect(page.locator('#inbox-status')).toContainText('Dismissed')

  // An older page: no request to the stamp route for 12 seconds, and the quiet line.
  const seen = stampRequests(page, INBOX_STAMP)
  // More than a page of items makes the "Show older items" link; the older page is reached through it, as a person would.
  seededItems.push(...(await seedOwnerItems(slug, 2, 55)))
  await page.goto('/inbox')
  await page.getByRole('link', { name: 'Show older items' }).click()
  await expect(page).toHaveURL(/\/inbox\?before=/)
  await expect(page.getByText('This page does not update by itself. Show the newest items to see new ones.')).toBeVisible()
  await page.waitForTimeout(12_000)
  expect(seen, 'an older page makes no stamp request').toEqual([])
  await expect(page.locator('[data-live-region]')).toHaveCount(0)
})

// ---------------------------------------------------------------- 4b

test('an open Dismiss confirm with focus in it holds the inbox redraw behind "Show new activity"; closing it lets the redraw through', async ({ page }) => {
  const { slug } = await projectWithCards(page, 'Confirm', 2)
  // A question asks before it is dismissed: its Dismiss is a disclosure with a confirm button inside.
  const first = await seedItem(slug, 1, { cause: 'question', blocking: true })
  seededItems.push(first.id)
  await page.goto('/inbox')
  const item = (card: number, entry: number) => page.locator(`li[data-item="${slug}/${card}/${entry}"]`)
  await expect(item(1, first.entry)).toBeVisible()
  const summary = item(1, first.entry).locator('details > summary')
  const confirm = item(1, first.entry).locator('details form button[type="submit"]')
  await summary.click()
  await confirm.focus()
  await expect(confirm).toBeFocused()

  // Something changes elsewhere: a new item for another card.
  const second = await seedItem(slug, 2, { cause: 'answer' })
  seededItems.push(second.id)
  await expect(showNew(page)).toBeVisible(POLL)
  await expect(region(page)).toHaveText('New activity on this page. Use Show new activity at the top of the page to see it.')
  // Held: more than one more poll later the page is not redrawn, and the confirm is still open with focus in it.
  await page.waitForTimeout(6000)
  await expect(item(2, second.entry)).toHaveCount(0)
  await expect(confirm).toBeVisible()
  await expect(confirm).toBeFocused()
  // Closing the disclosure ends the wait: the page redraws by itself (checked once a second, no request) and the button goes.
  await summary.click()
  await expect(item(2, second.entry)).toBeVisible(POLL)
  await expect(showNew(page)).toHaveCount(0)
})

// ---------------------------------------------------------------- 5

test('the header Inbox count goes up on an open board and card page when an item is seeded in another project, and the card page says nothing about it', async ({ page }) => {
  const mine = await projectWithCards(page, 'Counts', 1)
  const elsewhere = await projectWithCards(page, 'Elsewhere', 1, false)
  for (const path of [`/projects/${mine.slug}/board`, `/projects/${mine.slug}/cards/1`]) {
    await page.goto(path)
    const before = await headerCount(page, 'Inbox')
    const made = await seedItem(elsewhere.slug, 1, { cause: 'answer' })
    seededItems.push(made.id)
    await expect.poll(() => headerCount(page, 'Inbox'), POLL).toBe(before + 1)
    if (path.includes('/cards/')) {
      await expect(region(page)).toHaveText('')
      await expect(showNew(page)).toHaveCount(0)
    }
    await closeItems([made.id])
    await expect.poll(() => headerCount(page, 'Inbox'), POLL).toBe(before)
  }
})

// ---------------------------------------------------------------- 6

test('the card page redraws by itself when the agent named in Waiting on is disabled on the Members tab of a second page', async ({ page, browser }) => {
  const { slug, id } = await projectWithCards(page, 'Disabled', 1)
  const handle = `lp${id}`
  await page.goto(`/projects/${slug}/members`)
  const form = page.getByRole('region', { name: 'Add an agent' })
  await form.getByLabel('Display name').fill(`Live Bot ${id}`)
  await form.getByLabel('Handle').fill(handle)
  await form.getByLabel('Agent kind').fill('grok')
  await form.getByLabel('Developer', { exact: true }).check()
  await form.getByRole('button', { name: 'Add agent' }).click()
  const row = (p: Page) => p.getByRole('listitem').filter({ hasText: `@${handle}` })
  await expect(row(page)).toBeVisible()

  const entry = await askAgentBlocking(slug, 1, handle)
  await page.goto(`/projects/${slug}/cards/1`)
  const waiting = page.getByRole('region', { name: 'Waiting on', exact: true })
  await expect(waiting).toContainText(`(@${handle}) to answer m${entry}`)
  await expect(waiting).not.toContainText('who is disabled')

  const second = await browser.newContext({ storageState: await page.context().storageState(), baseURL: E2E_ORIGIN })
  try {
    const other = await second.newPage()
    await other.goto(`/projects/${slug}/members`)
    await row(other).locator('summary').filter({ hasText: /^Disable/ }).click()
    await row(other).getByRole('button', { name: 'Confirm disable' }).click()
    await expect(row(other).getByText('Disabled', { exact: true })).toBeVisible()
    await expect(waiting).toContainText('who is disabled', POLL)
  } finally {
    await second.close()
  }
})

// ---------------------------------------------------------------- 7

test('a project archived behind the board\'s back makes the poller stop with "Live updates stopped."', async ({ page, noise }) => {
  noise.allow(/Failed to load resource.*404/)
  const { slug } = await projectWithCards(page, 'Archived', 1)
  await page.goto(`/projects/${slug}/board`)
  await expect(boardCards(page)).toHaveCount(1)
  await archiveProjectElsewhere(slug)
  await expect(page.getByText('Live updates stopped. Reload the page to see changes.')).toBeVisible(POLL)
})

// ---------------------------------------------------------------- 8

test('with JavaScript off the board, the Decisions page and the newest inbox page show the "does not update by itself" line', async ({ page, browser }) => {
  const { slug } = await projectWithCards(page, 'NoScript', 1)
  const plain = await browser.newContext({ javaScriptEnabled: false, storageState: await page.context().storageState(), baseURL: E2E_ORIGIN })
  try {
    const p = await plain.newPage()
    for (const path of [`/projects/${slug}/board`, '/decisions', '/inbox']) {
      await p.goto(path)
      await expect(p.locator('p.ao-live'), path).toContainText('This page does not update by itself without JavaScript. Reload to see changes.')
      await expect(p.locator('p.ao-live a'), path).toHaveAttribute('href', path)
    }
  } finally {
    await plain.close()
  }
})

// ---------------------------------------------------------------- 9

test('a hidden tab makes no stamp request, and becoming visible twice within five seconds makes one', async ({ page }) => {
  await page.clock.install()
  const { slug } = await projectWithCards(page, 'Hidden', 1)
  await page.goto(`/projects/${slug}/board`)
  await expect(boardCards(page)).toHaveCount(1)
  await freeze(page)
  const seen = stampRequests(page, BOARD_STAMP)
  const setHidden = (hidden: boolean) =>
    page.evaluate((value) => {
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => value })
      document.dispatchEvent(new Event('visibilitychange'))
    }, hidden)
  await page.clock.runFor(5000)
  await expect.poll(() => seen.length).toBeGreaterThan(0)
  await settle(page)
  await setHidden(true)
  await settle(page)
  const count = seen.length
  for (let i = 0; i < 6; i++) await page.clock.runFor(30_000)
  await settle(page)
  expect(seen.length, 'no request while hidden').toBe(count)

  // Long since the last one: showing the tab asks at once; hiding and showing it again within five seconds asks nothing more.
  await setHidden(false)
  await expect.poll(() => seen.length).toBe(count + 1)
  await settle(page) // that request has been answered: a second "visible" now is judged by the gap alone, not by a request still in flight
  await setHidden(true)
  await setHidden(false)
  await settle(page)
  expect(seen.length, 'a second "visible" within five seconds of the last request').toBe(count + 1)
  await page.clock.runFor(5000)
  await expect.poll(() => seen.length).toBe(count + 2)
})

// ---------------------------------------------------------------- 10

test('a failing stamp route (503) makes no redraw, and the next requests come at growing intervals', async ({ page, noise }) => {
  noise.allow(/Failed to load resource.*503/)
  await page.clock.install()
  const { slug } = await projectWithCards(page, 'Failing', 1)
  await page.goto(`/projects/${slug}/board`)
  await expect(boardCards(page)).toHaveCount(1)
  await freeze(page)
  const seen = stampRequests(page, BOARD_STAMP)
  await page.route('**/api/web/projects/*/stamp', (route) => route.fulfill({ status: 503, contentType: 'application/json', body: '{}' }))
  await seedCards(slug, [{ title: 'Never shown', stage: 'backlog' }])
  const advanceTo = async (expected: number, wait: number) => {
    if (expected === 1) {
      await page.clock.runFor(wait)
      await expect.poll(() => seen.length).toBe(1)
      await settle(page)
      return
    }
    await page.clock.runFor(wait - 1)
    await settle(page)
    expect(seen.length, `no request ${wait - 1} ms after the last answer`).toBe(expected - 1)
    await page.clock.runFor(1)
    await expect.poll(() => seen.length).toBe(expected)
    await settle(page)
  }
  const paused = page.locator('p.ao-live', { hasText: 'Live updates are paused. This page will try again.' })
  await advanceTo(1, 5000)
  await advanceTo(2, 10_000)
  await expect(paused, 'two failures in a row say nothing').toHaveCount(0)
  await advanceTo(3, 20_000)
  // The third failed poll in a row: the quiet line, in the poller's place, and no announcement.
  await expect(paused).toBeVisible()
  await advanceTo(4, 40_000)
  await advanceTo(5, 60_000)
  await expect(boardCards(page)).toHaveCount(1)
  await expect(region(page)).toHaveText('')
  await expect(showNew(page)).toHaveCount(0)
  await expect(paused).toBeVisible()
  // The route answers again: the next poll succeeds, the line goes, and the card made behind the page's back shows.
  await page.unroute('**/api/web/projects/*/stamp')
  await page.clock.runFor(60_000)
  await expect(boardCards(page)).toHaveCount(2, POLL)
  await expect(paused).toHaveCount(0)
})
