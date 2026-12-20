import { expect, test as base, type Locator, type Page } from '@playwright/test'
import { archiveStages, cardState, changeCardElsewhere, seedCards } from './support/cards.ts'
import { E2E_ORIGIN } from './support/local-stack.ts'
import { createPerson } from './support/non-owner.ts'
import { runId, signInAsOwner, signInWith } from './support/session.ts'

// Browser tests for the board screen (specs/features/cards.md, "The board screen"). Nothing resets the database
// between runs, so every project and card title carries an id made for this run. Cards are made
// through the New card form when the test is about making them, and with plain SQL (support/cards.ts)
// when it only needs a board to look at.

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

// Several of these make a project and a handful of cards through the screens, one round trip each.
test.beforeEach(() => {
  test.slow()
})

async function signedIn(page: Page) {
  await page.goto('/projects')
  await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible()
  await signInAsOwner(page)
  await expect(page.getByRole('button', { name: 'Sign out' })).toBeVisible()
}

/** Creates a project and returns its slug. */
async function newProject(page: Page, name: string): Promise<string> {
  await page.goto('/projects/new')
  await page.getByLabel('Name').fill(name)
  await page.getByRole('button', { name: 'Create project' }).click()
  await expect(page.getByRole('heading', { name, level: 1 })).toBeVisible()
  return new URL(page.url()).pathname.split('/')[2] ?? ''
}

const board = (page: Page) => page.getByRole('region', { name: 'Board columns' })
const column = (page: Page, stage: string) =>
  board(page).getByRole('listitem').filter({ has: page.getByRole('heading', { level: 3, name: stage, exact: true }) })
// Not the announcer UI SDK keeps in the page for its own components, which is also a status.
const status = (page: Page) => page.locator('[role="status"]:not([data-ui-sdk-announcer])')
const card = (page: Page, number: number) => page.locator(`#card-${number}`)
const noSidewaysScroll = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)

/** Fills the New card form and submits it. */
async function fillNewCard(page: Page, v: { title: string; type: string; priority?: string }) {
  await page.getByLabel('Title').fill(v.title)
  await page.getByLabel('Type', { exact: true }).selectOption({ label: v.type })
  if (v.priority) await page.getByLabel('Priority (optional)').selectOption({ label: v.priority })
  await page.getByRole('button', { name: 'Create card' }).click()
}

/** Opens the New card form from the board, the way a person gets there. */
async function openNewCard(page: Page, slug: string) {
  await page.goto(`/projects/${slug}/board`)
  await page.getByRole('link', { name: 'New card' }).click()
  await expect(page).toHaveURL(new RegExp(`/projects/${slug}/cards/new$`))
  await expect(page.getByRole('heading', { name: 'New card', level: 2 })).toBeVisible()
}

async function createCard(page: Page, slug: string, v: { title: string; type?: string; priority?: string }) {
  await openNewCard(page, slug)
  await fillNewCard(page, { type: 'Feature', ...v })
  await expect(page).toHaveURL(new RegExp(`/projects/${slug}/board\\?card=\\d+$`))
}

/** Opens a card's Move control, picks a stage and presses the button. */
async function moveCard(page: Page, number: number, stage: string) {
  const target = card(page, number)
  await target.locator('summary').click()
  await target.getByLabel(`Move to stage, card #${number}`).selectOption({ label: stage })
  await target.getByRole('button', { name: `Move card #${number}` }).click()
}

test('creating a card puts it in Backlog with its number, says so, and leaves focus on the card', async ({ page }) => {
  const id = runId()
  await signedIn(page)
  const slug = await newProject(page, `E2E Board ${id}`)

  // The Board tab is between Overview and Members.
  await page.goto(`/projects/${slug}`)
  const tabs = page.getByRole('navigation', { name: 'Project sections' }).getByRole('link')
  await expect(tabs).toHaveText(['Overview', 'Board', 'Members'])
  await tabs.nth(1).click()
  await expect(page).toHaveURL(new RegExp(`/projects/${slug}/board$`))
  await expect(page.getByRole('link', { name: 'Board', exact: true })).toHaveAttribute('aria-current', 'page')

  // An empty board says how to start, and still shows every column.
  await expect(page.getByRole('heading', { name: 'No cards yet' })).toBeVisible()
  await expect(page.getByText('Choose New card to add the first one')).toBeVisible()
  await expect(board(page).getByRole('heading', { level: 3 })).toHaveText([
    'Backlog',
    'Refining',
    'Awaiting approval',
    'Ready',
    'In development',
    'In review',
    'QA on PRE',
    'Done',
  ])
  // The one panel says it; the eight columns do not repeat it.
  await expect(board(page).getByText('No cards', { exact: true })).toHaveCount(0)

  const title = `First card ${id}`
  await page.getByRole('link', { name: 'New card' }).click()
  // The Board tab stays current on the form.
  await expect(page.getByRole('link', { name: 'Board', exact: true })).toHaveAttribute('aria-current', 'page')
  await fillNewCard(page, { title, type: 'Bug', priority: 'High' })

  await expect(page).toHaveURL(new RegExp(`/projects/${slug}/board\\?card=1$`))
  await expect(status(page)).toHaveText('Card #1 is in Backlog.')
  const created = column(page, 'Backlog').locator('#card-1')
  await expect(created).toBeVisible()
  await expect(created).toContainText('#1')
  await expect(created).toContainText('Bug')
  await expect(created).toContainText('High priority')
  await expect(created).toContainText(title)
  await expect(created.getByText(/of \d+ ready/)).toBeVisible()
  await expect(created).toHaveAttribute('data-target', 'true')
  // Focus is on the card (the form's button is gone), never dropped at the top of the document.
  await expect(created).toBeFocused()
  await expect(column(page, 'Backlog').getByText('No cards')).toHaveCount(0)
  await expect(page.getByText('1 card in 8 stages')).toBeVisible()

  // Reloading keeps the sentence true and the card where it is.
  await page.reload()
  await expect(status(page)).toHaveText('Card #1 is in Backlog.')
})

