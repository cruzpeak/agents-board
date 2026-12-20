import { expect, test as base, type Browser, type Locator, type Page } from '@playwright/test'
import { archiveProjectElsewhere, cardRow, cardState, editCardElsewhere, seedCards } from './support/cards.ts'
import { E2E_ORIGIN } from './support/local-stack.ts'
import { createPerson } from './support/non-owner.ts'
import { runId, signInAsOwner, signInWith } from './support/session.ts'

// Browser tests for the card page and the edit form (specs/features/cards.md, "The card page"). Nothing resets the database
// between runs, so every project and card title carries an id made for this run. Cards are made through the New card
// form when the test is about making them, and with plain SQL (support/cards.ts) when it needs a card no person would
// build by hand (an approved card, twenty criteria, very long texts): the approve action does not exist yet.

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

// Not the announcer UI SDK keeps in the page for its own components, which is also a status.
// A refusal: not the route announcer Next keeps in the page, which is also an alert.
const alertOf = (page: Page) => page.locator('[role="alert"]:not(#__next-route-announcer__)')
const status = (page: Page) => page.locator('[role="status"]:not([data-ui-sdk-announcer])')
const noSidewaysScroll = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)
const checklist = (page: Page) => page.getByRole('region', { name: 'Definition of Ready' })
const criteriaSection = (page: Page) => page.getByRole('region', { name: 'Acceptance criteria' })
const criterion = (page: Page, n: number) => page.locator(`#criterion-${n}`)
const cardUrl = (slug: string, n: number) => new RegExp(`/projects/${slug}/cards/${n}$`)

/** Creates a card through the New card form and returns to nothing in particular: the page is the board. */
async function createCard(page: Page, slug: string, title: string, type = 'Feature') {
  await page.goto(`/projects/${slug}/cards/new`)
  await page.getByLabel('Title').fill(title)
  await page.getByLabel('Type', { exact: true }).selectOption({ label: type })
  await page.getByRole('button', { name: 'Create card' }).click()
  await expect(page).toHaveURL(new RegExp(`/projects/${slug}/board\\?card=\\d+$`))
}

/** Moves focus by keyboard until `target` has it, so `:focus-visible` applies as it does for a real user. */
async function tabTo(page: Page, target: Locator) {
  await page.locator('body').click({ position: { x: 1, y: 1 } })
  for (let i = 0; i < 120; i++) {
    await page.keyboard.press('Tab')
    if (await target.evaluate((element) => element === document.activeElement)) return
  }
  throw new Error('the keyboard never reached the element')
}

const field = (page: Page, label: string) => page.getByLabel(label, { exact: true })

async function addCriterion(page: Page, text: string) {
  await page.getByLabel('New criterion').fill(text)
  await page.getByRole('button', { name: 'Add criterion' }).click()
}

const FULL = {
  problem: 'People cannot see what is on a card.\nThey open the board and guess.',
  technicalApproach: 'A server-rendered page.',
  testPlan: 'Browser tests.',
  qaPlan: 'Open it on a phone.',
  releaseNotes: 'Ships with the next deploy. Roll back by reverting.',
}

test('a card opens from the board, shows what it is, and the checklist and focus after a move still work', async ({ page }) => {
  const id = runId()
  await signedIn(page)
  const slug = await newProject(page, `E2E Card ${id}`)
  const title = `Open me ${id}`
  await createCard(page, slug, title, 'Bug')

  // The title on the board is a link to the card page.
  await page.getByRole('link', { name: title }).click()
  await expect(page).toHaveURL(cardUrl(slug, 1))
  await expect(page.getByRole('heading', { name: title, level: 2 })).toBeVisible()
  // The Board tab stays current on the card page.
  await expect(page.getByRole('link', { name: 'Board', exact: true })).toHaveAttribute('aria-current', 'page')
  const head = page.locator('article > header')
  await expect(head).toContainText('#1')
  await expect(head).toContainText('Bug')
  await expect(head).toContainText('No priority')
  await expect(head.getByText('Stage: Backlog')).toBeVisible()
  // Nothing is written yet: every text says so quietly, and design notes are not shown (the card does not touch the UI).
  await expect(page.getByText('Not written yet')).toHaveCount(5)
  await expect(page.getByRole('heading', { name: 'Design notes' })).toHaveCount(0)
  for (const heading of ['Problem', 'Technical approach', 'Test plan', 'QA plan', 'Release and rollback notes']) {
    await expect(page.getByRole('heading', { name: heading, level: 3 })).toBeVisible()
  }
  await expect(page.getByText('No acceptance criteria yet')).toBeVisible()
  await expect(checklist(page)).toContainText('0 of 7 done')
  await expect(checklist(page).getByRole('listitem')).toHaveCount(7)
  await expect(page.getByText('Version 1.')).toBeVisible()
  await expect(page.getByText('Touches the UI')).toBeVisible()

  // Back on the board, a move still ends with focus on the card, and the next Tab reaches its title link.
  await page.getByRole('link', { name: 'Back to the board' }).click()
  const li = page.locator('#card-1')
  await li.locator('summary').click()
  await li.getByLabel('Move to stage, card #1').selectOption({ label: 'Refining' })
  await li.getByRole('button', { name: 'Move card #1' }).click()
  await expect(page).toHaveURL(new RegExp(`/projects/${slug}/board\\?card=1$`))
  await expect(page.locator('#card-1')).toBeFocused()
  await page.keyboard.press('Tab')
  await expect(page.getByRole('link', { name: title })).toBeFocused()
})

