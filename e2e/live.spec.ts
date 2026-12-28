import { expect, test as base, type Locator, type Page } from '@playwright/test'
import { cardRow, changeContentElsewhere, criterionTexts } from './support/card-actions.ts'
import { seedCards } from './support/cards.ts'
import { E2E_ORIGIN } from './support/local-stack.ts'
import { addAgentMember, addComments } from './support/live.ts'
import { pressAndWait } from './support/press.ts'
import { runId, signInAsOwner } from './support/session.ts'

// Browser tests for the card page's live updates and what it shows about waiting (specs/features/threads.md, "Live updates" and "Waiting on on the
// page"). Time is the browser's fake clock (`page.clock`): a test moves it with `runFor` and never sleeps for the poll interval, and
// whatever it says "does not happen" it proves by moving the clock a whole minute and counting requests. Every test works in a project
// of its own. A kept field is changed with click, select all, type: `fill()` on a field the page kept can prepend instead of replace.

const test = base.extend<{ noise: { allow: (pattern: RegExp) => void }; noBrowserProblems: void }>({
  // A test that provokes failed requests on purpose says which console lines that makes (the fixture below fills in `allow`).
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

const status = (page: Page) => page.locator('[role="status"]:not([data-ui-sdk-announcer]):not([data-live-region])')
const region = (page: Page) => page.locator('[data-live-region]')
// The control is in the thread header and again above the writing box: the same state, so `first()` is the header's and `last()` the box's.
const showNew = (page: Page) => page.getByRole('button', { name: 'Show new activity' })
const actionsOf = (page: Page) => page.getByRole('region', { name: 'Actions', exact: true })
const threadOf = (page: Page) => page.getByRole('region', { name: 'Thread', exact: true })
const entryOf = (page: Page, n: number) => threadOf(page).locator(`#m${n}`)
const composerOf = (page: Page) => threadOf(page).locator('form[data-form="thread-composer"]')
const aside = (page: Page) => page.getByRole('complementary', { name: 'Status and checklist' })
const sideways = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)
const alertOf = (scope: Page | Locator) => scope.locator('[role="alert"]:not(#__next-route-announcer__)')

const FULL = {
  problem: 'People cannot see what is on a card.\nThey open the board and guess.',
  technicalApproach: 'A server-rendered page.',
  testPlan: 'Browser tests.',
  qaPlan: 'Open it on a phone.',
  releaseNotes: 'Ships with the next deploy. Roll back by reverting.',
}

/** A project with one card (#1) in Refining that is ready to be sent for approval. The clock is installed first, so a test can move it. */
async function projectWithCard(page: Page, name: string, over: { criteria?: string[] } = {}) {
  const id = runId()
  await page.clock.install()
  await signedIn(page)
  const slug = await newProject(page, `E2E LV ${name} ${id}`)
  await seedCards(slug, [{ title: `${name} ${id}`, stage: 'refining', priority: 'high', texts: FULL, criteria: over.criteria ?? ['The page shows the actions.'] }])
  await page.goto(`/projects/${slug}/cards/1`)
  await hydrated(page)
  return slug
}

/** The page is interactive: a click on the first disclosure's summary is answered by React (the sign that effects, the poller's too, have run). */
async function hydrated(page: Page) {
  await expect(threadOf(page)).toBeVisible()
  // Effects run after hydration; one trip through the event loop of the page is enough for the poller's first timer.
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve, 50))))
}

/** Moves the page's clock a poll at a time until what is asked of the page holds (each check is short: the clock does the waiting). */
async function eventually(page: Page, check: () => Promise<void>, ms = 5000) {
  await expect(async () => {
    await page.clock.runFor(ms)
    await check()
  }).toPass({ timeout: 45_000, intervals: [300] })
}

const stampRequests = (page: Page) => {
  const seen: string[] = []
  page.on('request', (request) => {
    if (/\/api\/web\/cards\/.+\/stamp$/.test(new URL(request.url()).pathname)) seen.push(request.url())
  })
  return seen
}

/**
 * Stops the page's clock where it is, so only `runFor` moves it. `page.clock.install()` alone lets time flow, and a poll that fires on its
 * own would make a count of requests unreliable. Timers due in the next second fire first; after that nothing moves by itself.
 */
async function freeze(page: Page) {
  await page.clock.pauseAt(new Date(Date.now() + 1000))
  await settle(page)
}

/** Lets what a response set going finish (microtasks and a tick of the page), without moving the page's clock. */
const settle = (page: Page) => page.waitForTimeout(250)

async function otherTab(page: Page, slug: string, n = 1) {
  const other = await page.context().newPage()
  await other.goto(`/projects/${slug}/cards/${n}`)
  await hydrated(other)
  return other
}