test('a card is moved to Refining and back, and each result says where the card is now', async ({ page }) => {
  const id = runId()
  await signedIn(page)
  const slug = await newProject(page, `E2E Move ${id}`)
  await createCard(page, slug, { title: `Mover ${id}` })

  await moveCard(page, 1, 'Refining')
  await expect(page).toHaveURL(new RegExp(`/projects/${slug}/board\\?card=1$`))
  await expect(status(page)).toHaveText('Card #1 is in Refining.')
  await expect(column(page, 'Refining').locator('#card-1')).toBeVisible()
  await expect(column(page, 'Backlog').locator('#card-1')).toHaveCount(0)
  await expect(card(page, 1)).toBeFocused()
  await expect(column(page, 'Refining')).toContainText('1 of 3')
  await expect(column(page, 'Refining').getByText('At limit')).toHaveCount(0)

  // A move back is free and offered; Ready is not offered by hand.
  const refining = card(page, 1)
  await refining.locator('summary').click()
  const options = await refining.getByLabel('Move to stage, card #1').locator('option').allTextContents()
  expect(options).toEqual(['Choose a stage', 'Backlog', 'Awaiting approval'])
  await refining.getByLabel('Move to stage, card #1').selectOption({ label: 'Backlog' })
  await refining.getByRole('button', { name: 'Move card #1' }).click()
  await expect(status(page)).toHaveText('Card #1 is in Backlog.')
  await expect(column(page, 'Backlog').locator('#card-1')).toBeVisible()
  await expect(card(page, 1)).toBeFocused()
})

test('nothing is submitted when a stage is only chosen, and a card that is not ready cannot be sent for approval', async ({ page }) => {
  const id = runId()
  await signedIn(page)
  const slug = await newProject(page, `E2E Choose ${id}`)
  await createCard(page, slug, { title: `Chooser ${id}` })
  await moveCard(page, 1, 'Refining')
  await expect(status(page)).toHaveText('Card #1 is in Refining.')

  const target = card(page, 1)
  await target.locator('summary').click()
  await target.getByLabel('Move to stage, card #1').selectOption({ label: 'Awaiting approval' })
  // Choosing is not moving.
  await page.waitForTimeout(400)
  await expect(page).toHaveURL(new RegExp(`/projects/${slug}/board\\?card=1$`))
  await expect(column(page, 'Refining').locator('#card-1')).toBeVisible()

  await target.getByRole('button', { name: 'Move card #1' }).click()
  const refusal = target.getByRole('alert')
  await expect(refusal).toContainText('This card is not ready for approval. Still missing: Problem')
  await expect(refusal).toBeFocused()
  // The control is still open and the choice is kept; the card did not move.
  await expect(target.locator('details')).toHaveAttribute('open', '')
  await expect(target.getByLabel('Move to stage, card #1')).toHaveValue('awaiting-approval')
  await expect(column(page, 'Refining').locator('#card-1')).toBeVisible()
})

test('Refining at its limit refuses the next pull with the sentence, keeps the control open, and takes it after a move back', async ({ page }) => {
  const id = runId()
  await signedIn(page)
  const slug = await newProject(page, `E2E Limit ${id}`)
  for (const n of [1, 2, 3, 4]) await createCard(page, slug, { title: `Limit card ${n} ${id}` })
  for (const n of [1, 2, 3]) {
    await moveCard(page, n, 'Refining')
    await expect(status(page)).toHaveText(`Card #${n} is in Refining.`)
  }
  // At the limit: said in words and with a mark, not only a colour.
  const refining = column(page, 'Refining')
  await expect(refining).toContainText('3 of 3')
  await expect(refining.getByText('At limit')).toBeVisible()
  await expect(refining.getByText('Cards: 3 of 3 allowed')).toBeAttached()

  await moveCard(page, 4, 'Refining')
  const refusal = card(page, 4).getByRole('alert')
  await expect(refusal).toHaveText('Refining holds 3 cards and its limit is 3. Move one on or back before pulling in another.')
  await expect(refusal).toBeFocused()
  await expect(card(page, 4).locator('details')).toHaveAttribute('open', '')
  await expect(card(page, 4).getByLabel('Move to stage, card #4')).toHaveValue('refining')
  await expect(column(page, 'Backlog').locator('#card-4')).toBeVisible()

  // Move one back, then the pull works.
  await moveCard(page, 3, 'Backlog')
  await expect(status(page)).toHaveText('Card #3 is in Backlog.')
  // The old refusal is gone: it described a board that has changed.
  await expect(card(page, 4).getByRole('alert')).toHaveCount(0)
  await expect(column(page, 'Refining')).toContainText('2 of 3')
  await moveCard(page, 4, 'Refining')
  await expect(status(page)).toHaveText('Card #4 is in Refining.')
  await expect(column(page, 'Refining').locator('#card-4')).toBeVisible()
})

test('Refining over its limit reads and looks different from one under it', async ({ page }) => {
  const id = runId()
  await signedIn(page)
  const slug = await newProject(page, `E2E Over ${id}`)
  await seedCards(slug, [1, 2, 3, 4].map((n) => ({ title: `Over ${n} ${id}`, stage: 'refining' })))
  await page.goto(`/projects/${slug}/board`)
  const refining = column(page, 'Refining')
  await expect(refining).toContainText('4 of 3')
  await expect(refining.getByText('Over limit')).toBeVisible()
  await expect(refining.getByText('Cards: 4 of 3 allowed')).toBeAttached()
  await expect(column(page, 'Backlog').getByText('Over limit')).toHaveCount(0)
  await expect(refining).toHaveAttribute('data-limit', 'over')
})