test('editing a card saves it, says where it stands, and the checklist follows what was filled', async ({ page }) => {
  const id = runId()
  await signedIn(page)
  const slug = await newProject(page, `E2E Edit ${id}`)
  await createCard(page, slug, `Plain ${id}`)
  await page.goto(`/projects/${slug}/cards/1`)

  await page.getByRole('link', { name: 'Edit card #1' }).click()
  await expect(page).toHaveURL(new RegExp(`/projects/${slug}/cards/1/edit$`))
  await expect(page.getByRole('link', { name: 'Board', exact: true })).toHaveAttribute('aria-current', 'page')
  await expect(page.getByRole('heading', { name: 'Edit card #1', level: 2 })).toBeVisible()

  // Design notes are in the form but not in the way: they show once the card touches the UI, and are never hidden with text in them.
  const design = field(page, 'Design notes')
  await expect(design).toBeHidden()
  await page.getByLabel('Touches the UI').check()
  await expect(design).toBeVisible()
  await design.fill('A calm two-column page.')
  await page.getByLabel('Touches the UI').uncheck()
  await expect(design).toBeVisible()
  await page.getByLabel('Touches the UI').check()

  await field(page, 'Title').fill(`Edited ${id}`)
  await field(page, 'Type').selectOption({ label: 'Chore' })
  await field(page, 'Priority').selectOption({ label: 'High' })
  await field(page, 'Problem').fill(FULL.problem)
  await field(page, 'Technical approach').fill(FULL.technicalApproach)
  await field(page, 'Test plan').fill(FULL.testPlan)
  await field(page, 'QA plan').fill(FULL.qaPlan)
  await field(page, 'Release and rollback notes').fill(FULL.releaseNotes)
  await page.getByLabel('Security-relevant').check()
  await page.getByRole('button', { name: 'Save changes' }).click()

  // Back on the card, with a sentence that states a fact about it, and focus there.
  await expect(page).toHaveURL(new RegExp(`/projects/${slug}/cards/1\\?saved=2#card-status$`))
  await expect(page.getByRole('heading', { name: `Edited ${id}`, level: 2 })).toBeVisible()
  await expect(status(page)).toHaveText('Card #1 is at version 2.')
  await expect(page.locator('#card-status')).toBeFocused()
  const head = page.locator('article > header')
  await expect(head).toContainText('Chore')
  await expect(head).toContainText('High')
  // Line breaks are kept and nothing widens the page.
  const problem = page.locator('.ao-md').filter({ hasText: 'People cannot see' })
  expect(await problem.evaluate((e) => (e as HTMLElement).innerText)).toBe(FULL.problem)
  expect(await problem.locator('br').count()).toBeGreaterThan(0)
  await expect(page.getByText('A calm two-column page.')).toBeVisible()
  await expect(page.getByText('Not written yet')).toHaveCount(0)
  // Everything is filled except the criteria: 7 of 8 (design notes count because the card touches the UI).
  await expect(checklist(page)).toContainText('7 of 8 done')
  await expect(checklist(page).getByRole('listitem').filter({ hasText: 'At least one acceptance criterion' })).toContainText('Missing')
  await expect(checklist(page).getByRole('listitem').filter({ hasText: 'Priority' })).toContainText('Done')

  // The sentence is checked against the card, not taken from the address.
  await page.goto(`/projects/${slug}/cards/1?saved=7`)
  await expect(status(page)).toHaveCount(0)
  await page.goto(`/projects/${slug}/cards/1?saved=2&saved=3`)
  await expect(status(page)).toHaveCount(0)

  // The first criterion completes the checklist.
  await addCriterion(page, 'The card page shows all six texts.')
  await expect(status(page)).toHaveText('AC1 added.')
  await expect(checklist(page)).toContainText('8 of 8 done')
  await expect(checklist(page)).toContainText('Nothing is missing.')

  // A real edit from the edit form shows the new values in the form, and a refusal keeps them.
  await page.goto(`/projects/${slug}/cards/1/edit`)
  await expect(field(page, 'Title')).toHaveValue(`Edited ${id}`)
  await expect(field(page, 'Priority')).toHaveValue('high')
  await field(page, 'Title').fill('   ')
  await field(page, 'Problem').fill('Typed and kept')
  await page.getByRole('button', { name: 'Save changes' }).click()
  await expect(page.getByText('Enter a title')).toBeVisible()
  await expect(field(page, 'Title')).toBeFocused()
  await expect(field(page, 'Problem')).toHaveValue('Typed and kept')
  await expect(page).toHaveURL(new RegExp(`/projects/${slug}/cards/1/edit$`))
})

test('criteria are added, edited and removed on the card page, and a number is never given twice', async ({ page }) => {
  const id = runId()
  await signedIn(page)
  const slug = await newProject(page, `E2E Criteria ${id}`)
  await createCard(page, slug, `Criteria ${id}`)
  await page.goto(`/projects/${slug}/cards/1`)

  await expect(page.getByText('No acceptance criteria yet')).toBeVisible()
  await addCriterion(page, 'First thing')
  await expect(status(page)).toHaveText('AC1 added.')
  await expect(status(page)).toBeFocused()
  await expect(page.getByLabel('New criterion')).toHaveValue('')
  await addCriterion(page, 'Second thing\nwith a second line')
  await expect(status(page).last()).toHaveText('AC2 added.')
  await expect(criterion(page, 1)).toContainText('First thing')
  await expect(criterion(page, 2)).toContainText('Second thing')
  await expect(checklist(page).getByRole('listitem').filter({ hasText: 'At least one acceptance criterion' })).toContainText('Done')

  // An empty text is refused at the form, and what was typed stays.
  await page.getByLabel('New criterion').fill('   ')
  await page.getByRole('button', { name: 'Add criterion' }).click()
  await expect(page.getByText('Enter the criterion')).toBeVisible()

  // Edit AC2.
  await criterion(page, 2).locator('summary').filter({ hasText: 'Edit AC2' }).click()
  await criterion(page, 2).getByLabel('Text of AC2').fill('Second thing, changed')
  await criterion(page, 2).getByRole('button', { name: 'Save AC2' }).click()
  await expect(criterion(page, 2).locator('.ao-md')).toHaveText('Second thing, changed')
  await expect(criterion(page, 2).getByRole('status')).toHaveText('AC2 saved.')
  await expect(criterion(page, 2).getByRole('status')).toBeFocused()

  // Remove AC1: two steps, and the confirmation names it.
  await criterion(page, 1).locator('summary').filter({ hasText: 'Remove AC1' }).click()
  await expect(criterion(page, 1)).toContainText('Remove AC1 from this card?')
  await criterion(page, 1).getByRole('button', { name: 'Yes, remove AC1' }).click()
  await expect(page).toHaveURL(new RegExp(`/projects/${slug}/cards/1\\?removed=1#criteria-status$`))
  await expect(status(page)).toHaveText('AC1 is not on this card.')
  await expect(page.locator('#criteria-status')).toBeFocused()
  await expect(criterion(page, 1)).toHaveCount(0)
  await expect(criterion(page, 2)).toBeVisible()

  // The address cannot make the page say what is not so: AC2 is on the card.
  await page.goto(`/projects/${slug}/cards/1?removed=2`)
  await expect(status(page)).toHaveCount(0)

  // The next one is AC3, not AC1 again: gaps are normal.
  await addCriterion(page, 'Third thing')
  await expect(status(page).last()).toHaveText('AC3 added.')
  await expect(page.locator('[data-criterion]')).toHaveText([/AC2/, /AC3/])
})