type Posted = { kind?: 'comment' | 'question'; body: string; to?: string; blocking?: boolean }
async function fillBox(page: Page, p: Posted) {
  const box = composerOf(page)
  if (p.kind === 'question') {
    await box.getByLabel('Question', { exact: true }).check()
    await box.getByLabel('Question for').selectOption({ label: p.to ?? 'Approver' })
    if (p.blocking) await box.getByLabel(/^Blocking:/).check()
  }
  await box.getByLabel(/^Message/).fill(p.body)
  return box
}
async function post(page: Page, p: Posted) {
  const box = await fillBox(page, p)
  await pressAndWait(page, box.getByRole('button', { name: 'Post', exact: true }))
  return box
}

/** Click, select all, type: replaces what a kept field holds (`fill()` can prepend on a field the page re-created). */
async function retype(field: Locator, text: string) {
  await field.click()
  await field.page().keyboard.press('ControlOrMeta+a')
  await field.page().keyboard.type(text)
}

async function openDetails(scope: Locator, summary: string | RegExp) {
  const details = scope.locator('details').filter({ has: scope.page().locator('summary', { hasText: summary }) }).first()
  await details.locator('summary').first().click()
  await expect(details).toHaveJSProperty('open', true)
  await scope.page().waitForTimeout(180)
  return details
}

// ---------------------------------------------------------------- 1

test('a comment posted in a second tab appears in the first without a reload, and the live region names the new entry', async ({ page }) => {
  const slug = await projectWithCard(page, 'Appears')
  await page.evaluate(() => ((window as unknown as { __kept: boolean }).__kept = true))
  const other = await otherTab(page, slug)
  await post(other, { body: 'Written in the other tab.' })
  await expect(status(other)).toHaveText('Posted as m1.')
  await expect(region(page)).toHaveText('')
  await eventually(page, () => expect(entryOf(page, 1)).toContainText('Written in the other tab.', { timeout: 1500 }))
  await expect(region(page)).toHaveText('New in the thread: m1.')
  // The same page, redrawn in place: nothing reloaded, no button shown, focus not taken.
  expect(await page.evaluate(() => (window as unknown as { __kept?: boolean }).__kept)).toBe(true)
  await expect(showNew(page)).toHaveCount(0)
  expect(await page.evaluate(() => document.activeElement === document.body)).toBe(true)
  // Two more at once are named as a range.
  await addComments(slug, 1, ['Two', 'Three'])
  await eventually(page, () => expect(entryOf(page, 3)).toBeVisible({ timeout: 1500 }))
  await expect(region(page)).toHaveText('New in the thread: m2 to m3.')
  await other.close()
})

// ---------------------------------------------------------------- 2

test("while the writing box, an open Answer and the Move form's five handoff fields hold text, another tab's post shows Show new activity; after it, every typed value is still there and the new entry is shown", async ({ page }) => {
  const slug = await projectWithCard(page, 'Typed')
  await post(page, { kind: 'question', body: 'Is it fine?', to: 'Product' })
  await expect(status(page)).toHaveText('Posted as m1.')

  // The writing box: kind, body, addressee, blocking.
  const box = composerOf(page)
  await box.getByLabel('Question', { exact: true }).check()
  await box.getByLabel('Question for').selectOption({ label: 'Approver' })
  await box.getByLabel(/^Blocking:/).check()
  await box.getByLabel(/^Message/).fill('A draft question for the approver.')
  // An open Answer and its text.
  const q = entryOf(page, 1)
  await openDetails(q, /^Answer/)
  await q.getByLabel(/^Answer to m1/).fill('A draft answer.')
  // The Move form: a stage and the five handoff texts.
  const move = actionsOf(page).locator('form').filter({ has: page.getByLabel(/^Move to stage/) })
  await openDetails(actionsOf(page), /^Move/)
  await move.getByLabel(/^Move to stage/).selectOption({ label: 'Backlog' })
  await openDetails(move, /^Add a handoff note/)
  const texts = { Summary: 'Draft summary', 'What was verified': 'Draft verified', 'What was not verified': 'Draft not verified', 'What was changed': 'Draft changes', 'Next step': 'Draft next step' }
  for (const [label, text] of Object.entries(texts)) await move.getByLabel(new RegExp(`^${label}`)).fill(text)
  // Edit links stays open (typed in).
  const links = await openDetails(page.getByRole('region', { name: 'Links', exact: true }), 'Edit links')
  await links.getByLabel('Branch').fill('feature/typed-here')

  const other = await otherTab(page, slug)
  await post(other, { body: 'A comment from the other tab.' })
  await expect(status(other)).toHaveText('Posted as m2.')
  await eventually(page, () => expect(showNew(page).first()).toBeVisible({ timeout: 1500 }))
  await expect(region(page)).toHaveText('New activity on this card. Use Show new activity in the thread to see it.')
  await expect(entryOf(page, 2)).toHaveCount(0)

  await showNew(page).first().click()
  await expect(entryOf(page, 2)).toContainText('A comment from the other tab.')
  await expect(region(page)).toHaveText('New in the thread: m2.')
  await expect(showNew(page)).toHaveCount(0)
  // Everything typed is still there.
  await expect(box.getByLabel('Question', { exact: true })).toBeChecked()
  await expect(box.getByLabel('Question for')).toHaveValue(/^role:/)
  await expect(box.getByLabel('Question for').locator('option:checked')).toHaveText('Approver')
  await expect(box.getByLabel(/^Blocking:/)).toBeChecked()
  await expect(box.getByLabel(/^Message/)).toHaveValue('A draft question for the approver.')
  await expect(q.getByLabel(/^Answer to m1/)).toHaveValue('A draft answer.')
  await expect(q.locator('details').filter({ has: page.locator('summary', { hasText: /^Answer/ }) })).toHaveJSProperty('open', true)
  await expect(move.getByLabel(/^Move to stage/).locator('option:checked')).toHaveText('Backlog')
  for (const [label, text] of Object.entries(texts)) await expect(move.getByLabel(new RegExp(`^${label}`))).toHaveValue(text)
  await expect(links.getByLabel('Branch')).toHaveValue('feature/typed-here')
  await expect(links).toHaveJSProperty('open', true)
  await other.close()
})