test('a card shows its type, priority, blocked mark and checklist progress only where they belong', async ({ page }) => {
  const id = runId()
  await signedIn(page)
  const slug = await newProject(page, `E2E Card ${id}`)
  const [backlog, blocked, approved] = await seedCards(slug, [
    { title: `Plain ${id}`, type: 'chore', priority: 'low' },
    { title: `Stuck ${id}`, type: 'bug', priority: 'high', stage: 'refining', blockedReason: 'Waiting for a decision.' },
    { title: `Ready one ${id}`, type: 'content', stage: 'in-development' },
  ])
  await page.goto(`/projects/${slug}/board`)
  await expect(card(page, backlog!)).toContainText('Chore')
  await expect(card(page, backlog!)).toContainText('Low priority')
  await expect(card(page, backlog!)).toContainText('1 of 7 ready')
  await expect(card(page, backlog!).getByText('Blocked')).toHaveCount(0)
  await expect(card(page, blocked!).getByText('Blocked', { exact: true })).toBeVisible()
  await expect(card(page, blocked!)).toContainText('1 of 7 ready')
  // Past Refining the checklist is not shown, and a card with no priority says none.
  await expect(card(page, approved!)).toContainText('Content')
  await expect(card(page, approved!).getByText(/of \d+ ready/)).toHaveCount(0)
  await expect(card(page, approved!)).not.toContainText('priority')
  // The only links on the board are the card titles, each to its card page.
  await expect(board(page).getByRole('link')).toHaveCount(3)
  await expect(card(page, backlog!).getByRole('link')).toHaveAttribute('href', new RegExp(`/cards/${backlog}$`))
})

test('a made-up address cannot make the board say something false', async ({ page }) => {
  const id = runId()
  await signedIn(page)
  const slug = await newProject(page, `E2E Lies ${id}`)
  const [one, two] = await seedCards(slug, [{ title: `Old ${id}` }, { title: `In refining ${id}`, stage: 'refining' }])

  await page.goto(`/projects/${slug}/board?card=999`)
  await expect(status(page)).toHaveText('')
  await expect(page.locator('[data-target]')).toHaveCount(0)
  for (const query of ['card=abc', 'card=-1', 'card=1.5', 'card=1&card=2', 'gone=abc', 'gone=-3', 'gone=%00', 'card=%00', `card=${'9'.repeat(40)}`]) {
    await page.goto(`/projects/${slug}/board?${query}`)
    await expect(board(page)).toBeVisible()
    await expect(page.locator('[data-target]'), query).toHaveCount(0)
  }
  // A real card: the sentence says where it is, and the same sentence whatever the address claims or how the
  // person got here (a reload, a bookmark, a link typed by hand): it never says something just happened.
  await page.goto(`/projects/${slug}/board?card=${two}`)
  await expect(status(page)).toHaveText(`Card #${two} is in Refining.`)
  await expect(page.locator('.ao-callout-success')).toHaveCount(0)
  await page.goto(`/projects/${slug}/board?card=${one}&new=1`)
  await expect(status(page)).toHaveText(`Card #${one} is in Backlog.`)
  await page.reload()
  await expect(status(page)).toHaveText(`Card #${one} is in Backlog.`)
  // A card that is not on the board is not named as moved either.
  // `gone` says a card is archived only when it is: a number that does not exist, one that is on the board and
  // malformed or repeated values show nothing; an archived card of this project shows the fact.
  const alert = page.locator('main').getByRole('alert')
  for (const query of [`gone=${one}`, 'gone=999', 'gone=abc', 'gone=-3', `gone=${one}&gone=999`, 'gone=%00']) {
    await page.goto(`/projects/${slug}/board?${query}`)
    await expect(board(page)).toBeVisible()
    await expect(alert, query).toHaveCount(0)
  }
  const [old] = await seedCards(slug, [{ title: `Archived ${id}` }])
  await changeCardElsewhere(slug, old!, { archive: true })
  await page.goto(`/projects/${slug}/board?gone=${old}`)
  await expect(alert).toHaveText(`Card #${old} is archived, so it is not on this board and can't be moved.`)
  await expect(alert).toBeFocused()
  // A number that is no card of this project says nothing.
  await page.goto(`/projects/${slug}/board?gone=${old! + 50}`)
  await expect(alert).toHaveCount(0)
})

test('the New card form shows field errors and keeps what was typed, then creates the card', async ({ page }) => {
  const id = runId()
  await signedIn(page)
  const slug = await newProject(page, `E2E Form ${id}`)
  await page.goto(`/projects/${slug}/cards/new`)

  // Native validation is skipped so the server's own answers are shown.
  await page.getByRole('button', { name: 'Create card' }).evaluate((button) => ((button.closest('form') as HTMLFormElement).noValidate = true))
  await page.getByRole('button', { name: 'Create card' }).click()
  const title = page.getByLabel('Title')
  await expect(title).toHaveAttribute('aria-invalid', 'true')
  await expect(title).toBeFocused()
  await expect(title).toHaveAccessibleDescription(/Enter a title/)
  await expect(page.getByLabel('Type', { exact: true })).toHaveAttribute('aria-invalid', 'true')
  await expect(page.getByLabel('Type', { exact: true })).toHaveAccessibleDescription(/Choose a type/)

  // Editing a field dismisses what was said about it; the rest is kept.
  await page.getByLabel('Priority (optional)').selectOption({ label: 'Medium' })
  await title.fill(`  Typed ${id}  `)
  await expect(title).not.toHaveAttribute('aria-invalid', 'true')
  await page.getByLabel('Title').fill('   ')
  await page.getByLabel('Type', { exact: true }).selectOption({ label: 'Chore' })
  await page.getByRole('button', { name: 'Create card' }).click()
  await expect(page.getByLabel('Title')).toHaveAttribute('aria-invalid', 'true')
  await expect(page.getByLabel('Title')).toHaveAccessibleDescription(/Enter a title/)
  await expect(page.getByLabel('Title')).toHaveValue('   ')
  await expect(page.getByLabel('Priority (optional)')).toHaveValue('medium')
  await expect(page.getByLabel('Type', { exact: true })).toHaveValue('chore')

  await page.getByLabel('Title').fill(`Typed ${id}`)
  await page.getByRole('button', { name: 'Create card' }).click()
  await expect(status(page)).toHaveText('Card #1 is in Backlog.')
  await expect(card(page, 1)).toContainText('Chore')
  await expect(card(page, 1)).toContainText('Medium priority')
})

test('cancelling the New card form goes back to the board', async ({ page }) => {
  const id = runId()
  await signedIn(page)
  const slug = await newProject(page, `E2E Cancel ${id}`)
  await page.goto(`/projects/${slug}/cards/new`)
  await page.getByRole('link', { name: 'Cancel' }).click()
  await expect(page).toHaveURL(new RegExp(`/projects/${slug}/board$`))
})