test('a card changed in another tab refuses the edit, keeps what was typed, and opens the current card in a new tab', async ({ page, context }) => {
  const id = runId()
  await signedIn(page)
  const slug = await newProject(page, `E2E Stale ${id}`)
  await createCard(page, slug, `Stale ${id}`)

  const a = page
  const b = await context.newPage()
  await a.goto(`/projects/${slug}/cards/1/edit`)
  await b.goto(`/projects/${slug}/cards/1/edit`)

  await field(a, 'Title').fill(`Saved in A ${id}`)
  await a.getByRole('button', { name: 'Save changes' }).click()
  await expect(a.getByRole('heading', { name: `Saved in A ${id}`, level: 2 })).toBeVisible()

  await field(b, 'Title').fill(`Typed in B ${id}`)
  await field(b, 'Problem').fill('A long thought that must survive.\nOn two lines.')
  await b.getByRole('button', { name: 'Save changes' }).click()
  const alert = alertOf(b)
  await expect(alert).toContainText('This card changed since you opened it.')
  await expect(alert).toBeVisible()
  await expect(alert.getByText('This card changed since you opened it.')).toBeFocused()
  await expect(field(b, 'Title')).toHaveValue(`Typed in B ${id}`)
  await expect(field(b, 'Problem')).toHaveValue('A long thought that must survive.\nOn two lines.')
  await expect(b).toHaveURL(new RegExp(`/cards/1/edit$`))

  // The way out loses nothing: the current card opens in a new tab and this form stays as it is.
  const link = alert.getByRole('link', { name: /Open the current card in a new tab/ })
  await expect(link).toHaveAttribute('target', '_blank')
  const [popup] = await Promise.all([b.context().waitForEvent('page'), link.click()])
  await expect(popup.getByRole('heading', { name: `Saved in A ${id}`, level: 2 })).toBeVisible()
  await popup.close()
  await expect(field(b, 'Title')).toHaveValue(`Typed in B ${id}`)
  expect((await cardState(slug, 1)).stage).toBe('backlog')

  // The same for a criterion added from a card page that was open before another change.
  await a.goto(`/projects/${slug}/cards/1`)
  await b.goto(`/projects/${slug}/cards/1`)
  await addCriterion(a, 'Added in A')
  await expect(status(a).last()).toHaveText('AC1 added.')
  await addCriterion(b, 'Typed in B and kept')
  await expect(alertOf(b)).toContainText('This card changed since you opened it.')
  await expect(b.getByLabel('New criterion')).toHaveValue('Typed in B and kept')
  await expect(alertOf(b).getByRole('link', { name: /Open the current card in a new tab/ })).toBeVisible()
  await b.close()
})

test('an approved card asks for confirmation, is refused without it, and goes back to Refining with it', async ({ page }) => {
  const id = runId()
  await signedIn(page)
  const slug = await newProject(page, `E2E Freeze ${id}`)
  await seedCards(slug, [
    { title: `Approved ${id}`, stage: 'ready', approved: true, priority: 'high', texts: FULL, criteria: ['It works.'] },
  ])
  await page.goto(`/projects/${slug}/cards/1`)

  // The page says who approved, when and which version.
  const approval = page.getByRole('region', { name: 'Approval' })
  await expect(approval).toContainText('Approved by')
  await expect(approval).toContainText('UTC')
  await expect(approval).toContainText('Content approved: version 1.')
  await expect(page.locator('article > header').getByText('Stage: Ready')).toBeVisible()

  // The form says it before the person saves.
  await page.getByRole('link', { name: 'Edit card #1' }).click()
  await expect(page).toHaveURL(new RegExp(`/cards/1/edit$`))
  await expect(page.getByText('This card is approved. A change sends it back to Refining and removes the approval.')).toBeVisible()
  const confirm = page.getByLabel('Send the card back to Refining and remove its approval')
  await expect(confirm).not.toBeChecked()

  // Nothing changed: no confirmation needed, and nothing is sent back.
  await page.getByRole('button', { name: 'Save changes' }).click()
  // It says so in place, with focus on it, and does not redirect (that would read like a save).
  await expect(status(page)).toHaveText('Nothing changed, so nothing was saved.')
  await expect(status(page)).toBeFocused()
  await expect(page).toHaveURL(new RegExp(`/cards/1/edit$`))
  expect(await cardState(slug, 1)).toMatchObject({ stage: 'ready', approved: true })

  // A real change without the box is refused at the box, with everything kept (the form is still open).
  await field(page, 'Title').fill(`Changed ${id}`)
  await page.getByRole('button', { name: 'Save changes' }).click()
  await expect(page.getByText('This card is approved. Changing it sends it back to Refining and removes the approval.')).toBeVisible()
  await expect(confirm).toBeFocused()
  await expect(confirm).toHaveAttribute('aria-invalid', 'true')
  await expect(field(page, 'Title')).toHaveValue(`Changed ${id}`)
  await expect(page).toHaveURL(new RegExp(`/cards/1/edit$`))
  expect(await cardState(slug, 1)).toMatchObject({ stage: 'ready', approved: true })

  // With it, the change is saved and the card page says plainly that it is back in Refining without its approval.
  await confirm.check()
  await page.getByRole('button', { name: 'Save changes' }).click()
  await expect(page).toHaveURL(new RegExp(`/projects/${slug}/cards/1\\?saved=2#card-status$`))
  await expect(page.locator('article > header').getByText('Stage: Refining')).toBeVisible()
  await expect(page.getByRole('region', { name: 'Approval' })).toHaveCount(0)
  await expect(page.getByText('The last change sent this card back to Refining from Ready and removed its approval.', { exact: true })).toBeVisible()
  expect(await cardState(slug, 1)).toMatchObject({ stage: 'refining', approved: false })
  // The note is a fact about the card: it stays on a plain visit, and goes with the next change.
  await page.goto(`/projects/${slug}/cards/1`)
  await expect(page.getByText('The last change sent this card back to Refining from Ready')).toBeVisible()
})

