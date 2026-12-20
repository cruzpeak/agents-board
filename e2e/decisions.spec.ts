import { expect, test as base, type Browser, type Locator, type Page } from '@playwright/test'
import { cardRow, setOwnerApprover } from './support/card-actions.ts'
import { seedCards } from './support/cards.ts'
import { addComments } from './support/live.ts'
import { decisionRows, setCardArchived, withdrawOpenDecisions } from './support/decisions.ts'
import { E2E_ORIGIN, TEST_OWNER } from './support/local-stack.ts'
import { createPerson } from './support/non-owner.ts'
import { pressAndWait, pressPlain } from './support/press.ts'
import { runId, signInAsOwner, signInWith } from './support/session.ts'

// Browser tests for Decisions (specs/features/threads.md, "Decisions"): asking one on a card, picking an option from the card and from the
// Decisions page, the header count, and what each page says about an address. What the database holds is checked after each step. Nothing
// resets the database between runs, so every project name carries an id made for this run and every test works in projects of its own;
// each test withdraws what it left open (afterEach), so the owner's inbox and count are not filled with the leftovers of earlier runs.
// A kept field is changed with click, select all, type: `fill()` on a field the page re-created after a refusal can prepend instead of replace.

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

const used: string[] = []

test.beforeEach(() => {
  test.slow()
})
test.afterEach(async () => {
  await withdrawOpenDecisions(used.splice(0))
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
  const slug = new URL(page.url()).pathname.split('/')[2] ?? ''
  used.push(slug)
  return slug
}

const alertOf = (scope: Page | Locator) => scope.locator('[role="alert"]:not(#__next-route-announcer__)')
const status = (page: Page) => page.locator('[role="status"]:not([data-ui-sdk-announcer]):not([data-live-region])')
const actionsOf = (page: Page) => page.getByRole('region', { name: 'Actions', exact: true })
const threadOf = (page: Page) => page.getByRole('region', { name: 'Thread', exact: true })
const entryOf = (page: Page, n: number) => threadOf(page).locator(`#m${n}`)
const askOf = (page: Page) => threadOf(page).locator('form[data-form="ask-decision"]')
const sideways = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)
const headerLink = (page: Page) => page.getByRole('banner').getByRole('link', { name: /^Decisions/ })
const itemOf = (page: Page, slug: string, card: number, entry: number) => page.locator(`li[data-decision="${slug}/${card}/${entry}"]`)

const FULL = {
  problem: 'People cannot see what is on a card.\nThey open the board and guess.',
  technicalApproach: 'A server-rendered page.',
  testPlan: 'Browser tests.',
  qaPlan: 'Open it on a phone.',
  releaseNotes: 'Ships with the next deploy. Roll back by reverting.',
}
const READY = { priority: 'high' as const, texts: FULL, criteria: ['The page shows the actions.'] }

/** A project with one card (#1) that is ready to be sent for approval, in Refining. */
async function projectWithCard(page: Page, name: string, over: { archived?: boolean; signedIn?: boolean } = {}) {
  const id = runId()
  if (over.signedIn !== false) await signedIn(page)
  const slug = await newProject(page, `E2E DC ${name} ${id}`)
  await seedCards(slug, [{ title: `${name} ${id}`, stage: 'refining', ...READY, archived: over.archived }])
  await page.goto(`/projects/${slug}/cards/1`)
  return slug
}

/** The number in the badge of the header's Decisions link; 0 when there is no badge. */
async function headerCount(page: Page): Promise<number> {
  const badge = headerLink(page).locator('.ao-badge')
  return (await badge.count()) === 0 ? 0 : Number(await badge.textContent())
}

type Asked = { context: string; options: [string, string][]; recommended?: number; blocking?: boolean }
const QUEUE: Asked = {
  context: 'How should the digest be sent?\n\n- **now**, or\n- later.',
  options: [
    ['Use a queue', 'Slower, but safe'],
    ['Call the mailer directly', 'Fast, but coupled'],
  ],
  recommended: 1,
  blocking: true,
}

async function openAsk(page: Page) {
  const details = threadOf(page).locator('.ao-decision-ask details')
  if (!(await details.evaluate((d) => (d as HTMLDetailsElement).open))) {
    await details.locator('summary').click()
    await expect(details).toHaveJSProperty('open', true)
    await page.waitForTimeout(180)
  }
  return askOf(page)
}

async function fillAsk(page: Page, d: Asked) {
  const form = await openAsk(page)
  await form.getByLabel(/^Context/).fill(d.context)
  for (const [i, [label, tradeOff]] of d.options.entries()) {
    await form.getByLabel(new RegExp(`^Option ${i + 1} `)).fill(label)
    await form.getByLabel(new RegExp(`^Trade-off of option ${i + 1}`)).fill(tradeOff)
  }
  if (d.recommended) await form.getByLabel(`Recommended option ${d.recommended}`).check()
  if (d.blocking) await form.getByLabel(/^Blocking:/).check()
  return form
}

/** Fills the form and asks (with scripts on: waits for the action's own answer). */
async function ask(page: Page, d: Asked = QUEUE) {
  const form = await fillAsk(page, d)
  await pressAndWait(page, form.getByRole('button', { name: 'Ask for a Decision', exact: true }))
  return form
}

/** Click, select all, type: replaces what a kept field holds. */
async function retype(field: Locator, text: string) {
  await field.click()
  await field.page().keyboard.press('ControlOrMeta+a')
  await field.page().keyboard.type(text)
}

const blockedSentence = (n: number, what: 'moving the card forward' | 'approving the card') => `This card has an open blocking Decision (m${n}). Resolve it before ${what}.`

// ---------------------------------------------------------------- 1