test('a project with no Backlog stage refuses a new card in a sentence, and one with no stages explains itself', async ({ page }) => {
  const id = runId()
  await signedIn(page)
  const slug = await newProject(page, `E2E No Stage ${id}`)
  await archiveStages(slug, ['backlog'])
  await page.goto(`/projects/${slug}/cards/new`)
  await fillNewCard(page, { title: `Nowhere ${id}`, type: 'Feature' })
  await expect(page.getByRole('alert').filter({ hasText: "This project has no Backlog stage, so a card can't be created." })).toBeFocused()
  await expect(page.getByLabel('Title')).toHaveValue(`Nowhere ${id}`)
  await expect(page).toHaveURL(new RegExp(`/projects/${slug}/cards/new$`))

  await archiveStages(slug)
  await page.goto(`/projects/${slug}/board`)
  await expect(page.getByRole('heading', { name: 'This project has no stages yet' })).toBeVisible()
  await expect(page.getByText('Nothing you did caused it.')).toBeVisible()
  await expect(page.getByRole('link', { name: 'New card' })).toHaveCount(0)
  await expect(board(page)).toHaveCount(0)
})

test('the whole path works without JavaScript: create, move, a refusal, and the sentences after each', async ({ page, browser }) => {
  const id = runId()
  await signedIn(page)
  const slug = await newProject(page, `E2E No JS Board ${id}`)
  const context = await browser.newContext({ javaScriptEnabled: false, storageState: await page.context().storageState() })
  // A page that never finishes (a broken action identity makes the server render retry forever) must fail
  // in seconds, not hold the run until the test's own timeout and its cleanup.
  context.setDefaultTimeout(10_000)
  context.setDefaultNavigationTimeout(10_000)
  try {
    const plain = await context.newPage()
    await plain.goto(`/projects/${slug}/board`)
    await plain.getByRole('link', { name: 'New card' }).click()
    await fillNewCard(plain, { title: `Plain ${id}`, type: 'Feature' })

    await expect(plain).toHaveURL(new RegExp(`/projects/${slug}/board\\?card=1$`))
    await expect(status(plain)).toHaveText('Card #1 is in Backlog.')
    await expect(column(plain, 'Backlog').locator('#card-1')).toHaveAttribute('data-target', 'true')

    await moveCard(plain, 1, 'Refining')
    await expect(plain).toHaveURL(new RegExp(`/projects/${slug}/board\\?card=1$`))
    await expect(status(plain)).toHaveText('Card #1 is in Refining.')
    await expect(column(plain, 'Refining').locator('#card-1')).toBeVisible()

    // Fill Refining to its limit with SQL, make a second Backlog card, and try to pull it in.
    await seedCards(slug, [
      { title: `R2 ${id}`, stage: 'refining' },
      { title: `R3 ${id}`, stage: 'refining' },
      { title: `Waiting ${id}` },
    ])
    await plain.goto(`/projects/${slug}/board`)
    await moveCard(plain, 4, 'Refining')
    const refusal = card(plain, 4).getByRole('alert')
    await expect(refusal).toHaveText('Refining holds 3 cards and its limit is 3. Move one on or back before pulling in another.')
    await expect(card(plain, 4).locator('details')).toHaveAttribute('open', '')
    await expect(card(plain, 4).getByLabel('Move to stage, card #4')).toHaveValue('refining')
  } finally {
    await context.close()
  }
})

test('the Move control works by keyboard alone, and focus lands on the card afterwards', async ({ page }) => {
  const id = runId()
  await signedIn(page)
  const slug = await newProject(page, `E2E Keys ${id}`)
  await seedCards(slug, [{ title: `Keyboard ${id}` }])
  await page.goto(`/projects/${slug}/board`)

  const summary = card(page, 1).locator('summary')
  const tabUntil = async (target: Locator) => {
    for (let i = 0; i < 60; i++) {
      await page.keyboard.press('Tab')
      if (await target.evaluate((element) => element === document.activeElement)) return
    }
    throw new Error('the keyboard never reached the element')
  }
  await page.locator('body').click({ position: { x: 1, y: 1 } })
  await tabUntil(summary)
  await expect(summary).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(card(page, 1).locator('details')).toHaveAttribute('open', '')

  // The only stage this card can go to is Refining, so it is chosen already: Tab goes select, button.
  await page.keyboard.press('Tab')
  const select = card(page, 1).getByLabel('Move to stage, card #1')
  await expect(select).toBeFocused()
  await expect(select).toHaveValue('refining')
  await page.keyboard.press('Tab')
  const button = card(page, 1).getByRole('button', { name: 'Move card #1' })
  await expect(button).toBeFocused()
  await page.keyboard.press('Enter')

  await expect(page).toHaveURL(new RegExp(`/projects/${slug}/board\\?card=1$`))
  await expect(status(page)).toHaveText('Card #1 is in Refining.')
  await expect(column(page, 'Refining').locator('#card-1')).toBeFocused()
  expect(await page.evaluate(() => document.activeElement?.tagName)).not.toBe('BODY')
  // From there the next Tab goes to that card's own title link and then its Move control, not back to the top of the page.
  await page.keyboard.press('Tab')
  await expect(card(page, 1).getByRole('link')).toBeFocused()
  await page.keyboard.press('Tab')
  await expect(card(page, 1).locator('summary')).toBeFocused()
})

test('every control on the board has an accessible name with the card number', async ({ page }) => {
  const id = runId()
  await signedIn(page)
  const slug = await newProject(page, `E2E Names ${id}`)
  await seedCards(slug, [{ title: `A ${id}` }, { title: `B ${id}` }])
  await page.goto(`/projects/${slug}/board`)
  for (const n of [1, 2]) {
    await card(page, n).locator('summary').click()
    await expect(card(page, n).locator('summary')).toHaveText(`Move card #${n} to another stage`)
    await expect(card(page, n).getByLabel(`Move to stage, card #${n}`)).toBeVisible()
    await expect(card(page, n).getByRole('button', { name: `Move card #${n}` })).toBeVisible()
  }
})