test('criteria of an approved card need the same confirmation, at the form that was submitted', async ({ page }) => {
  const id = runId()
  await signedIn(page)
  const slug = await newProject(page, `E2E Freeze Criteria ${id}`)
  await seedCards(slug, [{ title: `Approved ${id}`, stage: 'ready', approved: true, criteria: ['One', 'Two'] }])
  await page.goto(`/projects/${slug}/cards/1`)
  await expect(page.getByText('Each change below asks you to confirm.')).toBeVisible()

  // Remove AC2 without the box: refused in the panel, which stays open.
  await criterion(page, 2).locator('summary').filter({ hasText: 'Remove AC2' }).click()
  await criterion(page, 2).getByRole('button', { name: 'Yes, remove AC2' }).click()
  const removeForm = criterion(page, 2).locator('[data-form="remove-AC2"]')
  const box = removeForm.getByLabel('Send the card back to Refining and remove its approval')
  await expect(removeForm.getByText('This card is approved. Changing it sends it back to Refining and removes the approval.')).toBeVisible()
  await expect(box).toBeFocused()
  expect(await cardState(slug, 1)).toMatchObject({ stage: 'ready', approved: true })

  // Add one with the box: the sentence comes from the action and says what else happened.
  await page.getByLabel('New criterion').fill('Three')
  await page.getByLabel('New criterion').locator('xpath=ancestor::form').getByLabel('Send the card back to Refining and remove its approval').check()
  await page.getByRole('button', { name: 'Add criterion' }).click()
  await expect(status(page).last()).toHaveText('AC3 added. The card went back to Refining and its approval was removed.')
  await expect(page.locator('article > header').getByText('Stage: Refining')).toBeVisible()
  await expect(page.getByRole('region', { name: 'Approval' })).toHaveCount(0)
  // Back in Refining, no confirmation is asked for any more.
  await expect(page.getByLabel('Send the card back to Refining and remove its approval')).toHaveCount(0)
  expect(await cardState(slug, 1)).toMatchObject({ stage: 'refining', approved: false })
})

test('a card awaiting approval says that a change can return it, with no checkbox', async ({ page }) => {
  const id = runId()
  await signedIn(page)
  const slug = await newProject(page, `E2E Awaiting ${id}`)
  await seedCards(slug, [{ title: `Waiting ${id}`, stage: 'awaiting-approval', priority: 'low', texts: FULL, criteria: ['Only one'] }])
  await page.goto(`/projects/${slug}/cards/1/edit`)
  await expect(page.getByText('A change that leaves the checklist incomplete sends it back to Refining.')).toBeVisible()
  await expect(page.getByRole('checkbox', { name: /Send the card back/ })).toHaveCount(0)
  // Emptying a required text leaves the checklist incomplete: the card goes back, as the data layer says.
  await field(page, 'Problem').fill('')
  await page.getByRole('button', { name: 'Save changes' }).click()
  await expect(page.locator('article > header').getByText('Stage: Refining')).toBeVisible()
  await expect(page.getByText('The last change sent this card back to Refining from Awaiting approval because the checklist was no longer complete.', { exact: true })).toBeVisible()
  await expect(page.getByText('removed its approval')).toHaveCount(0)
})

test('removing the last criterion of a card awaiting approval sends it back, and the page does not claim an approval was removed', async ({ page }) => {
  const id = runId()
  await signedIn(page)
  const slug = await newProject(page, `E2E Awaiting Criterion ${id}`)
  await seedCards(slug, [{ title: `Waiting ${id}`, stage: 'awaiting-approval', priority: 'low', texts: FULL, criteria: ['Only one'] }])
  await page.goto(`/projects/${slug}/cards/1`)
  await criterion(page, 1).locator('summary').filter({ hasText: 'Remove AC1' }).click()
  await criterion(page, 1).getByRole('button', { name: 'Yes, remove AC1' }).click()
  await expect(page.locator('article > header').getByText('Stage: Refining')).toBeVisible()
  await expect(page.getByText('The last change sent this card back to Refining from Awaiting approval because the checklist was no longer complete.', { exact: true })).toBeVisible()
  await expect(page.getByText('removed its approval')).toHaveCount(0)
})