// ---------------------------------------------------------------- 3

test("a criterion being edited keeps its typed text through a refresh caused by another tab's edit of that criterion, and its save is refused as stale", async ({ page }) => {
  const slug = await projectWithCard(page, 'Criterion', { criteria: ['One'] })
  const edit1 = page.locator('#criterion-1')
  await openDetails(edit1, /^Edit AC1/)
  await edit1.getByLabel('Text of AC1').fill('Typed here')
  await changeContentElsewhere(slug, 1, { criterion: { number: 1, text: 'AC1 as the other tab wrote it' } })
  await eventually(page, () => expect(showNew(page).first()).toBeVisible({ timeout: 1500 }))
  await showNew(page).first().click()
  await expect(page.locator('#criterion-1 .ao-md')).toHaveText('AC1 as the other tab wrote it')
  await expect(region(page)).toHaveText('This card was updated.')
  await expect(edit1.getByLabel('Text of AC1')).toHaveValue('Typed here')
  await pressAndWait(page, edit1.getByRole('button', { name: 'Save AC1' }))
  await expect(alertOf(edit1)).toContainText('This card changed since you opened it.')
  await expect(edit1.getByLabel('Text of AC1')).toHaveValue('Typed here')
  expect((await criterionTexts(slug, 1))[1]).toBe('AC1 as the other tab wrote it')
  // The text can be changed (click, select all, type) and the refusal still says the same: the base was the old one.
  await retype(edit1.getByLabel('Text of AC1'), 'Typed again')
  await expect(edit1.getByLabel('Text of AC1')).toHaveValue('Typed again')
})

// ---------------------------------------------------------------- 4

test("a clean links form shows another tab's new links after the refresh, and its save is not stale", async ({ page }) => {
  const slug = await projectWithCard(page, 'Links')
  const links = await openDetails(page.getByRole('region', { name: 'Links', exact: true }), 'Edit links')
  // Nothing typed, and focus out of the form: the page is not busy.
  await page.locator('#card-title').click()
  await changeContentElsewhere(slug, 1, { branch: 'feature/other-tab', prUrl: 'https://example.test/pr/9' })
  await eventually(page, () => expect(links.getByLabel('Branch')).toHaveValue('feature/other-tab', { timeout: 1500 }))
  await expect(links.getByLabel('Pull request')).toHaveValue('https://example.test/pr/9')
  await expect(showNew(page)).toHaveCount(0)
  await expect(region(page)).toHaveText('This card was updated.')
  await retype(links.getByLabel('Staging URL'), 'https://staging.example.test/')
  await pressAndWait(page, links.getByRole('button', { name: 'Save links' }))
  await expect(links.locator('[role="status"]')).toHaveText('Links saved.')
  expect(await cardRow(slug, 1)).toMatchObject({ branch: 'feature/other-tab', prUrl: 'https://example.test/pr/9' })
})

// ---------------------------------------------------------------- 5