test('a member who is not the owner sees the board with no New card and no Move controls', async ({ page, browser }) => {
  const id = runId()
  await signedIn(page)
  const slug = await newProject(page, `E2E Board Read ${id}`)
  await seedCards(slug, [{ title: `Visible ${id}` }, { title: `Stuck ${id}`, stage: 'refining', blockedReason: 'Waiting.' }])
  const member = await createPerson(slug)
  const outsider = await createPerson()
  const context = await browser.newContext({ baseURL: E2E_ORIGIN })
  const context2 = await browser.newContext({ baseURL: E2E_ORIGIN })
  try {
    const asMember = await context.newPage()
    await asMember.goto('/sign-in')
    await signInWith(asMember, member.email, member.password)
    await expect(asMember.getByRole('button', { name: 'Sign out' })).toBeVisible()
    await asMember.goto(`/projects/${slug}/board`)
    await expect(asMember.getByRole('heading', { name: 'Board', level: 2 })).toBeVisible()
    await expect(card(asMember, 1)).toContainText(`Visible ${id}`)
    await expect(card(asMember, 2).getByText('Blocked', { exact: true })).toBeVisible()
    await expect(asMember.getByText('Only the owner can add or move cards.')).toBeVisible()
    await expect(asMember.getByRole('link', { name: 'New card' })).toHaveCount(0)
    await expect(asMember.locator('main summary, main select, main input, main textarea, main button')).toHaveCount(0)
    await expect(asMember.locator('form')).toHaveCount(1)
    await expect(asMember.locator('form').first()).toContainText('Sign out')

    // The form route is there but offers nothing.
    await asMember.goto(`/projects/${slug}/cards/new`)
    await expect(asMember.getByText('Only the owner can add cards.')).toBeVisible()
    await expect(asMember.locator('main input, main select, main button')).toHaveCount(0)
    await expect(asMember.getByRole('link', { name: 'Back to the board' })).toBeVisible()

    // Someone who cannot see the project gets the same not-found page for the board as for an unknown project.
    const asOutsider = await context2.newPage()
    await asOutsider.goto('/sign-in')
    await signInWith(asOutsider, outsider.email, outsider.password)
    await expect(asOutsider.getByRole('button', { name: 'Sign out' })).toBeVisible()
    for (const path of ['board', 'cards/new']) {
      const real = await asOutsider.goto(`/projects/${slug}/${path}`)
      const realText = await asOutsider.locator('main').innerText()
      const unknown = await asOutsider.goto(`/projects/no-such-project-${id}/${path}`)
      expect(real?.status()).toBe(404)
      expect(unknown?.status()).toBe(404)
      expect(realText).toBe(await asOutsider.locator('main').innerText())
      expect(realText).not.toContain(`E2E Board Read ${id}`)
    }
  } finally {
    await context.close()
    await context2.close()
    await member.remove()
    await outsider.remove()
  }
})

/**
 * What a classic scrollbar does to the width of the window. Headless Chromium hides scrollbars (`--hide-scrollbars`),
 * so a width measured with `100vw` and one measured without it come out the same and the bug cannot be seen. The
 * width tests run in a browser started without that flag, in a window short enough that the page scrolls, so a
 * real scrollbar takes room from the width.
 */
async function withClassicScrollbars(page: Page) {
  // (Not `html { overflow-y: scroll }`: with that, `100vw` is defined to leave the scrollbar out and hides the bug.)
  const room = await page.evaluate(() => window.innerWidth - document.documentElement.clientWidth)
  // Some browsers draw overlay scrollbars that take no room (headless Chromium on macOS), and then the bug cannot be seen at all:
  // measured, not guessed from the platform. Skipped there with the reason; on CI (Linux) the precondition must hold, so the
  // check cannot silently disappear from the one place that runs it.
  if (room <= 0 && !process.env.CI) test.skip(true, 'this browser draws overlay scrollbars that take no room, so the 100vw bug cannot be seen here; CI runs it')
  expect(room, 'the page has no classic scrollbar').toBeGreaterThan(0)
}

for (const width of [390, 768, 1280]) {
  test(`at ${width}px the page never scrolls sideways while the board scrolls on its own`, async ({ playwright }) => {
    const id = runId()
    // Our own browser, without the flag that hides scrollbars (see withClassicScrollbars).
    const browser = await playwright.chromium.launch({ ignoreDefaultArgs: ['--hide-scrollbars'] })
    const context = await browser.newContext({ baseURL: E2E_ORIGIN, viewport: { width, height: 560 } })
    const page = await context.newPage()
    try {
    await signedIn(page)
    const slug = await newProject(page, `E2E Wide ${id}`)
    await seedCards(slug, [
      { title: `${'Unbroken'.repeat(20)}${id}` },
      { title: `A title that goes on and on, well past what two lines of a narrow column can hold, ${id}`, stage: 'refining' },
      { title: `Done ${id}`, stage: 'done' },
    ])
    for (const path of [`/projects/${slug}/board`, `/projects/${slug}/board?card=1`, `/projects/${slug}/cards/new`]) {
      await page.goto(path)
      // With classic scrollbars, which take room from the window as they do on most desktops. The region must
      // be as wide as the room there is (100vw would be wider by the scrollbar and widen the page).
      await withClassicScrollbars(page)
      expect(await noSidewaysScroll(page), path).toBeLessThanOrEqual(0)
    }
    await page.goto(`/projects/${slug}/board`)
    await withClassicScrollbars(page)
    const region = board(page)
    const sizes = await region.evaluate((element) => ({
      scroll: element.scrollWidth,
      client: element.clientWidth,
      width: element.getBoundingClientRect().width,
      room: document.documentElement.clientWidth,
      left: element.getBoundingClientRect().left,
    }))
    // The region is as wide as the room the page has, has more inside than it shows, and the page does not.
    expect(sizes.width).toBeLessThanOrEqual(sizes.room + 0.5)
    expect(sizes.width).toBeGreaterThanOrEqual(sizes.room - 0.5)
    expect(sizes.scroll).toBeGreaterThan(sizes.client)
    expect(Math.round(sizes.left)).toBe(0)
    expect(await noSidewaysScroll(page)).toBeLessThanOrEqual(0)

    // It is reachable and scrollable with the keyboard alone, and has a name.
    await expect(region).toHaveAttribute('tabindex', '0')
    await region.focus()
    await expect(region).toBeFocused()
    await page.keyboard.press('ArrowRight')
    await expect.poll(() => region.evaluate((element) => element.scrollLeft)).toBeGreaterThan(0)
    expect(await noSidewaysScroll(page)).toBeLessThanOrEqual(0)
    // The last column can be reached.
    await region.evaluate((element) => (element.scrollLeft = element.scrollWidth))
    await expect(column(page, 'Done')).toBeInViewport({ ratio: 0.99 })
    expect(await noSidewaysScroll(page)).toBeLessThanOrEqual(0)

    // The long title is clamped to two lines and never wider than its card.
    const title = card(page, 1).getByRole('heading', { level: 4 })
    const box = await title.evaluate((element) => {
      const style = getComputedStyle(element)
      return { height: element.getBoundingClientRect().height, line: parseFloat(style.lineHeight), overflow: element.scrollWidth - element.clientWidth }
    })
    expect(box.height).toBeLessThanOrEqual(box.line * 2 + 1)
    expect(box.overflow).toBeLessThanOrEqual(0)
    } finally {
      await context.close()
      await browser.close()
    }
  })
}