test('the main edit and criteria path works without JavaScript', async ({ page, browser }) => {
  const id = runId()
  await signedIn(page)
  const slug = await newProject(page, `E2E Card No JS ${id}`)
  await createCard(page, slug, `Plain ${id}`)
  const context = await browser.newContext({ javaScriptEnabled: false, storageState: await page.context().storageState() })
  context.setDefaultTimeout(10_000)
  context.setDefaultNavigationTimeout(10_000)
  try {
    const plain = await context.newPage()
    await plain.goto(`/projects/${slug}/cards/1`)
    await plain.getByRole('link', { name: 'Edit card #1' }).click()
    // Design notes are in the page (the look hides them while the card does not touch the UI): ticking the box shows them with no script.
    await plain.getByLabel('Touches the UI').check()
    await expect(field(plain, 'Design notes')).toBeVisible()
    await field(plain, 'Title').fill(`Plain edited ${id}`)
    await field(plain, 'Problem').fill('Typed without a script')
    await plain.getByRole('button', { name: 'Save changes' }).click()
    await expect(plain).toHaveURL(new RegExp(`/projects/${slug}/cards/1\\?saved=2#card-status$`))
    await expect(plain.getByRole('heading', { name: `Plain edited ${id}`, level: 2 })).toBeVisible()
    await expect(status(plain)).toHaveText('Card #1 is at version 2.')

    // A refusal comes back in place, with what was typed.
    await plain.getByRole('link', { name: 'Edit card #1' }).click()
    await field(plain, 'Title').fill('   ')
    await field(plain, 'Test plan').fill('Kept without a script')
    await plain.getByRole('button', { name: 'Save changes' }).click()
    await expect(plain.getByText('Enter a title')).toBeVisible()
    await expect(field(plain, 'Test plan')).toHaveValue('Kept without a script')

    // Criteria: add, edit (the answer is in the open panel), remove (two steps), and the number is not reused.
    await plain.goto(`/projects/${slug}/cards/1`)
    await addCriterion(plain, 'Plain one')
    await expect(status(plain).last()).toHaveText('AC1 added.')
    await expect(criterion(plain, 1)).toContainText('Plain one')
    await criterion(plain, 1).locator('summary').filter({ hasText: 'Edit AC1' }).click()
    await criterion(plain, 1).getByLabel('Text of AC1').fill('Plain one, edited')
    await criterion(plain, 1).getByRole('button', { name: 'Save AC1' }).click()
    await expect(criterion(plain, 1).getByRole('status')).toHaveText('AC1 saved.')
    await expect(criterion(plain, 1).getByLabel('Text of AC1')).toBeVisible()
    await criterion(plain, 1).locator('summary').filter({ hasText: 'Remove AC1' }).click()
    await criterion(plain, 1).getByRole('button', { name: 'Yes, remove AC1' }).click()
    await expect(plain).toHaveURL(new RegExp(`\\?removed=1#criteria-status$`))
    await expect(status(plain)).toHaveText('AC1 is not on this card.')
    await addCriterion(plain, 'Plain two')
    await expect(status(plain).last()).toHaveText('AC2 added.')
  } finally {
    await context.close()
  }
})

test('a member who is not the owner reads the whole card and sees no controls; the edit address refuses', async ({ page, browser }) => {
  const id = runId()
  await signedIn(page)
  const slug = await newProject(page, `E2E Card Read ${id}`)
  await seedCards(slug, [
    { title: `Readable ${id}`, stage: 'refining', priority: 'medium', texts: FULL, criteria: ['Read me'], blockedReason: 'Waiting for an API key.' },
  ])
  const member = await createPerson(slug)
  const outsider = await createPerson()
  const context = await browser.newContext({ baseURL: E2E_ORIGIN })
  const context2 = await browser.newContext({ baseURL: E2E_ORIGIN })
  try {
    const asMember = await context.newPage()
    await asMember.goto('/sign-in')
    await signInWith(asMember, member.email, member.password)
    await expect(asMember.getByRole('button', { name: 'Sign out' })).toBeVisible()
    await asMember.goto(`/projects/${slug}/cards/1`)
    await expect(asMember.getByRole('heading', { name: `Readable ${id}`, level: 2 })).toBeVisible()
    await expect(asMember.getByText('Waiting for an API key.')).toBeVisible()
    await expect(asMember.getByText('Ships with the next deploy.')).toBeVisible()
    await expect(asMember.getByText('Read me')).toBeVisible()
    await expect(asMember.getByRole('link', { name: /Edit card/ })).toHaveCount(0)
    await expect(asMember.locator('main summary, main select, main input, main textarea, main button')).toHaveCount(0)
    await expect(asMember.locator('main form')).toHaveCount(0)

    await asMember.goto(`/projects/${slug}/cards/1/edit`)
    await expect(asMember.getByText('Only the owner can edit cards.')).toBeVisible()
    await expect(asMember.locator('main input, main select, main textarea, main button')).toHaveCount(0)

    // An unknown card is the not-found page; so is a card of a project the person cannot see.
    await asMember.goto(`/projects/${slug}/cards/99`)
    await expect(asMember.getByRole('heading', { name: 'Page not found' })).toBeVisible()
    await asMember.goto(`/projects/${slug}/cards/abc/edit`)
    await expect(asMember.getByRole('heading', { name: 'Page not found' })).toBeVisible()

    const asOutsider = await context2.newPage()
    await asOutsider.goto('/sign-in')
    await signInWith(asOutsider, outsider.email, outsider.password)
    await expect(asOutsider.getByRole('button', { name: 'Sign out' })).toBeVisible()
    await asOutsider.goto(`/projects/${slug}/cards/1`)
    await expect(asOutsider.getByRole('heading', { name: 'Page not found' })).toBeVisible()
    await asOutsider.goto(`/projects/${slug}/cards/1/edit`)
    await expect(asOutsider.getByRole('heading', { name: 'Page not found' })).toBeVisible()
  } finally {
    await context.close()
    await context2.close()
    await member.remove()
    await outsider.remove()
  }
})