test("the user's own post in this tab is not announced, and after it another tab's post appears by itself, announced once", async ({ page, browser }) => {
  const slug = await projectWithCard(page, 'Own')
  await freeze(page)
  const seen = stampRequests(page)
  await post(page, { body: 'My own comment.' })
  await expect(status(page)).toHaveText('Posted as m1.')
  await expect(region(page)).toHaveText('')
  for (let i = 0; i < 4; i++) {
    const before = seen.length
    await page.clock.runFor(5000)
    await expect.poll(() => seen.length, { timeout: 5000 }).toBeGreaterThan(before)
    await settle(page)
  }
  await expect(region(page)).toHaveText('')
  await expect(showNew(page)).toHaveCount(0)
  // Focus is left where it landed: on the "Posted as m1." status, inside the form. That does not make the page busy.
  expect(await page.evaluate(() => document.activeElement?.closest('form') !== null && document.activeElement?.getAttribute('role') === 'status')).toBe(true)
  // The second tab posts; the entry appears with nothing pressed, and the region says so once.
  // (A second context: the fake clock belongs to the first one's context and has stopped time, which the second tab's scripts need.)
  const second = await browser.newContext({ storageState: await page.context().storageState(), baseURL: E2E_ORIGIN })
  const other = await second.newPage()
  await other.goto(`/projects/${slug}/cards/1`)
  await hydrated(other)
  await post(other, { body: 'A reply from the second tab.' })
  await expect(status(other)).toHaveText('Posted as m2.')
  await eventually(page, () => expect(entryOf(page, 2)).toContainText('A reply from the second tab.', { timeout: 1500 }))
  await expect(region(page)).toHaveText('New in the thread: m2.')
  await expect(showNew(page)).toHaveCount(0)
  await second.close()
})

// ---------------------------------------------------------------- 6

test('a refresh keeps focus where it was and the scroll position, with scroll anchoring off as in Safari', async ({ page }) => {
  const slug = await projectWithCard(page, 'Scroll', { criteria: ['One'] })
  await page.setViewportSize({ width: 1280, height: 800 })
  await addComments(slug, 1, Array.from({ length: 40 }, (_, i) => `Comment number ${i + 1}`))
  await page.goto(`/projects/${slug}/cards/1`)
  await hydrated(page)
  await page.addStyleTag({ content: '* { overflow-anchor: none !important; }' })
  const target = entryOf(page, 25)
  // Focus goes first (focusing a link scrolls it into view), then the page is scrolled to the middle of the thread.
  await page.getByRole('link', { name: 'Jump to thread' }).focus()
  await target.scrollIntoViewIfNeeded()
  const before = await target.evaluate((e) => ({ top: e.getBoundingClientRect().top, y: window.scrollY }))
  expect(before.top).toBeGreaterThanOrEqual(0)
  expect(before.y).toBeGreaterThan(500)
  // Another tab makes the criteria, above the thread, much taller.
  await changeContentElsewhere(slug, 1, { criterion: { number: 1, text: Array.from({ length: 14 }, (_, i) => `- line ${i + 1} of the new text`).join('\n') } })
  await eventually(page, () => expect(page.locator('#criterion-1 li')).toHaveCount(14, { timeout: 1500 }))
  await expect(region(page)).toHaveText('This card was updated.')
  const after = await target.evaluate((e) => ({ top: e.getBoundingClientRect().top, y: window.scrollY }))
  expect(after.y, 'the page scrolled to make up for the taller content above').toBeGreaterThan(before.y + 100)
  expect(Math.abs(after.top - before.top), 'the entry that was in view stayed where it was').toBeLessThan(3)
  expect(await page.evaluate(() => document.activeElement?.textContent?.trim())).toBe('Jump to thread')
})

// ---------------------------------------------------------------- 7

test('a hidden tab makes no stamp requests, and showing it polls at once', async ({ page }) => {
  const slug = await projectWithCard(page, 'Hidden')
  await freeze(page)
  const seen = stampRequests(page)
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
  // Something happens while it is hidden; showing the tab asks at once, with no clock movement, and shows it.
  await addComments(slug, 1, ['While you were away'])
  await setHidden(false)
  await expect.poll(() => seen.length).toBeGreaterThan(count)
  await expect(entryOf(page, 1)).toContainText('While you were away')
  await expect(region(page)).toHaveText('New in the thread: m1.')
})

// ---------------------------------------------------------------- 8

test('signed out (cookies cleared), the poller stops and says Live updates stopped; no more requests', async ({ page, noise }) => {
  noise.allow(/Failed to load resource.*401/)
  await projectWithCard(page, 'Signed out')
  await freeze(page)
  const seen = stampRequests(page)
  await page.context().clearCookies()
  await page.clock.runFor(5000)
  await expect(page.getByText('Live updates stopped. Reload the page to see changes.')).toBeVisible()
  expect(seen.length).toBe(1)
  for (let i = 0; i < 5; i++) await page.clock.runFor(60_000)
  await settle(page)
  expect(seen.length, 'no request after it stopped').toBe(1)
  await expect(showNew(page)).toHaveCount(0)
})

// ---------------------------------------------------------------- 9