test('ask a blocking Decision on a card in Refining: Send for approval is refused naming it; pick the recommended option from the card; Send for approval succeeds; the thread shows Decided', async ({ page }) => {
  const slug = await projectWithCard(page, 'Blocking')
  await ask(page)
  await expect(status(page)).toHaveText('Asked as m1.')
  await expect(status(page)).toBeFocused()
  expect(await status(page).evaluate((e) => ({ children: e.children.length, text: e.textContent }))).toEqual({ children: 1, text: 'Asked as m1.' })
  await expect(status(page).getByRole('link', { name: 'm1' })).toHaveAttribute('href', '#m1')
  // The form is emptied.
  await expect(askOf(page).getByLabel(/^Context/)).toHaveValue('')
  await expect(askOf(page).getByLabel('Recommended option 1')).not.toBeChecked()

  const d = entryOf(page, 1)
  await expect(d.locator('h4')).toHaveText('m1 Decision for Approver')
  await expect(d.locator('.ao-entry-state .ao-badge')).toHaveText(['Open', 'Blocking'])
  await expect(d.locator('.ao-md')).toContainText('How should the digest be sent?')
  await expect(d.locator('.ao-md li')).toHaveText(['now, or', 'later.'])
  await expect(d.locator('.ao-decision-options > li')).toHaveCount(2)
  await expect(d.locator('.ao-decision-options > li').first()).toContainText('Use a queue')
  await expect(d.locator('.ao-decision-options > li').first()).toContainText('Slower, but safe')
  await expect(d.locator('.ao-decision-options > li').first().locator('.ao-badge')).toHaveText('Recommended')
  await expect(d.locator('.ao-decision-options > li').nth(1).locator('.ao-badge')).toHaveCount(0)
  const [row] = await decisionRows(slug, 1)
  expect(row).toMatchObject({ number: 1, blocking: true, role: 'approver', closedHow: null })
  expect(row?.options.map((o) => [o.position, o.label, o.tradeOff, o.recommended])).toEqual([
    [1, 'Use a queue', 'Slower, but safe', true],
    [2, 'Call the mailer directly', 'Fast, but coupled', false],
  ])

  // The waiting sheet words it, and the panel says what stops the card.
  await expect(page.getByRole('region', { name: 'Waiting on' })).toContainText('Approver to pick an option in m1.')
  await expect(actionsOf(page)).toContainText('Blocked by m1: see Waiting on.')

  // Send for approval is refused with the Decision named, in the browser.
  const send = actionsOf(page).locator('form[data-form="send-for-approval"]')
  await pressAndWait(page, send.getByRole('button', { name: 'Send for approval' }))
  await expect(alertOf(send)).toHaveText(blockedSentence(1, 'moving the card forward'))
  expect((await cardRow(slug, 1)).stage).toBe('refining')

  // The pick form: a group named for the Decision, no option chosen, and a button that names it.
  const pick = d.locator('fieldset', { has: page.locator('legend', { hasText: 'Pick an option for m1' }) })
  await expect(pick.getByRole('radio')).toHaveCount(2)
  await expect(pick.getByRole('radio', { checked: true })).toHaveCount(0)
  await pick.getByLabel('Option 1', { exact: true }).check()
  await d.getByRole('button', { name: 'Pick option for m1' }).click()
  await expect(page).toHaveURL(/\?done=picked&entry=1#thread-status$/)
  await expect(status(page)).toHaveText('m1 is decided: option 1, Use a queue.')
  await expect(status(page)).toBeFocused()
  await expect(d.locator('.ao-entry-state')).toHaveText(/^Decided by .+ on \d+ \w+ 2\d{3}, \d\d:\d\d UTC: option 1\.Was blocking\.$/)
  await expect(d.locator('.ao-decision-options > li[data-picked]')).toHaveCount(1)
  await expect(d.locator('.ao-decision-options > li[data-picked] .ao-badge')).toHaveText(['Recommended', 'Picked'])
  await expect(d.getByRole('button', { name: /^Pick option/ })).toHaveCount(0)
  expect((await decisionRows(slug, 1))[0]).toMatchObject({ closedHow: 'picked', pickedPosition: 1 })

  await actionsOf(page).getByRole('button', { name: 'Send for approval' }).click()
  await expect(status(page)).toHaveText('Card #1 moved from Refining to Awaiting approval.')
  expect((await cardRow(slug, 1)).stage).toBe('awaiting-approval')
})

// ---------------------------------------------------------------- 2

test('the header count goes up by one when a Decision is asked and back down after the pick, on the same page', async ({ page }) => {
  await projectWithCard(page, 'Count')
  const before = await headerCount(page)
  await ask(page, { ...QUEUE, blocking: false })
  await expect(status(page)).toHaveText('Asked as m1.')
  await expect.poll(() => headerCount(page)).toBe(before + 1)
  await expect(headerLink(page)).toHaveAccessibleName(`Decisions, ${before + 1} for you to pick`)
  // The badge is decoration for the eye: the number is read once, in the link's name.
  await expect(headerLink(page).locator('.ao-badge')).toHaveAttribute('aria-hidden', 'true')

  await entryOf(page, 1).getByLabel('Option 2', { exact: true }).check()
  await entryOf(page, 1).getByRole('button', { name: 'Pick option for m1' }).click()
  await expect(status(page)).toHaveText('m1 is decided: option 2, Call the mailer directly.')
  await expect.poll(() => headerCount(page)).toBe(before)
  if (before === 0) await expect(headerLink(page)).toHaveAccessibleName('Decisions')
})

// ---------------------------------------------------------------- 3

test('the Decisions page lists open Decisions oldest first across two projects, with context, options, trade-offs and Recommended; a pick there is stated on the page and found in the card\'s thread', async ({ page }) => {
  const a = await projectWithCard(page, 'Inbox A')
  await ask(page, { ...QUEUE, blocking: true })
  await expect(status(page)).toHaveText('Asked as m1.')
  const b = await projectWithCard(page, 'Inbox B', { signedIn: false })
  await ask(page, { context: 'Which store?', options: [['Postgres', 'Heavier'], ['A file', 'Simple'], ['Redis', 'Another service']], recommended: 3 })
  await expect(status(page)).toHaveText('Asked as m1.')

  await page.goto('/decisions')
  await expect(page.getByRole('heading', { name: 'Decisions', level: 1 })).toBeVisible()
  await expect(page.getByText('Open Decisions in every project you can see, oldest first.')).toBeVisible()
  await expect(headerLink(page)).toHaveAttribute('aria-current', 'page')
  const ids = await page.locator('li[data-decision]').evaluateAll((els) => els.map((e) => e.getAttribute('data-decision')))
  expect(ids.indexOf(`${a}/1/1`)).toBeGreaterThanOrEqual(0)
  expect(ids.indexOf(`${b}/1/1`)).toBeGreaterThan(ids.indexOf(`${a}/1/1`))

  const itemA = itemOf(page, a, 1, 1)
  await expect(itemA.getByRole('heading', { level: 2 })).toHaveText(/^m1 on #1 Inbox A \w+, E2E DC Inbox A \w+$/)
  await expect(itemOf(page, b, 1, 1).getByRole('heading', { level: 2 })).toHaveText(/^m1 on #1 Inbox B \w+, E2E DC Inbox B \w+$/)
  await expect(itemA.getByRole('heading', { level: 2 }).getByRole('link')).toHaveAttribute('href', new RegExp(`/projects/${a}/cards/1\\?before=2#m1$`))
  await expect(itemA).toContainText('Blocking')
  await expect(itemA.locator('.ao-entry-meta')).toContainText(TEST_OWNER.displayName)
  await expect(itemA.locator('.ao-entry-meta time')).toHaveAttribute('datetime', /Z$/)
  await expect(itemA).toContainText('How should the digest be sent?')
  await expect(itemA.locator('.ao-md li')).toHaveText(['now, or', 'later.'])
  await expect(itemA).toContainText('Slower, but safe')
  await expect(itemA).toContainText('Fast, but coupled')
  await expect(itemA.locator('.ao-decision-options .ao-badge')).toHaveText(['Recommended'])
  const itemB = itemOf(page, b, 1, 1)
  await expect(itemB.locator('.ao-decision-options > li')).toHaveCount(3)
  await expect(itemB.locator('.ao-decision-options > li').nth(2).locator('.ao-badge')).toHaveText('Recommended')
  await expect(itemB).not.toContainText('Blocking')

  // Pick from the page: the address names the project, the card and the Decision; the page states what the entry says.
  await itemA.getByLabel('Option 2', { exact: true }).check()
  await itemA.getByRole('button', { name: /^Pick option for m1 on #1 in E2E DC Inbox A/ }).click()
  await expect(page).toHaveURL(new RegExp(`/decisions\\?project=${a}&card=1&entry=1#decisions-status$`))
  await expect(status(page)).toHaveText(/^m1 on #1 in E2E DC (Inbox A|Keyboard) \w+ is decided: option 2\.$/)
  await expect(status(page)).toBeFocused()
  await expect(itemA).toHaveCount(0)
  await expect(itemB).toBeVisible()
  expect((await decisionRows(a, 1))[0]).toMatchObject({ closedHow: 'picked', pickedPosition: 2 })
  expect((await decisionRows(b, 1))[0]).toMatchObject({ closedHow: null })

  await page.goto(`/projects/${a}/cards/1`)
  await expect(entryOf(page, 1).locator('.ao-entry-state')).toContainText('option 2.')
  await expect(entryOf(page, 1).locator('.ao-decision-options > li[data-picked]')).toContainText('Call the mailer directly')
})

// ---------------------------------------------------------------- 4

test('an owner without the Approver role sees the Decision with no pick buttons and the sentence why, and it leaves the header count', async ({ page }) => {
  const slug = await projectWithCard(page, 'No approver')
  await ask(page)
  await expect(status(page)).toHaveText('Asked as m1.')
  await page.reload()
  const withRole = await headerCount(page)
  await expect(entryOf(page, 1).getByRole('button', { name: /^Pick option/ })).toHaveCount(1)

  await setOwnerApprover(slug, false)
  await page.reload()
  const d = entryOf(page, 1)
  await expect(d.getByRole('button', { name: /^Pick option/ })).toHaveCount(0)
  await expect(d.getByRole('radio')).toHaveCount(0)
  await expect(d).toContainText('Picking an option needs the Approver role in this project.')
  await expect(d.locator('.ao-decision-options > li')).toHaveCount(2)
  expect(await headerCount(page)).toBe(withRole - 1)

  await page.goto('/decisions')
  const item = itemOf(page, slug, 1, 1)
  await expect(item).toContainText('Use a queue')
  await expect(item.getByRole('button')).toHaveCount(0)
  await expect(item.getByRole('radio')).toHaveCount(0)
  await expect(item).toContainText(/Only a person with the Approver role in E2E DC No approver \w+ can pick an option\./)
  expect((await decisionRows(slug, 1))[0]).toMatchObject({ closedHow: null })
})

// ---------------------------------------------------------------- 5

test('a refused Decision keeps what was typed: no recommended option, a 201-character label, one option with no trade-off, a hidden direction character', async ({ page }) => {
  const slug = await projectWithCard(page, 'Refused')
  const form = await fillAsk(page, { context: 'Which?', options: [['First', 'one'], ['Second', 'two']], blocking: true })
  await form.getByLabel(/^Option 3 /).fill('Third, with no trade-off')
  await pressAndWait(page, form.getByRole('button', { name: 'Ask for a Decision', exact: true }))

  // Two things are wrong: no recommended option, and a label without its trade-off. Everything stays, the first invalid field has focus.
  await expect(askOf(page)).toContainText('Choose the recommended option')
  await expect(askOf(page)).toContainText('Write its trade-off')
  await expect(askOf(page).getByLabel('Recommended option 1')).toHaveAttribute('aria-invalid', 'true')
  await expect(askOf(page).getByLabel('Recommended option 1')).toBeFocused()
  await expect(askOf(page).getByLabel(/^Trade-off of option 3/)).toHaveAttribute('aria-invalid', 'true')
  await expect(askOf(page).getByLabel(/^Context/)).toHaveValue('Which?')
  await expect(askOf(page).getByLabel(/^Option 1 /)).toHaveValue('First')
  await expect(askOf(page).getByLabel(/^Trade-off of option 2/)).toHaveValue('two')
  await expect(askOf(page).getByLabel(/^Option 3 /)).toHaveValue('Third, with no trade-off')
  await expect(askOf(page).getByLabel(/^Blocking:/)).toBeChecked()
  expect(await decisionRows(slug, 1)).toHaveLength(0)

  // The recommended option is chosen, the trade-off written, but option 2's label is 201 characters.
  await askOf(page).getByLabel('Recommended option 2').check()
  await retype(askOf(page).getByLabel(/^Trade-off of option 3/), 'three')
  await retype(askOf(page).getByLabel(/^Option 2 /), 'x'.repeat(201))
  await pressAndWait(page, askOf(page).getByRole('button', { name: 'Ask for a Decision', exact: true }))
  await expect(askOf(page)).toContainText('Use 200 characters or fewer')
  await expect(askOf(page).getByLabel(/^Option 2 /)).toHaveAttribute('aria-invalid', 'true')
  await expect(askOf(page).getByLabel(/^Option 2 /)).toBeFocused()
  expect(await askOf(page).getByLabel(/^Option 2 /).inputValue()).toHaveLength(201)
  await expect(askOf(page).getByLabel(/^Trade-off of option 3/)).toHaveValue('three')
  await expect(askOf(page).getByLabel('Recommended option 2')).toBeChecked()
  expect(await decisionRows(slug, 1)).toHaveLength(0)

  // A label with a hidden direction-changing character (a browser input cannot hold a line break; the data layer's tests cover that one).
  await retype(askOf(page).getByLabel(/^Option 2 /), 'Second\u202E')
  await pressAndWait(page, askOf(page).getByRole('button', { name: 'Ask for a Decision', exact: true }))
  await expect(askOf(page).getByLabel(/^Option 2 /)).toHaveAttribute('aria-invalid', 'true')
  await expect(askOf(page).getByLabel(/^Option 2 /)).toBeFocused()
  await expect(askOf(page).getByLabel(/^Option 2 /)).toHaveValue('Second\u202E')
  expect(await decisionRows(slug, 1)).toHaveLength(0)

  // Corrected, the same form goes through, and the third option is kept as the third.
  await retype(askOf(page).getByLabel(/^Option 2 /), 'Second')
  await pressAndWait(page, askOf(page).getByRole('button', { name: 'Ask for a Decision', exact: true }))
  await expect(status(page)).toHaveText('Asked as m1.')
  const [row] = await decisionRows(slug, 1)
  expect(row?.options.map((o) => [o.position, o.label, o.tradeOff, o.recommended])).toEqual([
    [1, 'First', 'one', false],
    [2, 'Second', 'two', true],
    [3, 'Third, with no trade-off', 'three', false],
  ])
})

test('rows 3 and 4 left empty are dropped, and a radio on a dropped row is the recommended error', async ({ page }) => {
  const slug = await projectWithCard(page, 'Dropped rows')
  const form = await fillAsk(page, { context: 'Which?', options: [['First', 'one'], ['Second', 'two']] })
  await form.getByLabel('Recommended option 4').check()
  await pressAndWait(page, form.getByRole('button', { name: 'Ask for a Decision', exact: true }))
  await expect(askOf(page)).toContainText('Choose the recommended option')
  await expect(askOf(page).getByLabel('Recommended option 4')).toBeChecked()
  expect(await decisionRows(slug, 1)).toHaveLength(0)

  // Row 3 empty and row 4 filled: row 4 becomes option 3, and the radio on row 4 is the recommended one.
  await askOf(page).getByLabel(/^Option 4 /).fill('Fourth')
  await askOf(page).getByLabel(/^Trade-off of option 4/).fill('four')
  await pressAndWait(page, askOf(page).getByRole('button', { name: 'Ask for a Decision', exact: true }))
  await expect(status(page)).toHaveText('Asked as m1.')
  const [row] = await decisionRows(slug, 1)
  expect(row?.options.map((o) => [o.position, o.label, o.recommended])).toEqual([
    [1, 'First', false],
    [2, 'Second', false],
    [3, 'Fourth', true],
  ])
})

// ---------------------------------------------------------------- 6

test('withdraw a blocking Decision: moving forward works, and it leaves the Decisions page and the count', async ({ page }) => {
  const slug = await projectWithCard(page, 'Withdraw')
  const before = await headerCount(page)
  await ask(page)
  await expect(status(page)).toHaveText('Asked as m1.')
  await expect.poll(() => headerCount(page)).toBe(before + 1)
  const send = actionsOf(page).locator('form[data-form="send-for-approval"]')
  await pressAndWait(page, send.getByRole('button', { name: 'Send for approval' }))
  await expect(alertOf(send)).toHaveText(blockedSentence(1, 'moving the card forward'))

  const d = entryOf(page, 1)
  await d.locator('summary', { hasText: /^Withdraw/ }).click()
  await expect(d).toContainText('Withdraw m1? It stays in the thread, marked withdrawn. No option is picked. It no longer stops moves forward.')
  await d.getByRole('button', { name: 'Yes, withdraw m1' }).click()
  await expect(page).toHaveURL(/\?done=withdrawn&entry=1#thread-status$/)
  await expect(status(page)).toHaveText('m1 is withdrawn.')
  await expect(status(page)).toBeFocused()
  await expect(d.locator('.ao-entry-state')).toContainText('Withdrawn by')
  await expect(d.locator('.ao-entry-state')).toContainText('Was blocking.')
  await expect(d.getByRole('button', { name: /^Pick option/ })).toHaveCount(0)
  await expect(d.locator('.ao-decision-options > li[data-picked]')).toHaveCount(0)
  expect((await decisionRows(slug, 1))[0]).toMatchObject({ closedHow: 'withdrawn', pickedPosition: null })
  await expect.poll(() => headerCount(page)).toBe(before)

  await actionsOf(page).getByRole('button', { name: 'Send for approval' }).click()
  await expect(status(page)).toHaveText('Card #1 moved from Refining to Awaiting approval.')
  await page.goto('/decisions')
  await expect(itemOf(page, slug, 1, 1)).toHaveCount(0)
})

// ---------------------------------------------------------------- 7

test('removing the text of an open Decision clears its options, withdraws it and stops it blocking', async ({ page }) => {
  const slug = await projectWithCard(page, 'Remove')
  await ask(page)
  await expect(status(page)).toHaveText('Asked as m1.')
  const d = entryOf(page, 1)
  await d.locator('summary', { hasText: /^Remove text/ }).click()
  await expect(d).toContainText('Remove the text of m1? The entry stays and says who removed its text and when. This cannot be undone. It also withdraws the Decision.')
  await d.getByRole('button', { name: 'Yes, remove the text of m1' }).click()
  await expect(page).toHaveURL(/\?done=removed&entry=1#thread-status$/)
  await expect(status(page)).toHaveText('The text of m1 is removed.')
  await expect(d.locator('.ao-entry-state')).toContainText('Withdrawn by')
  await expect(d.locator('.ao-entry-removed')).toContainText('Text removed by')
  await expect(d.locator('.ao-decision-options')).toHaveCount(0)
  await expect(d).not.toContainText('Use a queue')
  await expect(d).not.toContainText('How should the digest')
  await expect(d.getByRole('button', { name: /^Pick option|remove the text/i })).toHaveCount(0)
  const [row] = await decisionRows(slug, 1)
  expect(row).toMatchObject({ closedHow: 'withdrawn', removed: true, context: null })
  expect(row?.options.map((o) => [o.label, o.tradeOff])).toEqual([[null, null], [null, null]])

  await actionsOf(page).getByRole('button', { name: 'Send for approval' }).click()
  await expect(status(page)).toHaveText('Card #1 moved from Refining to Awaiting approval.')
})

// ---------------------------------------------------------------- 8

test('an archived card\'s Decision is not on the page or in the count, and comes back after a restore', async ({ page }) => {
  const slug = await projectWithCard(page, 'Archive')
  const before = await headerCount(page)
  await ask(page)
  await expect(status(page)).toHaveText('Asked as m1.')
  await page.goto('/decisions')
  await expect(itemOf(page, slug, 1, 1)).toBeVisible()
  expect(await headerCount(page)).toBe(before + 1)

  await setCardArchived(slug, 1, true)
  await page.goto('/decisions')
  await expect(itemOf(page, slug, 1, 1)).toHaveCount(0)
  expect(await headerCount(page)).toBe(before)
  // On its own page the archived card offers no pick, no ask and no withdraw.
  await page.goto(`/projects/${slug}/cards/1`)
  await expect(entryOf(page, 1)).toContainText('Use a queue')
  await expect(entryOf(page, 1).getByRole('button', { name: /^Pick option/ })).toHaveCount(0)
  await expect(entryOf(page, 1).locator('summary', { hasText: /^Withdraw/ })).toHaveCount(0)
  await expect(threadOf(page).locator('.ao-decision-ask')).toHaveCount(0)

  await setCardArchived(slug, 1, false)
  await page.goto('/decisions')
  await expect(itemOf(page, slug, 1, 1)).toBeVisible()
  expect(await headerCount(page)).toBe(before + 1)
})

// ---------------------------------------------------------------- 9

test("a second tab's pick appears in the first card tab without a reload", async ({ page }) => {
  await page.clock.install()
  const slug = await projectWithCard(page, 'Live pick')
  await ask(page)
  await expect(status(page)).toHaveText('Asked as m1.')
  await page.reload()
  await expect(threadOf(page)).toBeVisible()
  await page.evaluate(() => ((window as unknown as { __kept: boolean }).__kept = true))
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve, 50))))

  const other = await page.context().newPage()
  await other.goto(`/projects/${slug}/cards/1`)
  await other.getByRole('region', { name: 'Thread', exact: true }).locator('#m1').getByLabel('Option 2', { exact: true }).check()
  await other.getByRole('button', { name: 'Pick option for m1' }).click()
  await expect(other.locator('[role="status"]:not([data-ui-sdk-announcer]):not([data-live-region])')).toHaveText('m1 is decided: option 2, Call the mailer directly.')

  await expect(async () => {
    await page.clock.runFor(5000)
    await expect(entryOf(page, 1).locator('.ao-entry-state')).toContainText('option 2.', { timeout: 1500 })
  }).toPass({ timeout: 45_000, intervals: [300] })
  await expect(entryOf(page, 1).getByRole('button', { name: /^Pick option/ })).toHaveCount(0)
  await expect(entryOf(page, 1).locator('.ao-decision-options > li[data-picked]')).toContainText('Call the mailer directly')
  expect(await page.evaluate(() => (window as unknown as { __kept?: boolean }).__kept)).toBe(true)
  await other.close()
})

test("a pick on the Decisions page appears in an open card tab without a reload, and writes no entry", async ({ page }) => {
  await page.clock.install()
  const slug = await projectWithCard(page, 'Inbox pick live')
  await ask(page)
  await expect(status(page)).toHaveText('Asked as m1.')
  await page.reload()
  await expect(threadOf(page)).toBeVisible()
  await page.evaluate(() => ((window as unknown as { __kept: boolean }).__kept = true))
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve, 50))))
  const entries = await threadOf(page).locator('li.ao-entry').count()

  const other = await page.context().newPage()
  await other.goto('/decisions')
  const countBefore = await headerCount(other)
  const item = itemOf(other, slug, 1, 1)
  await item.getByLabel('Option 2', { exact: true }).check()
  await item.getByRole('button', { name: /^Pick option for m1 on #1 in E2E DC Inbox pick live/ }).click()
  await expect(status(other)).toHaveText(/^m1 on #1 in E2E DC Inbox pick live \w+ is decided: option 2\.$/)
  await expect.poll(() => headerCount(other)).toBe(countBefore - 1)

  const d = entryOf(page, 1)
  await expect(async () => {
    await page.clock.runFor(5000)
    await expect(d.locator('.ao-entry-state')).toHaveText(/^Decided by .+: option 2\./, { timeout: 1500 })
  }).toPass({ timeout: 45_000, intervals: [300] })
  await expect(d.locator('.ao-decision-options > li[data-picked] .ao-badge')).toContainText('Picked')
  await expect(d.locator('.ao-decision-options > li[data-picked]')).toContainText('Call the mailer directly')
  await expect(threadOf(page).locator('li.ao-entry')).toHaveCount(entries)
  expect(await page.evaluate(() => (window as unknown as { __kept?: boolean }).__kept)).toBe(true)
  expect((await decisionRows(slug, 1))[0]).toMatchObject({ closedHow: 'picked', pickedPosition: 2 })
  await other.close()
})

test('a blocking Decision marks the board card; after the pick the marks are gone', async ({ page }) => {
  const slug = await projectWithCard(page, 'Board marks')
  await ask(page)
  await expect(status(page)).toHaveText('Asked as m1.')
  await page.goto(`/projects/${slug}/board`)
  const card = page.locator('[data-card="1"]')
  await expect(card.locator('.ao-badge-limit')).toContainText('Blocking')
  await expect(card.locator('.ao-card-waiting')).toHaveText('1 open Decision, waiting on Approver')

  await page.goto(`/projects/${slug}/cards/1`)
  await entryOf(page, 1).getByLabel('Option 1', { exact: true }).check()
  await entryOf(page, 1).getByRole('button', { name: 'Pick option for m1' }).click()
  await expect(status(page)).toHaveText('m1 is decided: option 1, Use a queue.')
  await page.goto(`/projects/${slug}/board`)
  await expect(page.locator('[data-card="1"]')).toBeVisible()
  await expect(page.locator('[data-card="1"] .ao-badge-limit')).toHaveCount(0)
  await expect(page.locator('[data-card="1"] .ao-card-waiting')).toHaveCount(0)
})

test('a person who is not the owner, in a project with no Decision, sees "No open Decisions." and no number on the header link', async ({ page, browser }) => {
  const slug = await projectWithCard(page, 'Empty inbox')
  const member = await createPerson(slug)
  const context = await browser.newContext({ baseURL: E2E_ORIGIN })
  try {
    const asMember = await context.newPage()
    await asMember.goto('/sign-in')
    await signInWith(asMember, member.email, member.password)
    await expect(asMember.getByRole('button', { name: 'Sign out' })).toBeVisible()
    await asMember.goto('/decisions')
    await expect(asMember.getByRole('heading', { name: 'Decisions', level: 1 })).toBeVisible()
    await expect(asMember.getByText('No open Decisions.', { exact: true })).toBeVisible()
    await expect(asMember.locator('li[data-decision]')).toHaveCount(0)
    await expect(headerLink(asMember)).toHaveAccessibleName('Decisions')
    await expect(headerLink(asMember).locator('.ao-badge')).toHaveCount(0)
  } finally {
    await context.close()
    await member.remove()
  }
})

// ---------------------------------------------------------------- 10

test('two tabs pick: one wins and the other is told it was already decided, with its choice kept and no second pick written', async ({ page }) => {
  const slug = await projectWithCard(page, 'Two tabs')
  await ask(page)
  await expect(status(page)).toHaveText('Asked as m1.')
  await page.reload()
  const other = await page.context().newPage()
  await other.goto(`/projects/${slug}/cards/1`)

  await entryOf(page, 1).getByLabel('Option 1', { exact: true }).check()
  await entryOf(page, 1).getByRole('button', { name: 'Pick option for m1' }).click()
  await expect(status(page)).toHaveText('m1 is decided: option 1, Use a queue.')

  const form = entryOf(other, 1).locator('form[data-form^="pick-"]')
  await form.getByLabel('Option 2', { exact: true }).check()
  await pressAndWait(other, form.getByRole('button', { name: 'Pick option for m1' }))
  await expect(alertOf(form)).toHaveText('This Decision was already decided. Reload the page to see the option picked.')
  await expect(alertOf(form).locator('p')).toBeFocused()
  await expect(form.getByLabel('Option 2', { exact: true })).toBeChecked()
  expect((await decisionRows(slug, 1))[0]).toMatchObject({ closedHow: 'picked', pickedPosition: 1 })
  await other.close()
})

// ---------------------------------------------------------------- 11

async function plainContext(browser: Browser, page: Page) {
  const context = await browser.newContext({ javaScriptEnabled: false, storageState: await page.context().storageState(), baseURL: E2E_ORIGIN })
  context.setDefaultTimeout(10_000)
  context.setDefaultNavigationTimeout(10_000)
  return context
}

/** Opens the "Ask for a Decision" disclosure of a page with scripts off, if the server did not draw it open. */
async function openPlain(plain: Page) {
  const details = plain.locator('.ao-decision-ask details')
  if ((await details.getAttribute('open')) === null) await details.locator('summary').click()
}

test('with JavaScript off: ask, see Send for approval refused, pick, send; and pick from the Decisions page', async ({ page, browser }) => {
  const slug = await projectWithCard(page, 'No JS')
  const context = await plainContext(browser, page)
  try {
    const plain = await context.newPage()
    await plain.goto(`/projects/${slug}/cards/1`)

    // The disclosure opens by itself, the post returns the page with the answer in it and the disclosure open.
    await openPlain(plain)
    let form = askOf(plain)
    await form.getByLabel(/^Context/).fill('Plain context')
    await form.getByLabel(/^Option 1 /).fill('Queue')
    await form.getByLabel(/^Trade-off of option 1/).fill('Slow')
    await form.getByLabel(/^Option 2 /).fill('Call')
    await form.getByLabel(/^Trade-off of option 2/).fill('Coupled')
    await form.getByLabel(/^Blocking:/).check()
    await pressPlain(plain, form.getByRole('button', { name: 'Ask for a Decision', exact: true }))
    // A refusal: no recommended option. Everything is kept and the disclosure is open.
    form = askOf(plain)
    await expect(form).toContainText('Choose the recommended option')
    await expect(form.getByLabel(/^Context/)).toHaveValue('Plain context')
    await expect(form.getByLabel(/^Option 2 /)).toHaveValue('Call')
    await expect(form.getByLabel(/^Blocking:/)).toBeChecked()
    await expect(plain.locator('.ao-decision-ask details')).toHaveJSProperty('open', true)
    await form.getByLabel('Recommended option 2').check()
    await pressPlain(plain, form.getByRole('button', { name: 'Ask for a Decision', exact: true }))
    await expect(status(plain)).toHaveText('Asked as m1.')
    await expect(entryOf(plain, 1).locator('h4')).toHaveText('m1 Decision for Approver')

    // Send for approval is refused with the Decision named.
    const send = actionsOf(plain).locator('form[data-form="send-for-approval"]')
    await pressPlain(plain, send.getByRole('button', { name: 'Send for approval' }))
    await expect(alertOf(actionsOf(plain))).toHaveText(blockedSentence(1, 'moving the card forward'))
    expect((await cardRow(slug, 1)).stage).toBe('refining')

    // Pick from the card, then send.
    const d = entryOf(plain, 1)
    await d.getByLabel('Option 2', { exact: true }).check()
    await pressPlain(plain, d.getByRole('button', { name: 'Pick option for m1' }))
    await expect(status(plain)).toHaveText('m1 is decided: option 2, Call.')
    await pressPlain(plain, actionsOf(plain).getByRole('button', { name: 'Send for approval' }))
    await expect(status(plain)).toHaveText('Card #1 moved from Refining to Awaiting approval.')
    expect((await cardRow(slug, 1)).stage).toBe('awaiting-approval')

    // A second Decision on the same card (it is in Awaiting approval, which still takes a thread entry), picked from the Decisions page.
    await openPlain(plain)
    form = askOf(plain)
    await form.getByLabel(/^Context/).fill('Second one')
    await form.getByLabel(/^Option 1 /).fill('Yes')
    await form.getByLabel(/^Trade-off of option 1/).fill('Fine')
    await form.getByLabel(/^Option 2 /).fill('No')
    await form.getByLabel(/^Trade-off of option 2/).fill('Also fine')
    await form.getByLabel('Recommended option 1').check()
    await pressPlain(plain, form.getByRole('button', { name: 'Ask for a Decision', exact: true }))
    const second = (await decisionRows(slug, 1)).at(-1)!.number
    // Without scripts the sentence about the last move stays on the page beside this one (specs/features/threads.md), so the status is looked for in the thread.
    await expect(threadOf(plain).locator('[role="status"]')).toHaveText(`Asked as m${second}.`)

    await plain.goto('/decisions')
    const item = itemOf(plain, slug, 1, second)
    await item.getByLabel('Option 1', { exact: true }).check()
    await pressPlain(plain, item.getByRole('button', { name: /^Pick option for/ }))
    await expect(plain).toHaveURL(new RegExp(`/decisions\\?project=${slug}&card=1&entry=${second}#decisions-status$`))
    await expect(status(plain)).toHaveText(new RegExp(`^m${second} on #1 in E2E DC No JS \\w+ is decided: option 1\\.$`))
    await expect(itemOf(plain, slug, 1, second)).toHaveCount(0)
    expect((await decisionRows(slug, 1)).at(-1)).toMatchObject({ closedHow: 'picked', pickedPosition: 1 })
  } finally {
    await context.close()
  }
})

// ---------------------------------------------------------------- 12

test('keyboard only: ask a Decision with Tab, Space and Enter, then pick from the Decisions page with the arrow keys', async ({ page }) => {
  const slug = await projectWithCard(page, 'Keyboard')
  const key = (k: string) => page.keyboard.press(k)
  const form = askOf(page)
  await threadOf(page).locator('.ao-decision-ask summary').focus()
  await key('Enter')
  await expect(threadOf(page).locator('.ao-decision-ask details')).toHaveJSProperty('open', true)
  await page.waitForTimeout(180)
  const type = (text: string) => page.keyboard.type(text)
  const next = async (target: Locator) => {
    await key('Tab')
    await expect(target).toBeFocused()
  }
  await next(form.getByLabel(/^Context/))
  await type('Keyboard context')
  await next(form.getByLabel(/^Option 1 /))
  await type('Left')
  await next(form.getByLabel(/^Trade-off of option 1/))
  await type('Late')
  // The radios are one stop: the first one, then the keys choose.
  await next(form.getByLabel('Recommended option 1'))
  await next(form.getByLabel(/^Option 2 /))
  await type('Right')
  await next(form.getByLabel(/^Trade-off of option 2/))
  await type('Early')
  await form.getByLabel('Recommended option 2').focus()
  await key('Space')
  await expect(form.getByLabel('Recommended option 2')).toBeChecked()
  await form.getByRole('button', { name: 'Ask for a Decision', exact: true }).focus()
  await pressAndWait(page, form.getByRole('button', { name: 'Ask for a Decision', exact: true }))
  await expect(status(page)).toHaveText('Asked as m1.')
  const [row] = await decisionRows(slug, 1)
  expect(row?.options.map((o) => [o.label, o.recommended])).toEqual([['Left', false], ['Right', true]])

  await page.goto('/decisions')
  const item = itemOf(page, slug, 1, 1)
  const pick = item.locator('fieldset')
  await pick.getByRole('radio').first().focus()
  await key('ArrowDown')
  await expect(item.getByLabel('Option 2', { exact: true })).toBeChecked()
  await key('Tab')
  await expect(item.getByRole('button', { name: /^Pick option for/ })).toBeFocused()
  await pressAndWait(page, item.getByRole('button', { name: /^Pick option for/ }))
  await expect(status(page)).toHaveText(/^m1 on #1 in E2E DC (Inbox A|Keyboard) \w+ is decided: option 2\.$/)
  expect((await decisionRows(slug, 1))[0]).toMatchObject({ closedHow: 'picked', pickedPosition: 2 })
})

// ---------------------------------------------------------------- 13

const LONG_WORD = 'Pneumonoultramicroscopicsilicovolcanoconiosis'.repeat(4)

test('no sideways scroll at 390, 768 and 1280 on the Decisions page and on a card with a long Decision', async ({ page }) => {
  const slug = await projectWithCard(page, 'Long')
  await ask(page, {
    context: `${LONG_WORD}\n\n${'A long paragraph of context that keeps going. '.repeat(30)}`,
    options: [
      [LONG_WORD.slice(0, 200), LONG_WORD.slice(0, 300)],
      ['A normal option', 'A normal trade-off'],
      [`${'Wide '.repeat(38)}`.trim(), `${'Another wide trade-off. '.repeat(12)}`.trim().slice(0, 300)],
    ],
    recommended: 2,
    blocking: true,
  })
  await expect(status(page)).toHaveText('Asked as m1.')
  for (const width of [390, 768, 1280]) {
    await page.setViewportSize({ width, height: 900 })
    await page.goto(`/projects/${slug}/cards/1`)
    await expect(entryOf(page, 1)).toBeVisible()
    expect(await sideways(page), `card page at ${width}`).toBeLessThanOrEqual(0)
    await threadOf(page).locator('.ao-decision-ask summary').click()
    expect(await sideways(page), `card page with the ask form open at ${width}`).toBeLessThanOrEqual(0)
    await page.goto('/decisions')
    await expect(itemOf(page, slug, 1, 1)).toBeVisible()
    expect(await sideways(page), `Decisions page at ${width}`).toBeLessThanOrEqual(0)
    // The header link keeps its place beside the name and Sign out.
    await expect(headerLink(page)).toBeVisible()
    await expect(page.getByRole('button', { name: 'Sign out' })).toBeVisible()
    // The brand stays on one line: squeezed, it wraps to two and crowds what is beside it.
    expect((await page.getByRole('banner').getByRole('link', { name: 'Agents Board' }).boundingBox())!.height, `the brand wraps at ${width}`).toBeLessThan(30)
    // Nothing in the header overlaps another thing (the brand, the project switcher, the Decisions link, the name and Sign out).
    const boxes = await page.getByRole('banner').locator('a, button, span.max-w-24').evaluateAll((els) =>
      els.filter((e) => (e as HTMLElement).offsetParent !== null).map((e) => { const r = e.getBoundingClientRect(); return { name: (e.textContent ?? '').trim().slice(0, 20), left: r.left, right: r.right, top: r.top, bottom: r.bottom } }),
    )
    for (const [i, x] of boxes.entries()) {
      for (const y of boxes.slice(i + 1)) {
        // Two things on the same line keep at least 4px between them; nothing overlaps another.
        const sameLine = x.top < y.bottom && y.top < x.bottom
        const gap = Math.max(y.left - x.right, x.left - y.right)
        expect(sameLine && gap < 4, `${x.name} and ${y.name} touch or overlap in the header at ${width}`).toBe(false)
      }
    }
  }
})

// ---------------------------------------------------------------- 14

test('made-up inbox and ?done=picked addresses never state something false', async ({ page }) => {
  const slug = await projectWithCard(page, 'Addresses')
  await ask(page)
  await expect(status(page)).toHaveText('Asked as m1.')
  await entryOf(page, 1).getByLabel('Option 1', { exact: true }).check()
  await entryOf(page, 1).getByRole('button', { name: 'Pick option for m1' }).click()
  await expect(status(page)).toHaveText('m1 is decided: option 1, Use a queue.')
  await ask(page, { ...QUEUE, context: 'Still open' })
  await expect(status(page)).toHaveText('Asked as m2.')
  // An ordinary comment, so there is an entry that is not a Decision.
  const decisions = await decisionRows(slug, 1)
  expect(decisions.map((r) => r.closedHow)).toEqual(['picked', null])

  const silent = async (url: string) => {
    await page.goto(url)
    await expect(page.getByRole('heading', { name: 'Decisions', level: 1 }).or(threadOf(page))).toBeVisible()
    await expect(status(page)).toHaveCount(0)
  }
  // The Decisions page: only an entry that is a picked Decision of a card the viewer can see is stated.
  for (const query of [
    'project=nope&card=1&entry=1',
    `project=${slug}&card=1&entry=2`,
    `project=${slug}&card=1&entry=999`,
    `project=${slug}&card=99&entry=1`,
    `project=${slug}&card=1`,
    `project=${slug}&entry=1`,
    `card=1&entry=1`,
    `project=${slug}&card=1&entry=x`,
    `project=${slug}&card=0&entry=1`,
    `project=${slug}&project=nope&card=1&entry=1`,
    `project=${slug}&card=1&entry=1&entry=2`,
    `project=${slug}&card=1&entry=1e3`,
  ]) {
    await silent(`/decisions?${query}`)
  }
  await page.goto(`/decisions?project=${slug}&card=1&entry=1`)
  await expect(status(page)).toHaveText(/^m1 on #1 in E2E DC Addresses \w+ is decided: option 1\.$/)
  await expect(status(page)).toHaveCount(1)

  // The card page: ?done=picked states the pick only for a picked Decision.
  for (const query of ['done=picked&entry=2', 'done=picked&entry=999', 'done=picked', 'done=picked&entry=x', 'done=picked&entry=0', 'done=picked&done=withdrawn&entry=1', 'done=withdrawn&entry=1', 'done=answered&entry=1', 'done=removed&entry=1']) {
    await silent(`/projects/${slug}/cards/1?${query}`)
  }
  await page.goto(`/projects/${slug}/cards/1?done=picked&entry=1#thread-status`)
  await expect(status(page)).toHaveText('m1 is decided: option 1, Use a queue.')
})

// ---------------------------------------------------------------- 15

test("the card page's refresh waits for typed text in the ask form and for a chosen pick radio, and not for a focused status; Show new activity sits above the writing box beside the ask form; the live region stays single", async ({ page }) => {
  await page.clock.install()
  const slug = await projectWithCard(page, 'Busy')
  await ask(page, { ...QUEUE, blocking: false })
  await expect(status(page)).toHaveText('Asked as m1.')
  await expect(status(page)).toBeFocused()
  const eventually = async (check: () => Promise<void>) =>
    expect(async () => {
      await page.clock.runFor(5000)
      await check()
    }).toPass({ timeout: 45_000, intervals: [300] })
  const showNew = page.getByRole('button', { name: 'Show new activity' })
  const region = page.locator('[data-live-region]')
  await expect(region).toHaveCount(1)

  // A focused status with nothing typed is not busy: another tab's comment is drawn by itself.
  await addComments(slug, 1, ['From elsewhere, one.'])
  await eventually(() => expect(entryOf(page, 2)).toContainText('From elsewhere, one.', { timeout: 1500 }))
  await expect(showNew).toHaveCount(0)

  // Text typed in the ask form defers the redraw: the control shows above the writing box (and in the thread header), the text stays.
  const form = await openAsk(page)
  await form.getByLabel(/^Context/).fill('A draft that must survive.')
  // Focus leaves the field (a click on the heading), so only the typed text itself can make the page busy.
  await threadOf(page).getByRole('heading', { name: 'Thread', level: 3 }).click()
  await addComments(slug, 1, ['From elsewhere, two.'])
  await eventually(() => expect(showNew.first()).toBeVisible({ timeout: 1500 }))
  await expect(entryOf(page, 3)).toHaveCount(0)
  await expect(showNew).toHaveCount(2)
  const above = threadOf(page).locator('form[data-form="thread-composer"]').locator('xpath=preceding-sibling::p[1]')
  await expect(above.getByRole('button', { name: 'Show new activity' })).toBeVisible()
  await expect(form.getByRole('button', { name: 'Show new activity' })).toHaveCount(0)
  await expect(region).toHaveCount(1)
  await expect(region).toHaveText('New activity on this card. Use Show new activity in the thread to see it.')
  await showNew.first().click()
  await expect(entryOf(page, 3)).toContainText('From elsewhere, two.')
  await expect(entryOf(page, 3).locator('.ao-entry-head')).toBeFocused()
  await expect(askOf(page).getByLabel(/^Context/)).toHaveValue('A draft that must survive.')
  await expect(showNew).toHaveCount(0)

  // A chosen pick radio defers it too, and stays chosen.
  await askOf(page).getByLabel(/^Context/).click()
  await page.keyboard.press('ControlOrMeta+a')
  await page.keyboard.press('Backspace')
  await entryOf(page, 1).getByLabel('Option 2', { exact: true }).check()
  await threadOf(page).getByRole('heading', { name: 'Thread', level: 3 }).click()
  await addComments(slug, 1, ['From elsewhere, three.'])
  await eventually(() => expect(showNew.first()).toBeVisible({ timeout: 1500 }))
  await expect(entryOf(page, 4)).toHaveCount(0)
  await showNew.first().click()
  await expect(entryOf(page, 4)).toContainText('From elsewhere, three.')
  await expect(entryOf(page, 1).getByLabel('Option 2', { exact: true })).toBeChecked()
  await expect(region).toHaveCount(1)
})