test('an archived card opens read-only, and its edit address says why', async ({ page }) => {
  const id = runId()
  await signedIn(page)
  const slug = await newProject(page, `E2E Archived ${id}`)
  await seedCards(slug, [{ title: `Archived ${id}`, stage: 'refining', texts: FULL, criteria: ['Kept'], archived: true }])
  await page.goto(`/projects/${slug}/cards/1`)
  await expect(page.getByRole('heading', { name: `Archived ${id}`, level: 2 })).toBeVisible()
  await expect(page.locator('.ao-cardpage-notices').getByText('This card is archived')).toBeVisible()
  await expect(page.locator('article').getByText('Archived', { exact: true })).toBeVisible()
  await expect(page.getByText('Kept', { exact: true })).toBeVisible()
  await expect(page.getByRole('link', { name: /Edit card/ })).toHaveCount(0)
  await expect(page.locator('main textarea, main select, main summary, main input:not([type="hidden"])')).toHaveCount(0)
  // The one thing an archived card offers is Restore (e2e/card-actions.spec.ts).
  await expect(page.locator('main button')).toHaveText(['Restore card'])

  await page.goto(`/projects/${slug}/cards/1/edit`)
  await expect(page.getByText("This card is archived, so it can't be changed.")).toBeVisible()
  await expect(page.locator('main textarea, main input, main select')).toHaveCount(0)
})

test('the whole edit and criteria path works by keyboard alone, and focus lands on the answer', async ({ page }) => {
  const id = runId()
  await signedIn(page)
  const slug = await newProject(page, `E2E Card Keys ${id}`)
  await createCard(page, slug, `Keys ${id}`)
  await page.goto(`/projects/${slug}/cards/1`)

  await tabTo(page, page.getByRole('link', { name: 'Edit card #1' }))
  await page.keyboard.press('Enter')
  await expect(page).toHaveURL(new RegExp(`/cards/1/edit$`))
  await tabTo(page, field(page, 'Title'))
  await page.keyboard.press('ControlOrMeta+a')
  await page.keyboard.type(`Typed ${id}`)
  await tabTo(page, page.getByRole('button', { name: 'Save changes' }))
  await page.keyboard.press('Enter')

  // The button is gone after the redirect; focus is on the answer, not at the top of the document.
  await expect(page).toHaveURL(new RegExp(`\\?saved=2#card-status$`))
  await expect(page.locator('#card-status')).toBeFocused()
  // The next Tab goes on from there.
  await page.keyboard.press('Tab')
  expect(await page.evaluate(() => document.activeElement?.closest('#card-status') === null)).toBe(true)

  // A criterion, added and edited by keyboard.
  await tabTo(page, page.getByLabel('New criterion'))
  await page.keyboard.type('By keyboard')
  await page.keyboard.press('Tab')
  await expect(page.getByRole('button', { name: 'Add criterion' })).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(status(page).last()).toHaveText('AC1 added.')
  await expect(status(page).last()).toBeFocused()

  const summary = criterion(page, 1).locator('summary').filter({ hasText: 'Remove AC1' })
  await tabTo(page, summary)
  await page.keyboard.press('Enter')
  await page.keyboard.press('Tab')
  await expect(criterion(page, 1).getByRole('button', { name: 'Yes, remove AC1' })).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(page.locator('#criteria-status')).toBeFocused()
  await expect(status(page)).toHaveText('AC1 is not on this card.')
})

test('the card page and the edit form never scroll sideways, with long unbroken texts and twenty criteria, at 390, 768 and 1280', async ({ page }) => {
  const id = runId()
  await signedIn(page)
  const slug = await newProject(page, `E2E Card Widths ${id}`)
  const unbroken = `x${'0123456789'.repeat(40)}`
  const long = Array.from({ length: 40 }, (_, i) => `Line ${i + 1} of a long text ${unbroken.slice(0, 60)}`).join('\n')
  await seedCards(slug, [
    {
      title: `A title that is very long ${unbroken.slice(0, 120)}`,
      stage: 'refining',
      priority: 'high',
      touchesUi: true,
      blockedReason: `Blocked ${unbroken}`,
      texts: { problem: long, technicalApproach: unbroken, testPlan: long, qaPlan: unbroken, releaseNotes: long, designNotes: unbroken },
      criteria: Array.from({ length: 20 }, (_, i) => `Criterion ${i + 1} ${unbroken}`),
    },
  ])
  for (const width of [390, 768, 1280]) {
    await page.setViewportSize({ width, height: 900 })
    await page.goto(`/projects/${slug}/cards/1`)
    await expect(page.getByRole('heading', { name: /A title that is very long/, level: 2 })).toBeVisible()
    await expect(page.locator('[data-criterion]')).toHaveCount(20)
    expect(await noSidewaysScroll(page), `card page at ${width}`).toBeLessThanOrEqual(0)
    // Open the heaviest control state too: every criterion's edit panel.
    for (const summary of await criteriaSection(page).locator('summary').filter({ hasText: /^Edit AC/ }).all()) await summary.click()
    expect(await noSidewaysScroll(page), `card page with panels open at ${width}`).toBeLessThanOrEqual(0)
    await page.goto(`/projects/${slug}/cards/1/edit`)
    await expect(page.getByRole('heading', { name: 'Edit card #1', level: 2 })).toBeVisible()
    expect(await noSidewaysScroll(page), `edit form at ${width}`).toBeLessThanOrEqual(0)
  }

  // Wide: the status and the checklist sit beside the content; narrow: one column, checklist before the texts.
  await page.setViewportSize({ width: 1280, height: 900 })
  await page.goto(`/projects/${slug}/cards/1`)
  const side = await page.locator('.ao-cardaside').boundingBox()
  const main = await page.locator('.ao-cardmain').boundingBox()
  expect(side!.x).toBeGreaterThan(main!.x + main!.width - 1)
  // The texts keep a comfortable line: 42rem at the most.
  const prose = await page.locator('.ao-md').first().boundingBox()
  expect(prose!.width).toBeLessThanOrEqual(42 * 16 + 1)
  await page.setViewportSize({ width: 390, height: 900 })
  const side2 = await page.locator('.ao-cardaside').boundingBox()
  const main2 = await page.locator('.ao-cardmain').boundingBox()
  expect(side2!.y).toBeLessThan(main2!.y)
  expect(Math.abs(side2!.x - main2!.x)).toBeLessThan(2)
})