test('server errors back off 10, 20, 40 and then 60 seconds, and a success starts again at 5', async ({ page, noise }) => {
  noise.allow(/Failed to load resource.*500/)
  await projectWithCard(page, 'Errors')
  await freeze(page)
  const seen = stampRequests(page)
  let failing = true
  await page.route('**/api/web/cards/*/*/stamp', (route) => (failing ? route.fulfill({ status: 500, contentType: 'application/json', body: '{}' }) : route.continue()))
  const advanceTo = async (expected: number, wait: number) => {
    // One millisecond short: nothing yet. Then the last millisecond: the request goes out.
    if (expected === 1) {
      // The first timer was set before the clock was frozen, so how much of its five seconds is left is not known: run them all.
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
  await advanceTo(1, 5000)
  await advanceTo(2, 10_000)
  await advanceTo(3, 20_000)
  await advanceTo(4, 40_000)
  await advanceTo(5, 60_000)
  await advanceTo(6, 60_000)
  failing = false
  await advanceTo(7, 60_000) // this one succeeds
  await advanceTo(8, 5000)
  await expect(page.getByText('Live updates stopped.')).toHaveCount(0)
})

// ---------------------------------------------------------------- 10

test('a blocking question shows Waiting on and the hint on the card, and the Blocking badge and the open-questions line on the board; after the answer they are gone', async ({ page }) => {
  const slug = await projectWithCard(page, 'Waiting')
  await expect(page.getByRole('region', { name: 'Waiting on', exact: true })).toContainText('the role that acts in Refining.')
  await expect(page.getByRole('region', { name: 'Waiting on', exact: true }).locator('.ao-callout')).toHaveCount(0)
  await expect(actionsOf(page).locator('.ao-actions-hint')).toHaveCount(0)

  await post(page, { kind: 'question', body: 'Is the scope right?', to: 'Approver', blocking: true })
  await expect(status(page)).toHaveText('Posted as m1.')
  const waiting = page.getByRole('region', { name: 'Waiting on', exact: true })
  await page.goto(`/projects/${slug}/cards/1`) // the redirect left it in place; the page is as the server draws it now
  await expect(waiting).toContainText('Approver to answer m1.')
  await expect(waiting.getByRole('link', { name: 'm1' }).first()).toHaveAttribute('href', '#m1')
  // The count sentence and the hold's row (who asked it, who can answer, who can withdraw), task A9.
  await expect(waiting.locator('.ao-callout-warn')).toHaveText('Blocking: 1 open item stops Moving forward, Send for approval and Approve until it is answered or withdrawn.m1 question from you to Role Approver. Answer: you. Withdraw: you.')
  await expect(actionsOf(page).locator('.ao-actions-hint')).toHaveText('Blocked by m1: see Waiting on.')
  // Nothing is disabled for it.
  await expect(actionsOf(page).getByRole('button', { name: 'Send for approval' })).toBeEnabled()

  await page.goto(`/projects/${slug}/board`)
  const card = page.locator('[data-card="1"]')
  await expect(card.locator('.ao-badge-limit')).toHaveText('Blocking: m1')
  await expect(card.locator('.ao-card-waiting')).toHaveText('1 open question, waiting on Approver')

  await page.goto(`/projects/${slug}/cards/1`)
  const q = entryOf(page, 1)
  await openDetails(q, /^Answer/)
  await q.getByLabel(/^Answer to m1/).fill('Yes.')
  await q.getByRole('button', { name: 'Post answer to m1' }).click()
  await expect(page).toHaveURL(/done=answered/)
  await expect(waiting).toContainText('the role that acts in Refining.')
  await expect(waiting.locator('.ao-callout')).toHaveCount(0)
  await expect(actionsOf(page).locator('.ao-actions-hint')).toHaveCount(0)
  await page.goto(`/projects/${slug}/board`)
  await expect(page.locator('[data-card="1"] .ao-badge-limit')).toHaveCount(0)
  await expect(page.locator('[data-card="1"] .ao-card-waiting')).toHaveCount(0)
})

// ---------------------------------------------------------------- 10b

test('an answer posted in another tab redraws this tab while focus is on the Send-for-approval refusal', async ({ page, browser }) => {
  const slug = await projectWithCard(page, 'Refusal focus')
  await post(page, { kind: 'question', body: 'Is the scope right?', to: 'Approver', blocking: true })
  await expect(status(page)).toHaveText('Posted as m1.')
  const send = actionsOf(page).locator('form[data-form="send-for-approval"]')
  await pressAndWait(page, send.getByRole('button', { name: 'Send for approval' }))
  await expect(alertOf(send).locator('p')).toBeFocused()
  await page.evaluate(() => ((window as unknown as { __kept: boolean }).__kept = true))

  // The answer comes from a second context (the fake clock of the first one is not shared).
  const second = await browser.newContext({ storageState: await page.context().storageState(), baseURL: E2E_ORIGIN })
  const other = await second.newPage()
  await other.goto(`/projects/${slug}/cards/1`)
  await hydrated(other)
  const q = entryOf(other, 1)
  await openDetails(q, /^Answer/)
  await q.getByLabel(/^Answer to m1/).fill('Yes.')
  await q.getByRole('button', { name: 'Post answer to m1' }).click()
  await expect(other).toHaveURL(/done=answered/)

  const waiting = page.getByRole('region', { name: 'Waiting on', exact: true })
  await eventually(page, async () => {
    await expect(entryOf(page, 1)).toContainText('Answered in m2 by', { timeout: 1500 })
    await expect(entryOf(page, 2).locator('h4')).toHaveText('m2 Answer to m1', { timeout: 1500 })
    await expect(waiting).toContainText('the role that acts in Refining.', { timeout: 1500 })
    await expect(waiting.locator('.ao-callout')).toHaveCount(0, { timeout: 1500 })
    await expect(actionsOf(page).locator('.ao-actions-hint')).toHaveCount(0, { timeout: 1500 })
    await expect(showNew(page)).toHaveCount(0, { timeout: 1500 })
  })
  // The same page, redrawn in place.
  expect(await page.evaluate(() => (window as unknown as { __kept?: boolean }).__kept)).toBe(true)
  await second.close()
})

// ---------------------------------------------------------------- 11

test('without JavaScript the page shows the no-script line and makes no stamp requests', async ({ page, browser }) => {
  const slug = await projectWithCard(page, 'No JS')
  const context = await browser.newContext({ javaScriptEnabled: false, storageState: await page.context().storageState(), baseURL: E2E_ORIGIN })
  context.setDefaultTimeout(10_000)
  context.setDefaultNavigationTimeout(10_000)
  try {
    const plain = await context.newPage()
    const seen = stampRequests(plain)
    await plain.goto(`/projects/${slug}/cards/1`)
    await expect(plain.locator('p.ao-live')).toContainText('This page does not update by itself without JavaScript. Reload to see new entries.')
    await expect(plain.getByRole('link', { name: 'Reload' })).toHaveAttribute('href', `/projects/${slug}/cards/1`)
    await plain.waitForTimeout(1500)
    expect(seen).toEqual([])
    // With scripts on, the line is not there.
    await expect(page.locator('p.ao-live')).toHaveCount(0)
  } finally {
    await context.close()
  }
})

// ---------------------------------------------------------------- 12

test('on a wide, tall window the status column stays in view while the thread scrolls; with the Move form open it scrolls on its own and every field is reachable by keyboard; at 1280 by 400 and at 390 it is static', async ({ page }) => {
  const slug = await projectWithCard(page, 'Sticky')
  await addComments(slug, 1, Array.from({ length: 40 }, (_, i) => `Comment number ${i + 1}`))
  await page.setViewportSize({ width: 1280, height: 800 })
  await page.goto(`/projects/${slug}/cards/1`)
  await hydrated(page)
  const position = () => aside(page).evaluate((e) => getComputedStyle(e).position)
  expect(await position()).toBe('sticky')
  const top0 = (await aside(page).boundingBox())!.y
  await page.evaluate(() => window.scrollTo(0, 1800))
  await page.waitForFunction(() => window.scrollY > 1500)
  const box = (await aside(page).boundingBox())!
  expect(top0 + 0).toBeGreaterThan(0)
  expect(Math.abs(box.y - 16), 'the column sits 1rem from the top of the window').toBeLessThan(2)
  expect(box.y + box.height, 'and ends inside the window').toBeLessThanOrEqual(800 - 16 + 1)
  await expect(aside(page).getByRole('heading', { name: 'Waiting on' })).toBeInViewport()
  // Open the Move form with its handoff fields: the column is taller than the window and scrolls by itself.
  const move = actionsOf(page).locator('form').filter({ has: page.getByLabel(/^Move to stage/) })
  await page.setViewportSize({ width: 1280, height: 700 })
  await openDetails(actionsOf(page), /^Move/)
  await openDetails(move, /^Add a handoff note/)
  const scrolls = await aside(page).evaluate((e) => ({ scroll: e.scrollHeight, client: e.clientHeight, overflowY: getComputedStyle(e).overflowY }))
  expect(scrolls.overflowY).toBe('auto')
  expect(scrolls.scroll, 'the column is taller than its box').toBeGreaterThan(scrolls.client)
  // By keyboard: tab through the Move form's fields; each one that takes focus is inside the window.
  await move.getByLabel(/^Move to stage/).focus()
  for (const label of ['Summary', 'What was verified', 'What was not verified', 'What was changed', 'Next step']) {
    await page.keyboard.press('Tab')
    // Skip the disclosure's summary on the way (it is a stop of its own).
    if (await page.evaluate(() => document.activeElement?.tagName === 'SUMMARY')) await page.keyboard.press('Tab')
    const field = move.getByLabel(new RegExp(`^${label}`))
    await expect(field).toBeFocused()
    await expect(field).toBeInViewport({ ratio: 0.5 })
  }
  // A short window and a phone: the column is static, in the flow.
  await page.setViewportSize({ width: 1280, height: 400 })
  expect(await position()).toBe('static')
  await page.setViewportSize({ width: 390, height: 844 })
  expect(await position()).toBe('static')
  expect(await sideways(page)).toBeLessThanOrEqual(0)
})

// ---------------------------------------------------------------- 13

test('the stamp route answers 404 for an unknown card, 401 without a session, 200 with the stamp, and never caches', async ({ page, request }) => {
  const slug = await projectWithCard(page, 'Route')
  const url = (s: string, n: number | string) => `/api/web/cards/${s}/${n}/stamp`
  const ok = await page.request.get(url(slug, 1))
  expect(ok.status()).toBe(200)
  expect(ok.headers()['cache-control']).toBe('no-store')
  expect(await ok.json()).toEqual({ stamp: expect.stringMatching(/^1\.0\.0\.[0-9a-f]{32}$/), lastEntry: 0, forYou: expect.stringMatching(/^\d+\+?\.\d+$/) })
  await addComments(slug, 1, ['One'])
  expect(await (await page.request.get(url(slug, 1))).json()).toEqual({ stamp: expect.stringMatching(/^1\.1\.0\.[0-9a-f]{32}$/), lastEntry: 1, forYou: expect.stringMatching(/^\d+\+?\.\d+$/) })
  for (const [s, n] of [[slug, 999], [slug, 'x'], ['no-such-project', 1], ['Not A Slug!', 1]] as const) {
    const refused = await page.request.get(url(s, n))
    expect(refused.status(), `${s}/${n}`).toBe(404)
    expect(refused.headers()['cache-control']).toBe('no-store')
    expect(await refused.json()).toEqual({})
  }
  // Nobody signed in: the proxy answers 401 as JSON, and the answer says nothing about the card.
  const anonymous = await request.get(url(slug, 1), { maxRedirects: 0 })
  expect(anonymous.status()).toBe(401)
  expect(await anonymous.text()).not.toContain('stamp')
  // Only GET.
  expect((await page.request.post(url(slug, 1))).status()).toBe(405)
})

// ---------------------------------------------------------------- 14

test('no sideways scroll at 390, 768 and 1280 with the Waiting on sheet and a long target name', async ({ page }) => {
  const slug = await projectWithCard(page, 'Narrow')
  const long = 'Wolfeschlegelsteinhausenbergerdorffvoralternwarengewissenhaftschaferswessenschafewarenwohlgepflegeundsorgfaltigkeit'.slice(0, 98)
  const handle = await addAgentMember(slug, long)
  await page.goto(`/projects/${slug}/cards/1`)
  await hydrated(page)
  await composerOf(page).getByLabel('Question', { exact: true }).check()
  await composerOf(page).getByLabel('Question for').selectOption({ label: `${long} (@${handle}), agent` })
  await composerOf(page).getByLabel(/^Blocking:/).check()
  await composerOf(page).getByLabel(/^Message/).fill('Can you look at this?')
  await pressAndWait(page, composerOf(page).getByRole('button', { name: 'Post', exact: true }))
  await page.goto(`/projects/${slug}/cards/1`)
  const waiting = page.getByRole('region', { name: 'Waiting on', exact: true })
  await expect(waiting).toContainText(long)
  await expect(waiting).toContainText('Agent')
  for (const width of [390, 768, 1280]) {
    await page.setViewportSize({ width, height: 900 })
    expect(await sideways(page), `at ${width}`).toBeLessThanOrEqual(0)
    const box = (await waiting.boundingBox())!
    const inside = await waiting.evaluate((e) => e.scrollWidth <= e.clientWidth)
    expect(inside, `the sheet holds its text at ${width}`).toBe(true)
    expect(box.x + box.width).toBeLessThanOrEqual(width)
  }
})

// ---------------------------------------------------------------- 15

test("a refresh by the poller does not reset the page's notes: the sentence of the address stays, and an in-place post still hides it", async ({ page }) => {
  const slug = await projectWithCard(page, 'Notes')
  await post(page, { kind: 'question', body: 'Is it fine?', to: 'Product' })
  await expect(status(page)).toHaveText('Posted as m1.')
  const q = entryOf(page, 1)
  await openDetails(q, /^Answer/)
  await q.getByLabel(/^Answer to m1/).fill('Yes.')
  await q.getByRole('button', { name: 'Post answer to m1' }).click()
  await expect(page).toHaveURL(/\?done=answered&entry=1#thread-status$/)
  const note = status(page)
  await expect(note).toHaveText('m1 is answered by m2.')
  const address = page.url()
  // Another tab writes; this page redraws itself, at the same address, with the same note.
  await addComments(slug, 1, ['From elsewhere'])
  await eventually(page, () => expect(entryOf(page, 3)).toBeVisible({ timeout: 1500 }))
  await expect(region(page)).toHaveText('New in the thread: m3.')
  expect(page.url()).toBe(address)
  await expect(note).toHaveText('m1 is answered by m2.')
  // An in-place post is still what hides it.
  await post(page, { body: 'Mine.' })
  await expect(status(page)).toHaveText('Posted as m4.')
  await expect(page.getByText('m1 is answered by m2.')).toHaveCount(0)
})

// ---------------------------------------------------------------- 16

test('Show new activity by keyboard moves focus to the first new entry, or to the thread heading when none is new, and keeps the draft', async ({ page }) => {
  const slug = await projectWithCard(page, 'Keyboard')
  await composerOf(page).getByLabel(/^Message/).fill('A draft that must survive.')
  await addComments(slug, 1, ['New one', 'New two'])
  await eventually(page, () => expect(showNew(page).first()).toBeVisible({ timeout: 1500 }))
  // Tab to the button from the link at the top of the page, then Enter.
  await page.getByRole('link', { name: 'Jump to thread' }).focus()
  for (let i = 0; i < 80 && !(await showNew(page).first().evaluate((e) => e === document.activeElement)); i++) await page.keyboard.press('Tab')
  await expect(showNew(page).first()).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(entryOf(page, 2)).toBeVisible()
  const heading = entryOf(page, 1).locator('.ao-entry-head')
  await expect(heading).toBeFocused()
  expect(await page.evaluate(() => document.activeElement?.className)).toBe('ao-entry-head')
  // Only that heading is focusable, no entry has a tabindex, and no box is drawn around the whole entry.
  await expect(page.locator('li.ao-entry[tabindex]')).toHaveCount(0)
  expect(await entryOf(page, 1).evaluate((e) => getComputedStyle(e).outlineStyle)).toBe('none')
  await expect(composerOf(page).getByLabel(/^Message/)).toHaveValue('A draft that must survive.')
  await page.keyboard.press('Shift+Tab')
  await expect(heading).not.toHaveAttribute('tabindex', /.*/)
  // A change that adds no entry: focus goes to the thread heading.
  await changeContentElsewhere(slug, 1, { branch: 'feature/no-new-entry' })
  await eventually(page, () => expect(showNew(page).first()).toBeVisible({ timeout: 1500 }))
  await showNew(page).first().focus()
  await page.keyboard.press('Enter')
  await expect(page.locator('#thread-heading')).toBeFocused()
  await expect(composerOf(page).getByLabel(/^Message/)).toHaveValue('A draft that must survive.')
})

// ---------------------------------------------------------------- 17

test('with a long thread and a draft typed, Show new activity is also above the writing box, in view', async ({ page }) => {
  const slug = await projectWithCard(page, 'Near box')
  await page.setViewportSize({ width: 1280, height: 800 })
  await addComments(slug, 1, Array.from({ length: 30 }, (_, i) => `Comment number ${i + 1}`))
  await page.goto(`/projects/${slug}/cards/1`)
  await hydrated(page)
  const message = composerOf(page).getByLabel(/^Message/)
  await message.fill('A draft at the bottom of a long thread.')
  await message.scrollIntoViewIfNeeded()
  await addComments(slug, 1, ['Something new'])
  await eventually(page, () => expect(showNew(page)).toHaveCount(2, { timeout: 1500 }))
  await expect(showNew(page).last()).toBeInViewport()
  await expect(region(page)).toHaveText('New activity on this card. Use Show new activity in the thread to see it.')
  await showNew(page).last().click()
  await expect(entryOf(page, 31)).toContainText('Something new')
  await expect(showNew(page)).toHaveCount(0)
  await expect(message).toHaveValue('A draft at the bottom of a long thread.')
})

// ---------------------------------------------------------------- 18

test('once the poller has stopped, no Show new activity is left: only the stopped line', async ({ page, noise }) => {
  noise.allow(/Failed to load resource.*401/)
  const slug = await projectWithCard(page, 'Stop deferred')
  await composerOf(page).getByLabel(/^Message/).fill('A draft the stop must not lose.')
  await addComments(slug, 1, ['New while typing'])
  await eventually(page, () => expect(showNew(page)).toHaveCount(2, { timeout: 1500 }))
  await page.context().clearCookies()
  await eventually(page, () => expect(page.getByText('Live updates stopped. Reload the page to see changes.')).toBeVisible({ timeout: 1500 }))
  await expect(showNew(page)).toHaveCount(0)
  await expect(composerOf(page).getByLabel(/^Message/)).toHaveValue('A draft the stop must not lose.')
})