const list = (page: Page, stage: string) => page.getByRole('group', { name: `${stage} cards` })
const scrolled = (target: Locator) => target.evaluate((element) => element.scrollTop)
const metrics = (target: Locator) => target.evaluate((element) => ({ scroll: element.scrollHeight, client: element.clientHeight, top: element.scrollTop }))

test('at a desktop size the board fills what is left of the window and the page does not scroll', async ({ page }) => {
  const id = runId()
  await page.setViewportSize({ width: 1280, height: 800 })
  await signedIn(page)
  const slug = await newProject(page, `E2E Fill ${id}`)
  await seedCards(slug, [{ title: `One ${id}` }, { title: `Two ${id}`, stage: 'refining' }])
  await page.goto(`/projects/${slug}/board`)
  await expect(board(page)).toBeVisible()
  const sizes = await page.evaluate(() => {
    const region = document.querySelector('.ao-board') as HTMLElement
    const box = region.getBoundingClientRect()
    return {
      page: document.documentElement.scrollHeight - window.innerHeight,
      bottom: box.bottom,
      height: box.height,
      view: window.innerHeight,
      sideways: region.scrollWidth - region.clientWidth,
      // the board is the one that has room to spare: its own scrollbar is the sideways one
      overflowY: getComputedStyle(region).overflowY,
    }
  })
  expect(sizes.page, 'the page scrolls vertically').toBeLessThanOrEqual(0)
  expect(sizes.height).toBeGreaterThanOrEqual(26 * 16 * 0.75)
  expect(sizes.bottom).toBeLessThanOrEqual(sizes.view)
  expect(sizes.view - sizes.bottom, 'the board stops short of the bottom of the window by only the page padding').toBeLessThan(80)
  expect(sizes.sideways).toBeGreaterThan(0)
  expect(sizes.overflowY).toBe('hidden')
})

test('a short window or a high zoom keeps the board a usable height and lets the page scroll instead', async ({ page }) => {
  const id = runId()
  await page.setViewportSize({ width: 640, height: 400 })
  await signedIn(page)
  const slug = await newProject(page, `E2E Zoom ${id}`)
  await seedCards(slug, Array.from({ length: 6 }, (_, i) => ({ title: `Zoom ${i} ${id}` })))
  await page.goto(`/projects/${slug}/board`)
  const height = await board(page).evaluate((element) => element.getBoundingClientRect().height)
  // 80% of the window at the least (a window this short cannot hold 26rem) and never the whole of it.
  expect(height).toBeGreaterThanOrEqual(400 * 0.8 - 1)
  expect(await page.evaluate(() => document.documentElement.scrollHeight - window.innerHeight)).toBeGreaterThan(0)
  // Scrolled to the board, its column heads and its own sideways scrollbar are in view together.
  await board(page).scrollIntoViewIfNeeded()
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight))
  const view = await page.evaluate(() => {
    const region = document.querySelector('.ao-board') as HTMLElement
    const head = document.querySelector('.ao-column-head') as HTMLElement
    return {
      headTop: head.getBoundingClientRect().top,
      regionBottom: region.getBoundingClientRect().bottom,
      barHeight: region.offsetHeight - region.clientHeight,
      height: window.innerHeight,
    }
  })
  expect(view.headTop).toBeGreaterThanOrEqual(0)
  expect(view.regionBottom).toBeLessThanOrEqual(view.height + 1)
})

test('each column scrolls its own cards under a head that stays put; the board only scrolls sideways', async ({ page }) => {
  const id = runId()
  await page.setViewportSize({ width: 1280, height: 800 })
  await signedIn(page)
  const slug = await newProject(page, `E2E Columns ${id}`)
  await seedCards(slug, [
    ...Array.from({ length: 30 }, (_, i) => ({ title: `Backlog ${i + 1} ${id}` })),
    ...Array.from({ length: 3 }, (_, i) => ({ title: `Dev ${i + 1} ${id}`, stage: 'in-development' })),
  ])
  await page.goto(`/projects/${slug}/board`)
  const backlog = list(page, 'Backlog')
  const dev = list(page, 'In development')
  const heads = () => page.locator('.ao-column-head').evaluateAll((all) => all.map((h) => Math.round(h.getBoundingClientRect().top)))
  const before = await heads()
  const m = await metrics(backlog)
  expect(m.scroll).toBeGreaterThan(m.client)
  expect((await metrics(dev)).scroll).toBeLessThanOrEqual((await metrics(dev)).client)

  await backlog.evaluate((element) => (element.scrollTop = element.scrollHeight))
  expect(await scrolled(backlog)).toBeGreaterThan(0)
  // The last card is in view inside its column, the other column and the board did not move, nor did any head.
  await expect(card(page, 30)).toBeInViewport()
  expect(await scrolled(dev)).toBe(0)
  expect(await heads()).toEqual(before)
  expect(await board(page).evaluate((element) => element.scrollTop)).toBe(0)
  expect(await page.evaluate(() => window.scrollY)).toBe(0)
  // The head is above the list and not over it.
  const apart = await page.evaluate(() => {
    const head = document.querySelector('[data-stage="backlog"] .ao-column-head') as HTMLElement
    const scroller = document.querySelector('[data-stage="backlog"] .ao-column-scroll') as HTMLElement
    return scroller.getBoundingClientRect().top - head.getBoundingClientRect().bottom
  })
  expect(apart).toBeGreaterThanOrEqual(-1)
  // Focus rings are not clipped: a card at the edge of its list has room around it.
  const room = await card(page, 30).evaluate((element) => {
    const scroller = element.closest('.ao-column-scroll') as HTMLElement
    return scroller.getBoundingClientRect().bottom - element.getBoundingClientRect().bottom
  })
  expect(room).toBeGreaterThanOrEqual(4)
})