test('a card with a project that went away meanwhile shows the styled not-found page, without JavaScript', async ({ page, browser }) => {
  const id = runId()
  await signedIn(page)
  const slug = await newProject(page, `E2E Gone Project ${id}`)
  await seedCards(slug, [{ title: `Soon gone ${id}`, criteria: ['One', 'Two'] }])
  const context = await browser.newContext({ javaScriptEnabled: false, storageState: await page.context().storageState() })
  context.setDefaultTimeout(10_000)
  context.setDefaultNavigationTimeout(10_000)
  try {
    const plain = await context.newPage()
    const editing = await context.newPage()
    const removing = await context.newPage()
    await plain.goto(`/projects/${slug}/cards/1`)
    await plain.getByLabel('New criterion').fill('Posted after the project is gone')
    await editing.goto(`/projects/${slug}/cards/1`)
    await editing.locator('#criterion-1 summary').filter({ hasText: 'Edit AC1' }).click()
    await editing.locator('#criterion-1').getByLabel('Text of AC1').fill('Edited after the project is gone')
    await removing.goto(`/projects/${slug}/cards/1`)
    await removing.locator('#criterion-2 summary').filter({ hasText: 'Remove AC2' }).click()
    // Archive the project behind the page's back, then post each: add, edit and remove all end on the not-found page,
    // not on "Could not find AC1 on this card".
    await archiveProjectElsewhere(slug)
    await editing.locator('#criterion-1').getByRole('button', { name: 'Save AC1' }).click()
    await expect(editing.getByRole('heading', { name: 'Page not found' })).toBeVisible()
    await removing.locator('#criterion-2').getByRole('button', { name: 'Yes, remove AC2' }).click()
    await expect(removing.getByRole('heading', { name: 'Page not found' })).toBeVisible()
    await plain.getByRole('button', { name: 'Add criterion' }).click()
    await expect(plain.getByRole('heading', { name: 'Page not found' })).toBeVisible()
    // The page is styled: it sits on a sheet in the app's own look, with a way back.
    await expect(plain.locator('.ao-surface')).toBeVisible()
    await expect(plain.getByRole('link', { name: 'Back to projects' })).toBeVisible()
    expect(await plain.evaluate(() => getComputedStyle(document.body).backgroundColor)).not.toBe('rgba(0, 0, 0, 0)')
  } finally {
    await context.close()
  }
})

// ---------------------------------------------------------------- a refused post never lets the next Save overwrite the newer change

/** A browser context with JavaScript off, signed in as the page's owner, with short timeouts. */
async function plainContext(page: Page, browser: Browser) {
  const context = await browser.newContext({ javaScriptEnabled: false, storageState: await page.context().storageState() })
  context.setDefaultTimeout(10_000)
  context.setDefaultNavigationTimeout(10_000)
  return context
}

/** Presses a submit button with scripts on and returns once that press's own server action has answered and the page applied it (the POST with the `Next-Action` header, then the button enabled again; after a success that redirects the button is gone). */
async function pressAndWait(page: Page, button: Locator) {
  const answered = page.waitForResponse((response) => response.request().method() === 'POST' && 'next-action' in response.request().headers())
  await button.click()
  await answered
  await expect(button)
    .toBeEnabled()
    .catch(() => undefined)
}

/** The same without scripts: the post is a navigation, so wait for the page it answers with. */
async function pressPlain(page: Page, button: Locator) {
  await Promise.all([page.waitForNavigation({ waitUntil: 'load' }), button.click()])
}

test('without JavaScript a second Save after a stale refusal is refused again, and the other change stays', async ({ page, browser }) => {
  const id = runId()
  await signedIn(page)
  const slug = await newProject(page, `E2E Stale NoJS ${id}`)
  await seedCards(slug, [{ title: `Original ${id}` }])
  const context = await plainContext(page, browser)
  try {
    const plain = await context.newPage()
    await plain.goto(`/projects/${slug}/cards/1/edit`)
    await editCardElsewhere(slug, 1, { title: `Other tab ${id}` })
    await field(plain, 'Title').fill(`Mine ${id}`)
    await pressPlain(plain, plain.getByRole('button', { name: 'Save changes' }))
    await expect(alertOf(plain)).toContainText('This card changed since you opened it.')
    // The form shows what was typed and still carries the version it was typed against, not the card's current one.
    await expect(field(plain, 'Title')).toHaveValue(`Mine ${id}`)
    await expect(plain.locator('input[name="version"]')).toHaveValue('1')

    // Pressing Save again, changing nothing, is refused again (the answer of THAT press, not the one already on the page); nothing is written.
    await pressPlain(plain, plain.getByRole('button', { name: 'Save changes' }))
    await expect(plain).toHaveURL(new RegExp(`/cards/1/edit$`))
    await expect(plain.locator('[role="status"]:not([data-ui-sdk-announcer])')).toHaveCount(0)
    await expect(alertOf(plain)).toContainText('This card changed since you opened it.')
    await expect(field(plain, 'Title')).toHaveValue(`Mine ${id}`)
    expect(await cardRow(slug, 1)).toMatchObject({ title: `Other tab ${id}`, version: 2 })
  } finally {
    await context.close()
  }
})

test('without JavaScript a second Save of a criterion after a stale refusal is refused again, and the other change stays', async ({ page, browser }) => {
  const id = runId()
  await signedIn(page)
  const slug = await newProject(page, `E2E Stale Crit NoJS ${id}`)
  await seedCards(slug, [{ title: `Original ${id}`, criteria: ['AC1 original'] }])
  const context = await plainContext(page, browser)
  try {
    const plain = await context.newPage()
    await plain.goto(`/projects/${slug}/cards/1`)
    await plain.locator('#criterion-1 summary').filter({ hasText: 'Edit AC1' }).click()
    await editCardElsewhere(slug, 1, { criterion: { number: 1, text: 'AC1 changed elsewhere' } })
    await plain.locator('#criterion-1').getByLabel('Text of AC1').fill('AC1 mine')
    await pressPlain(plain, plain.locator('#criterion-1').getByRole('button', { name: 'Save AC1' }))
    const panel = plain.locator('#criterion-1')
    await expect(panel.locator('[role="alert"]')).toContainText('This card changed since you opened it.')
    await expect(panel.getByLabel('Text of AC1')).toHaveValue('AC1 mine')
    await expect(panel.locator('input[name="version"]').first()).toHaveValue('1')

    await pressPlain(plain, panel.getByRole('button', { name: 'Save AC1' }))
    await expect(panel.locator('[role="status"]')).toHaveCount(0)
    await expect(panel.locator('[role="alert"]')).toContainText('This card changed since you opened it.')
    await expect(panel.getByLabel('Text of AC1')).toHaveValue('AC1 mine')
    expect(await cardRow(slug, 1, 1)).toMatchObject({ criterion: 'AC1 changed elsewhere', version: 2 })
  } finally {
    await context.close()
  }
})

test('without JavaScript a validation refusal followed by a corrected Save succeeds', async ({ page, browser }) => {
  const id = runId()
  await signedIn(page)
  const slug = await newProject(page, `E2E Retry NoJS ${id}`)
  await seedCards(slug, [{ title: `Original ${id}` }])
  const context = await plainContext(page, browser)
  try {
    const plain = await context.newPage()
    await plain.goto(`/projects/${slug}/cards/1/edit`)
    await field(plain, 'Title').fill('   ')
    await plain.getByRole('button', { name: 'Save changes' }).click()
    await expect(plain.getByText('Enter a title')).toBeVisible()
    await field(plain, 'Title').fill(`Corrected ${id}`)
    await plain.getByRole('button', { name: 'Save changes' }).click()
    await expect(plain).toHaveURL(new RegExp(`/cards/1\\?saved=2#card-status$`))
    expect(await cardRow(slug, 1)).toMatchObject({ title: `Corrected ${id}`, version: 2 })
    // And a second, ordinary save of the same form still works.
    await plain.getByRole('link', { name: 'Edit card #1' }).click()
    await field(plain, 'Title').fill(`Again ${id}`)
    await plain.getByRole('button', { name: 'Save changes' }).click()
    await expect(plain).toHaveURL(new RegExp(`/cards/1\\?saved=3#card-status$`))
    expect(await cardRow(slug, 1)).toMatchObject({ title: `Again ${id}`, version: 3 })
  } finally {
    await context.close()
  }
})

test('with JavaScript the stale refusal repeats on a second Save, and the other change stays', async ({ page }) => {
  const id = runId()
  await signedIn(page)
  const slug = await newProject(page, `E2E Stale Twice ${id}`)
  await seedCards(slug, [{ title: `Original ${id}` }])
  await page.goto(`/projects/${slug}/cards/1/edit`)
  await editCardElsewhere(slug, 1, { title: `Other tab ${id}` })
  await field(page, 'Title').fill(`Mine ${id}`)
  for (let press = 1; press <= 3; press++) {
    await pressAndWait(page, page.getByRole('button', { name: 'Save changes' }))
    // In this order: no redirect or success, the stale alert, the typed value, and only then the database.
    await expect(page, `press ${press}: still on the edit page`).toHaveURL(new RegExp(`/cards/1/edit$`))
    await expect(page.locator('[role="status"]:not([data-ui-sdk-announcer])'), `press ${press}: no success status`).toHaveCount(0)
    await expect(alertOf(page), `press ${press}: stale alert`).toContainText('This card changed since you opened it.')
    await expect(field(page, 'Title'), `press ${press}: typed value`).toHaveValue(`Mine ${id}`)
    expect(await cardRow(slug, 1), `press ${press}: database`).toMatchObject({ title: `Other tab ${id}`, version: 2 })
  }
})

test('at 390 the stand-alone links are at least 24px high, and an open criterion panel spans the whole row', async ({ page }) => {
  const id = runId()
  await page.setViewportSize({ width: 390, height: 900 })
  await signedIn(page)
  const slug = await newProject(page, `E2E Targets ${id}`)
  await seedCards(slug, [{ title: `Targets ${id}`, criteria: ['A two-line criterion that is long enough to wrap on a phone. '.repeat(3)] }])
  await page.goto(`/projects/${slug}/cards/1`)
  const back = page.getByRole('link', { name: 'Back to the board' })
  expect((await back.boundingBox())!.height).toBeGreaterThanOrEqual(24)
  await criterion(page, 1).locator('summary').filter({ hasText: 'Edit AC1' }).click()
  const row = (await criterion(page, 1).boundingBox())!
  const panel = (await criterion(page, 1).locator('details[open]').boundingBox())!
  // The panel leaves the ID column: it starts at the row's edge and ends at the row's other edge.
  expect(Math.abs(panel.x - row.x)).toBeLessThan(2)
  expect(Math.abs(panel.x + panel.width - (row.x + row.width))).toBeLessThan(2)
  expect(await noSidewaysScroll(page)).toBeLessThanOrEqual(0)
  await page.goto(`/projects/${slug}/cards/1/edit`)
  expect((await page.getByRole('link', { name: 'Cancel' }).boundingBox())!.height).toBeGreaterThanOrEqual(24)
  expect((await page.getByRole('link', { name: /Back to card #1/ }).boundingBox())!.height).toBeGreaterThanOrEqual(24)
})