test('after a move the card is in view inside its own column and no other column scrolls', async ({ page }) => {
  const id = runId()
  await page.setViewportSize({ width: 1280, height: 800 })
  await signedIn(page)
  const slug = await newProject(page, `E2E After ${id}`)
  const numbers = await seedCards(slug, [
    ...Array.from({ length: 25 }, (_, i) => ({ title: `Backlog ${i + 1} ${id}` })),
    ...Array.from({ length: 20 }, (_, i) => ({ title: `Dev ${i + 1} ${id}`, stage: 'in-development' })),
    ...Array.from({ length: 20 }, (_, i) => ({ title: `Review ${i + 1} ${id}`, stage: 'in-review' })),
  ])
  await page.goto(`/projects/${slug}/board`)
  // Scroll Backlog away from the top, as someone looking at it would have.
  await list(page, 'Backlog').evaluate((element) => (element.scrollTop = 200))
  const backlogAt = await scrolled(list(page, 'Backlog'))
  expect(backlogAt).toBeGreaterThan(0)
  const mover = numbers[numbers.length - 21]! // the last card of In development
  await list(page, 'In development').evaluate((element) => (element.scrollTop = element.scrollHeight))
  await moveCard(page, mover, 'In review')
  await expect(status(page)).toHaveText(`Card #${mover} is in In review.`)
  await expect(card(page, mover)).toBeFocused()
  // In view inside its column: its list scrolled to it, and the card is within the list's box.
  await expect(card(page, mover)).toBeInViewport()
  const inside = await card(page, mover).evaluate((element) => {
    const scroller = element.closest('.ao-column-scroll') as HTMLElement
    const a = element.getBoundingClientRect()
    const b = scroller.getBoundingClientRect()
    return a.top >= b.top - 1 && a.bottom <= b.bottom + 1
  })
  expect(inside).toBe(true)
  expect(await scrolled(list(page, 'In review'))).toBeGreaterThan(0)
  // The columns that were not involved did not move.
  expect(await scrolled(list(page, 'Backlog'))).toBe(backlogAt)
  expect(await page.evaluate(() => window.scrollY)).toBe(0)
})

test('a member who cannot manage cards can scroll a long column by keyboard, and the column has a name', async ({ page, browser }) => {
  const id = runId()
  await page.setViewportSize({ width: 1280, height: 800 })
  await signedIn(page)
  const slug = await newProject(page, `E2E Read Scroll ${id}`)
  await seedCards(slug, Array.from({ length: 30 }, (_, i) => ({ title: `Backlog ${i + 1} ${id}` })))
  const member = await createPerson(slug)
  const context = await browser.newContext({ baseURL: E2E_ORIGIN, viewport: { width: 1280, height: 800 } })
  try {
    const asMember = await context.newPage()
    await asMember.goto('/sign-in')
    await signInWith(asMember, member.email, member.password)
    await expect(asMember.getByRole('button', { name: 'Sign out' })).toBeVisible()
    await asMember.goto(`/projects/${slug}/board`)
    const backlog = list(asMember, 'Backlog')
    await expect(backlog).toHaveAttribute('tabindex', '0')
    expect((await metrics(backlog)).scroll).toBeGreaterThan((await metrics(backlog)).client)
    // Nothing inside can take focus, so the column is a stop itself: Tab reaches it, the arrows and PageDown scroll it.
    await asMember.locator('body').click({ position: { x: 1, y: 1 } })
    for (let i = 0; i < 30 && !(await backlog.evaluate((element) => element === document.activeElement)); i++) await asMember.keyboard.press('Tab')
    await expect(backlog).toBeFocused()
    await asMember.keyboard.press('PageDown')
    await expect.poll(() => scrolled(backlog)).toBeGreaterThan(0)
    await asMember.keyboard.press('End')
    await expect(card(asMember, 30)).toBeInViewport()
    expect(await asMember.evaluate(() => window.scrollY)).toBe(0)
    // A column with nothing in it is not a stop and the board region is still one.
    await expect(asMember.getByRole('group', { name: 'Done cards' })).toHaveCount(0)
    await expect(board(asMember)).toHaveAttribute('tabindex', '0')
  } finally {
    await context.close()
    await member.remove()
  }
})

test('on a touch screen a column scrolls up and down and the board scrolls sideways, without fighting', async ({ browser }) => {
  const id = runId()
  const context = await browser.newContext({ baseURL: E2E_ORIGIN, viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true })
  try {
    const page = await context.newPage()
    await signedIn(page)
    const slug = await newProject(page, `E2E Touch ${id}`)
    await seedCards(slug, Array.from({ length: 30 }, (_, i) => ({ title: `Touch ${i + 1} ${id}` })))
    await page.goto(`/projects/${slug}/board`)
    const cdp = await context.newCDPSession(page)
    // Real touch events (start, a run of moves, end), which every platform's input pipeline turns into a scroll.
    // `Input.synthesizeScrollGesture` did that on macOS and did nothing in headless Chromium on Linux (CI).
    const swipe = async (x: number, y: number, dx: number, dy: number) => {
      const steps = 16
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] })
      for (let i = 1; i <= steps; i++) {
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: x + (dx * i) / steps, y: y + (dy * i) / steps }] })
        await page.waitForTimeout(16)
      }
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
      // Let the fling that follows a swipe die down before anything is measured.
      await page.waitForTimeout(800)
    }
    const backlog = list(page, 'Backlog')
    const region = board(page)
    const box = (await backlog.boundingBox())!
    const at = { x: box.x + box.width / 2, y: box.y + 150 }

    // A vertical swipe over the cards scrolls the column, not the board and not the page.
    await swipe(at.x, at.y, 0, -400)
    await expect.poll(() => scrolled(backlog)).toBeGreaterThan(100)
    expect(await region.evaluate((element) => element.scrollLeft)).toBe(0)
    expect(await page.evaluate(() => window.scrollY)).toBe(0)

    // A sideways swipe over the same cards scrolls the board, not the column.
    const top = await scrolled(backlog)
    await swipe(at.x, at.y, -200, 0)
    await expect.poll(() => region.evaluate((element) => element.scrollLeft)).toBeGreaterThan(100)
    expect(await scrolled(backlog)).toBe(top)
  } finally {
    await context.close()
  }
})

test('a move from a stale board is refused with where the card is now, and nothing is changed', async ({ page, context }) => {
  const id = runId()
  await signedIn(page)
  const slug = await newProject(page, `E2E Stale ${id}`)
  const [n] = await seedCards(slug, [{ title: `Stale ${id}`, stage: 'awaiting-approval' }])
  await page.goto(`/projects/${slug}/board`)
  const target = card(page, n!)
  await target.locator('summary').click()
  await target.getByLabel(`Move to stage, card #${n}`).selectOption({ label: 'Backlog' })

  // Meanwhile, in another tab, the card is approved and sent on: it is in In review with its approval.
  const other = await context.newPage()
  await changeCardElsewhere(slug, n!, { stage: 'in-review', approved: true })
  await other.goto(`/projects/${slug}/board`)
  await expect(column(other, 'In review').locator(`#card-${n}`)).toBeVisible()
  await other.close()

  await target.getByRole('button', { name: `Move card #${n}` }).click()
  const refusal = target.getByRole('alert')
  await expect(refusal).toHaveText('This card is no longer in Awaiting approval. It is now in In review. Reload the board to see it.')
  await expect(refusal).toBeFocused()
  await expect(target.locator('details')).toHaveAttribute('open', '')
  await expect(target.getByLabel(`Move to stage, card #${n}`)).toHaveValue('backlog')
  // Nothing was written: still in In review, still approved.
  expect(await cardState(slug, n!)).toEqual({ stage: 'in-review', approved: true, archived: false })
  await page.reload()
  await expect(column(page, 'In review').locator(`#card-${n}`)).toBeVisible()
  await expect(column(page, 'Backlog').locator(`#card-${n}`)).toHaveCount(0)
})

test('without JavaScript a refusal for a card that was archived meanwhile is shown at board level', async ({ page, browser }) => {
  const id = runId()
  await signedIn(page)
  const slug = await newProject(page, `E2E Gone ${id}`)
  const [n] = await seedCards(slug, [{ title: `Gone ${id}` }, { title: `Stays ${id}` }])
  const context = await browser.newContext({ javaScriptEnabled: false, storageState: await page.context().storageState() })
  context.setDefaultTimeout(10_000)
  context.setDefaultNavigationTimeout(10_000)
  try {
    const plain = await context.newPage()
    await plain.goto(`/projects/${slug}/board`)
    await plain.locator(`#card-${n} summary`).click()
    await plain.locator(`#card-${n}`).getByLabel(`Move to stage, card #${n}`).selectOption({ label: 'Refining' })
    await changeCardElsewhere(slug, n!, { archive: true })
    await plain.locator(`#card-${n}`).getByRole('button', { name: `Move card #${n}` }).click()
    await expect(plain).toHaveURL(new RegExp(`/projects/${slug}/board\\?gone=${n}#board-refusal$`), { timeout: 10_000 })
    await expect(plain.locator('main').getByRole('alert')).toHaveText(`Card #${n} is archived, so it is not on this board and can't be moved.`)
    await expect(plain.locator(`#card-${n}`)).toHaveCount(0)
    await expect(plain.locator('#card-2')).toBeVisible()
  } finally {
    await context.close()
  }
})

test('with JavaScript a refusal for a card archived meanwhile takes focus', async ({ page }) => {
  const id = runId()
  await signedIn(page)
  const slug = await newProject(page, `E2E Gone JS ${id}`)
  const [n] = await seedCards(slug, [{ title: `Gone ${id}` }, { title: `Stays ${id}` }])
  await page.goto(`/projects/${slug}/board`)
  await page.locator(`#card-${n} summary`).click()
  await page.locator(`#card-${n}`).getByLabel(`Move to stage, card #${n}`).selectOption({ label: 'Refining' })
  await changeCardElsewhere(slug, n!, { archive: true })
  await page.locator(`#card-${n}`).getByRole('button', { name: `Move card #${n}` }).click()
  const alert = page.locator('main').getByRole('alert')
  await expect(alert).toHaveText(`Card #${n} is archived, so it is not on this board and can't be moved.`)
  await expect(alert).toBeFocused()
})

test('in a short window the mouse wheel over a card list scrolls the page on once the list reaches its end', async ({ page }) => {
  const id = runId()
  await page.setViewportSize({ width: 1280, height: 600 })
  await signedIn(page)
  const slug = await newProject(page, `E2E Wheel ${id}`)
  await seedCards(slug, Array.from({ length: 30 }, (_, i) => ({ title: `Wheel ${i + 1} ${id}` })))
  await page.goto(`/projects/${slug}/board`)
  const backlog = list(page, 'Backlog')
  expect(await page.evaluate(() => document.documentElement.scrollHeight - window.innerHeight), 'the page must scroll in this window').toBeGreaterThan(50)
  const box = (await backlog.boundingBox())!
  await page.mouse.move(box.x + box.width / 2, box.y + 100)
  for (let i = 0; i < 40; i++) await page.mouse.wheel(0, 200)
  // The list went to its end first, then the page took the rest: the bottom of the board is reachable.
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(50)
  const m = await metrics(backlog)
  expect(m.top + m.client).toBeGreaterThanOrEqual(m.scroll - 1)
  const bottom = await board(page).evaluate((element) => element.getBoundingClientRect().bottom)
  expect(bottom).toBeLessThanOrEqual(600 + 1)
})
