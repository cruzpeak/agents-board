import { expect, test as base, type Browser, type Locator, type Page } from '@playwright/test'
import { changeCardElsewhere, seedCards } from './support/cards.ts'
import { cardRow, changeContentElsewhere, criterionTexts, historyKinds, seedHistory, setOwnerApprover } from './support/card-actions.ts'
import { E2E_ORIGIN } from './support/local-stack.ts'
import { createPerson } from './support/non-owner.ts'
import { pressAndWait, pressPlain } from './support/press.ts'
import { runId, signInAsOwner, signInWith } from './support/session.ts'

// Browser tests for the actions on a card and its thread (specs/features/cards.md, "The card actions and the thread").
// Nothing resets the database between runs, so every project and card title carries an id made for this run, and every
// test works in a project of its own and counts only what it made. Cards come from the New card form when the test is
// about the path from Backlog on, and from plain SQL (support/cards.ts, support/card-actions.ts) when it needs a card in
// a stage no short path reaches, a long history, or a card changed behind the page's back.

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

async function createCard(page: Page, slug: string, title: string) {
  await page.goto(`/projects/${slug}/cards/new`)
  await page.getByLabel('Title').fill(title)
  await page.getByLabel('Type', { exact: true }).selectOption({ label: 'Feature' })
  await page.getByRole('button', { name: 'Create card' }).click()
  await expect(page).toHaveURL(new RegExp(`/projects/${slug}/board\\?card=\\d+$`))
}

// A refusal is an alert, a fact the page states is a status; not the announcers Next and UI SDK keep in the page.
const alertOf = (scope: Page | Locator) => scope.locator('[role="alert"]:not(#__next-route-announcer__)')
const status = (page: Page) => page.locator('[role="status"]:not([data-ui-sdk-announcer])')
const actionsOf = (page: Page) => page.getByRole('region', { name: 'Actions', exact: true })
const threadOf = (page: Page) => page.getByRole('region', { name: 'Thread', exact: true })
/** The handoff entries of the thread, oldest first: one per stage change. The thread also holds events and messages, which are not counted here. */
const handoffsOf = (page: Page) => threadOf(page).locator('li.ao-entry[data-kind="handoff"]')
const linksOf = (page: Page) => page.getByRole('region', { name: 'Links', exact: true })
const checklist = (page: Page) => page.getByRole('region', { name: 'Definition of Ready' })
const stageBadge = (page: Page, name: string) => page.locator('article > header').getByText(`Stage: ${name}`)
const field = (page: Page, label: string) => page.getByLabel(label, { exact: true })
const sideways = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)

const FULL = {
  problem: 'People cannot see what is on a card.\nThey open the board and guess.',
  technicalApproach: 'A server-rendered page.',
  testPlan: 'Browser tests.',
  qaPlan: 'Open it on a phone.',
  releaseNotes: 'Ships with the next deploy. Roll back by reverting.',
}
const READY = { priority: 'high' as const, texts: FULL, criteria: ['The page shows the actions.'] }

/** Opens a disclosure of the panel by its summary, and waits for its chevron to finish turning (140ms). */
async function open(page: Page, summary: string | RegExp) {
  const details = page.locator('details').filter({ has: page.locator('summary', { hasText: summary }) })
  await details.locator('summary').first().click()
  await expect(details.first()).toHaveJSProperty('open', true)
  await page.waitForTimeout(180)
  return details.first()
}

async function moveTo(page: Page, stageName: string) {
  const panel = actionsOf(page)
  await panel.locator('summary', { hasText: 'Move' }).click()
  await panel.getByLabel(/^Move to stage/).selectOption({ label: stageName })
  await panel.getByRole('button', { name: /^Move card/ }).click()
}

test('a card goes from Backlog to Done on its page, with the checklist, the approval, the return by an edit and the history', async ({ page }) => {
  const id = runId()
  await signedIn(page)
  const slug = await newProject(page, `E2E Actions ${id}`)
  await createCard(page, slug, `Journey ${id}`)
  await page.goto(`/projects/${slug}/cards/1`)
  await expect(stageBadge(page, 'Backlog')).toBeVisible()

  // Backlog: Move only. Pulling it into Refining comes back to the card with a sentence that states where it is, and focus there.
  await expect(actionsOf(page).getByRole('button', { name: 'Send for approval' })).toHaveCount(0)
  await moveTo(page, 'Refining')
  await expect(page).toHaveURL(new RegExp(`/projects/${slug}/cards/1\\?did=stage&v=\\d+#card-status$`))
  await expect(status(page)).toHaveText('Card #1 moved from Backlog to Refining.')
  await expect(page.locator('#card-status')).toBeFocused()
  await expect(stageBadge(page, 'Refining')).toBeVisible()

  // Refining: Send for approval is always there; with an incomplete checklist it is refused, listing what is missing, and the checklist shows the same.
  const send = actionsOf(page).getByRole('button', { name: 'Send for approval' })
  await expect(send).toBeEnabled()
  await expect(actionsOf(page).locator('select option[value="awaiting-approval"]')).toHaveCount(0)
  await send.click()
  const refusal = alertOf(actionsOf(page))
  await expect(refusal).toContainText('This card is not ready for approval. Still missing: Problem, At least one acceptance criterion, Technical approach, Test plan, QA plan, Release and rollback notes, Priority.')
  await expect(refusal.locator('p')).toBeFocused()
  await expect(checklist(page)).toContainText('0 of 7 done')
  await expect(stageBadge(page, 'Refining')).toBeVisible()
  expect((await cardRow(slug, 1)).stage).toBe('refining')

  // Complete it: the edit form, then the first criterion.
  await page.getByRole('link', { name: 'Edit card #1' }).click()
  await expect(page).toHaveURL(new RegExp(`/projects/${slug}/cards/1/edit$`))
  await field(page, 'Priority').selectOption({ label: 'High' })
  await field(page, 'Problem').fill(FULL.problem)
  await field(page, 'Technical approach').fill(FULL.technicalApproach)
  await field(page, 'Test plan').fill(FULL.testPlan)
  await field(page, 'QA plan').fill(FULL.qaPlan)
  await field(page, 'Release and rollback notes').fill(FULL.releaseNotes)
  await page.getByRole('button', { name: 'Save changes' }).click()
  await expect(page).toHaveURL(new RegExp(`/projects/${slug}/cards/1\\?saved=\\d+#card-status$`))
  await page.getByLabel('New criterion').fill('The page shows the actions that apply.')
  await page.getByRole('button', { name: 'Add criterion' }).click()
  await expect(status(page)).toHaveText('AC1 added.')
  await expect(checklist(page)).toContainText('7 of 7 done')

  // Send for approval, now allowed. The in-place "AC1 added." does not outlive the redirect: the only status is the new note.
  await actionsOf(page).getByRole('button', { name: 'Send for approval' }).click()
  await expect(status(page)).toHaveText('Card #1 moved from Refining to Awaiting approval.')
  await expect(status(page)).toHaveCount(1)
  await expect(stageBadge(page, 'Awaiting approval')).toBeVisible()
  await expect(actionsOf(page).getByRole('button', { name: 'Send for approval' })).toHaveCount(0)

  // Approve (the test owner holds the Approver role in a project they made).
  await actionsOf(page).getByRole('button', { name: 'Approve', exact: true }).click()
  await expect(status(page)).toHaveText('Card #1 was approved and moved from Awaiting approval to Ready.')
  await expect(page.locator('#card-status')).toBeFocused()
  await expect(stageBadge(page, 'Ready')).toBeVisible()
  await expect(page.getByRole('region', { name: 'Approval' })).toContainText('Approved by')
  expect(await cardRow(slug, 1)).toMatchObject({ stage: 'ready', approved: true })

  // An edit of an approved card needs the confirmation, and the card returns to Refining with its approval gone.
  await page.getByRole('link', { name: 'Edit card #1' }).click()
  await expect(page).toHaveURL(new RegExp(`/projects/${slug}/cards/1/edit$`))
  await field(page, 'Problem').fill(`${FULL.problem}\nOne more line.`)
  await page.getByLabel('Send the card back to Refining and remove its approval').check()
  await page.getByRole('button', { name: 'Save changes' }).click()
  await expect(page).toHaveURL(new RegExp(`/projects/${slug}/cards/1\\?saved=\\d+#card-status$`))
  await expect(stageBadge(page, 'Refining')).toBeVisible()
  await expect(page.getByText('The last change sent this card back to Refining from Ready and removed its approval.')).toBeVisible()
  await expect(page.getByRole('region', { name: 'Approval' })).toHaveCount(0)
  expect(await cardRow(slug, 1)).toMatchObject({ stage: 'refining', approved: false })

  // Again: send for approval, approve.
  await actionsOf(page).getByRole('button', { name: 'Send for approval' }).click()
  await expect(status(page)).toHaveText('Card #1 moved from Refining to Awaiting approval.')
  await actionsOf(page).getByRole('button', { name: 'Approve', exact: true }).click()
  await expect(stageBadge(page, 'Ready')).toBeVisible()

  // Through the rest of the board by hand.
  for (const [from, to] of [['Ready', 'In development'], ['In development', 'In review'], ['In review', 'QA on PRE'], ['QA on PRE', 'Done']] as const) {
    await moveTo(page, to)
    await expect(status(page)).toHaveText(`Card #1 moved from ${from} to ${to}.`)
    await expect(stageBadge(page, to)).toBeVisible()
  }
  expect(await cardRow(slug, 1)).toMatchObject({ stage: 'done', approved: true })

  // The thread: one handoff entry per stage change, oldest first (the newest is last), and the database agrees on what happened.
  expect(await historyKinds(slug, 1)).toEqual(['create', 'move', 'move', 'approve', 'edit_return', 'move', 'approve', 'move', 'move', 'move', 'move'])
  const rows = handoffsOf(page)
  await expect(rows).toHaveCount(11)
  await expect(rows.last()).toContainText(/Moved from QA on PRE to Done/)
  await expect(rows.nth(9)).toContainText(/Moved from In review to QA on PRE/)
  await expect(rows.nth(4)).toContainText(/Returned by an edit from Ready to Refining/)
  await expect(rows.first()).toContainText(/Created in Backlog/)
  await expect(rows.last().locator('time').first()).toHaveAttribute('datetime', /Z$/)
  await expect(rows.last().locator('.ao-actor')).toHaveAttribute('data-kind', 'human')
})

test('a move back from an approved stage says the approval was removed, and one back from Awaiting approval does not', async ({ page }) => {
  const id = runId()
  await signedIn(page)
  const slug = await newProject(page, `E2E Back ${id}`)
  await seedCards(slug, [
    { title: `Approved ${id}`, stage: 'ready', approved: true, ...READY },
    { title: `Waiting ${id}`, stage: 'awaiting-approval', ...READY },
  ])
  await page.goto(`/projects/${slug}/cards/1`)
  await moveTo(page, 'Refining')
  await expect(status(page)).toHaveText('Card #1 moved from Ready to Refining. Its approval was removed.')
  expect((await cardRow(slug, 1)).approved).toBe(false)

  await page.goto(`/projects/${slug}/cards/2`)
  await moveTo(page, 'Backlog')
  await expect(status(page)).toHaveText('Card #2 moved from Awaiting approval to Backlog.')
  await expect(status(page)).not.toContainText('approval was removed')
})

test('send back needs a reason, keeps it when refused, and the reason is in the thread as the Reason of the handoff with its line breaks', async ({ page }) => {
  const id = runId()
  await signedIn(page)
  const slug = await newProject(page, `E2E Send back ${id}`)
  await seedCards(slug, [{ title: `Waiting ${id}`, stage: 'awaiting-approval', ...READY }])
  await page.goto(`/projects/${slug}/cards/1`)
  await expect(actionsOf(page).getByRole('button', { name: 'Approve', exact: true })).toBeVisible()
  // The plain move back to Refining or Backlog stays in Move.
  await actionsOf(page).locator('summary', { hasText: 'Move' }).click()
  await expect(actionsOf(page).locator('select option[value="refining"]')).toHaveCount(1)
  await expect(actionsOf(page).locator('select option[value="backlog"]')).toHaveCount(1)

  const panel = await open(page, 'Send back')
  const reason = panel.getByLabel('Why is it sent back?')
  // A blank reason passes the browser's own check (it is not empty) and is refused by the server, at the field, which takes focus.
  await reason.fill('   ')
  await panel.getByRole('button', { name: 'Send back to Refining' }).click()
  await expect(panel).toContainText('Enter a reason')
  await expect(reason).toBeFocused()
  await expect(reason).toHaveAttribute('aria-invalid', 'true')
  await expect(reason).toHaveValue('   ')
  expect((await cardRow(slug, 1)).stage).toBe('awaiting-approval')

  const text = 'The test plan is too vague.\nName the three cases you will run.'
  await reason.fill(text)
  await panel.getByRole('button', { name: 'Send back to Refining' }).click()
  await expect(status(page)).toHaveText('Card #1 was sent back from Awaiting approval to Refining.')
  await expect(stageBadge(page, 'Refining')).toBeVisible()
  const sentBack = handoffsOf(page).last()
  await expect(sentBack).toContainText('Sent back from Awaiting approval to Refining')
  await expect(sentBack.locator('dt')).toHaveText(['Reason'])
  expect(await sentBack.locator('dd').evaluate((e) => (e as HTMLElement).innerText)).toBe(text)
  expect(await cardRow(slug, 1)).toMatchObject({ stage: 'refining', approved: false })
})

test('a stale approve is refused and nothing is approved', async ({ page }) => {
  const id = runId()
  await signedIn(page)
  const slug = await newProject(page, `E2E Stale ${id}`)
  await seedCards(slug, [{ title: `Waiting ${id}`, stage: 'awaiting-approval', ...READY }])
  await page.goto(`/projects/${slug}/cards/1`)
  const approve = actionsOf(page).getByRole('button', { name: 'Approve', exact: true })
  await expect(approve).toBeVisible()
  // Another tab or person changes the card (its version goes up; it stays in Awaiting approval).
  await changeCardElsewhere(slug, 1, { stage: 'awaiting-approval' })
  await approve.click()
  await expect(alertOf(actionsOf(page))).toContainText('This card changed since you opened it. Reload the page to see the latest version, then make your change again.')
  await expect(alertOf(actionsOf(page)).locator('p')).toBeFocused()
  expect(await cardRow(slug, 1)).toMatchObject({ stage: 'awaiting-approval', approved: false })
  // After a reload the card can be approved.
  await page.reload()
  await actionsOf(page).getByRole('button', { name: 'Approve', exact: true }).click()
  await expect(stageBadge(page, 'Ready')).toBeVisible()
})

test('a move from a stale page and one the Refining limit refuses say so on the card page', async ({ page }) => {
  const id = runId()
  await signedIn(page)
  const slug = await newProject(page, `E2E Move ${id}`)
  await seedCards(slug, [
    { title: `Pulled ${id}` },
    { title: `Stale ${id}` },
    { title: `R1 ${id}`, stage: 'refining' },
    { title: `R2 ${id}`, stage: 'refining' },
  ])
  // Stale: the page shows card 2 in Backlog, then it is moved elsewhere to Refining.
  await page.goto(`/projects/${slug}/cards/2`)
  await actionsOf(page).locator('summary', { hasText: 'Move' }).click()
  await changeCardElsewhere(slug, 2, { stage: 'refining' })
  await actionsOf(page).getByLabel(/^Move to stage/).selectOption({ label: 'Refining' })
  await actionsOf(page).getByRole('button', { name: /^Move card/ }).click()
  await expect(alertOf(actionsOf(page))).toContainText('This card is no longer in Backlog. It is now in Refining. Reload the page to see it.')
  expect((await cardRow(slug, 2)).stage).toBe('refining')

  // Refining now holds three (limit 3): pulling card 1 in is refused with the limit and the count.
  await page.goto(`/projects/${slug}/cards/1`)
  await moveTo(page, 'Refining')
  await expect(alertOf(actionsOf(page))).toContainText('Refining holds 3 cards and its limit is 3. Move one on or back before pulling in another.')
  expect((await cardRow(slug, 1)).stage).toBe('backlog')
})

test('block takes a reason, shows it on the card and the board, and unblock is one button', async ({ page }) => {
  const id = runId()
  await signedIn(page)
  const slug = await newProject(page, `E2E Block ${id}`)
  await seedCards(slug, [{ title: `Blockable ${id}`, stage: 'refining' }])
  await page.goto(`/projects/${slug}/cards/1`)
  await expect(actionsOf(page).getByRole('button', { name: 'Unblock' })).toHaveCount(0)

  const panel = await open(page, 'Block')
  const reason = panel.getByLabel('Why is it blocked?')
  await reason.fill('  ')
  await panel.getByRole('button', { name: 'Block card' }).click()
  await expect(panel).toContainText('Enter a reason')
  await expect(reason).toBeFocused()
  expect((await cardRow(slug, 1)).blocked).toBe(false)

  const text = 'Waiting for the vendor to send the API keys.\nAsked on Monday.'
  await reason.fill(text)
  await panel.getByRole('button', { name: 'Block card' }).click()
  await expect(status(page)).toHaveText('Card #1 is blocked.')
  await expect(page.locator('#card-status')).toBeFocused()
  await expect(page.locator('.ao-callout-warn')).toContainText('Waiting for the vendor to send the API keys.')
  await expect(actionsOf(page).getByRole('button', { name: 'Unblock' })).toBeVisible()
  await expect(actionsOf(page).locator('summary', { hasText: 'Block' })).toHaveCount(0)

  // The board shows the reason on one extra line, as text, with no hover.
  await page.goto(`/projects/${slug}/board`)
  const reasonLine = page.locator('#card-1 .ao-card-reason')
  await expect(reasonLine).toContainText('Waiting for the vendor to send the API keys.')
  const heights = await page.locator('#card-1').evaluate((card) => ({
    line: (card.querySelector('.ao-card-reason') as HTMLElement).getBoundingClientRect().height,
    white: getComputedStyle(card.querySelector('.ao-card-reason') as HTMLElement).whiteSpace,
  }))
  expect(heights.white).toBe('nowrap')
  expect(heights.line).toBeLessThanOrEqual(20)

  // A tampered address says nothing false: right kind, wrong version; wrong kind; repeated; not numbers.
  await page.goto(`/projects/${slug}/cards/1`)
  const version = (await cardRow(slug, 1)).version
  for (const query of [
    `did=unblocked&v=${version}`,
    `did=blocked&v=${version + 1}`,
    `did=blocked&v=${version - 1}`,
    `did=blocked&v=abc`,
    `did=blocked&v=99999999999999999999`,
    `did=blocked&did=blocked&v=${version}`,
    `did=blocked&v=${version}&v=${version}`,
    `did=archived&v=${version}`,
    `did=stage&v=${version}`,
    `did=nonsense&v=${version}`,
  ]) {
    await page.goto(`/projects/${slug}/cards/1?${query}`)
    await expect(page.getByRole('heading', { name: `Blockable ${id}`, level: 2 })).toBeVisible()
    await expect(status(page), query).toHaveCount(0)
  }
  await page.goto(`/projects/${slug}/cards/1?did=blocked&v=${version}`)
  await expect(status(page)).toHaveText('Card #1 is blocked.')

  await actionsOf(page).getByRole('button', { name: 'Unblock' }).click()
  await expect(status(page)).toHaveText('Card #1 is not blocked.')
  await expect(page.locator('.ao-callout-warn')).toHaveCount(0)
  await expect(page.locator('article > header').getByText('Blocked', { exact: true })).toHaveCount(0)
  expect((await cardRow(slug, 1)).blocked).toBe(false)
})

test('archive is two steps, leaves only Restore, and restore brings the card back where it was', async ({ page }) => {
  const id = runId()
  await signedIn(page)
  const slug = await newProject(page, `E2E Archive ${id}`)
  await seedCards(slug, [{ title: `Archivable ${id}`, stage: 'refining', ...READY }])
  await page.goto(`/projects/${slug}/cards/1`)
  const confirm = page.getByRole('button', { name: 'Yes, archive card #1' })
  // The confirming button is not on the page until the disclosure is opened.
  await expect(confirm).toBeHidden()
  const panel = await open(page, 'Archive')
  await expect(panel.getByRole('button', { name: 'Yes, archive card #1' })).toBeVisible()
  await panel.getByRole('button', { name: 'Yes, archive card #1' }).click()
  await expect(status(page)).toHaveText('Card #1 is archived.')
  await expect(page.locator('#card-status')).toBeFocused()
  await expect(page).toHaveURL(new RegExp(`/projects/${slug}/cards/1\\?did=archived&v=\\d+#card-status$`))
  expect((await cardRow(slug, 1)).archived).toBe(true)

  // Read-only: no Edit, no forms but Restore, no criteria forms, no Edit links; the links and the thread stay.
  await expect(page.getByRole('link', { name: /Edit card/ })).toHaveCount(0)
  await expect(page.locator('article').getByRole('button')).toHaveText(['Restore card'])
  await expect(page.getByText('Edit links')).toHaveCount(0)
  await expect(linksOf(page)).toBeVisible()
  await expect(threadOf(page)).toBeVisible()

  await page.getByRole('button', { name: 'Restore card' }).click()
  await expect(status(page)).toHaveText('Card #1 is on the board in Refining.')
  await expect(stageBadge(page, 'Refining')).toBeVisible()
  await expect(page.getByRole('link', { name: 'Edit card #1' })).toBeVisible()
  expect(await cardRow(slug, 1)).toMatchObject({ archived: false, stage: 'refining' })
})

test('a restore is not subject to the Refining limit', async ({ page }) => {
  const id = runId()
  await signedIn(page)
  const slug = await newProject(page, `E2E Restore ${id}`)
  await seedCards(slug, [
    { title: `Archived ${id}`, stage: 'refining', archived: true },
    { title: `R1 ${id}`, stage: 'refining' },
    { title: `R2 ${id}`, stage: 'refining' },
    { title: `R3 ${id}`, stage: 'refining' },
  ])
  await page.goto(`/projects/${slug}/cards/1`)
  await page.getByRole('button', { name: 'Restore card' }).click()
  await expect(status(page)).toHaveText('Card #1 is on the board in Refining.')
  expect((await cardRow(slug, 1)).archived).toBe(false)
})

test('links are saved without a confirmation, shown as links only when they are web addresses, and an approved card stays approved', async ({ page }) => {
  const id = runId()
  await signedIn(page)
  const slug = await newProject(page, `E2E Links ${id}`)
  await seedCards(slug, [{ title: `Linked ${id}`, stage: 'ready', approved: true, ...READY }])
  await page.goto(`/projects/${slug}/cards/1`)
  await expect(linksOf(page).getByText('Not set')).toHaveCount(4)
  await expect(page.getByText('Edit links')).toBeVisible()

  const before = await cardRow(slug, 1)
  const panel = await open(page, 'Edit links')
  await panel.getByLabel('Pull request').fill('ftp://example.test/pull/1')
  await panel.getByLabel('Commit').fill('ABC1234')
  await panel.getByLabel('Branch').fill('feature/card actions')
  await pressAndWait(page, panel.getByRole('button', { name: 'Save links' }))
  // Refused: the messages are those of input.ts, at their fields, and everything typed is kept; the first invalid field has focus.
  await expect(panel).toContainText('Enter a web address that starts with http:// or https://')
  await expect(panel).toContainText('A branch name has no spaces or line breaks')
  await expect(panel.getByLabel('Branch')).toBeFocused()
  await expect(panel.getByLabel('Pull request')).toHaveValue('ftp://example.test/pull/1')
  await expect(panel.getByLabel('Commit')).toHaveValue('ABC1234')
  expect(await cardRow(slug, 1)).toMatchObject({ branch: null, prUrl: null, version: before.version })

  await panel.getByLabel('Branch').fill('feature/m2-card-actions')
  await panel.getByLabel('Pull request').fill('https://example.test/pull/23')
  await panel.getByLabel('Staging URL').fill('https://staging.example.test/cards/1')
  await pressAndWait(page, panel.getByRole('button', { name: 'Save links' }))
  await expect(panel.locator('[role="status"]')).toHaveText('Links saved.')
  await expect(panel.locator('[role="status"]')).toBeFocused()
  // The links on the page follow, with the rel a link to another site needs; the commit is stored in lower case.
  const pr = linksOf(page).getByRole('link', { name: /example\.test\/pull\/23/ })
  await expect(pr).toHaveAttribute('href', 'https://example.test/pull/23')
  await expect(pr).toHaveAttribute('rel', 'noreferrer noopener')
  await expect(linksOf(page).getByRole('link', { name: /staging\.example\.test/ })).toHaveAttribute('rel', 'noreferrer noopener')
  await expect(linksOf(page)).toContainText('feature/m2-card-actions')
  await expect(linksOf(page)).toContainText('abc1234')
  // No confirmation was asked, and the approved card stayed in Ready, approved.
  expect(await cardRow(slug, 1)).toMatchObject({ stage: 'ready', approved: true, branch: 'feature/m2-card-actions', commitSha: 'abc1234', prUrl: 'https://example.test/pull/23' })

  // The same values again change nothing, and say so; a second save works from the new version (the form posts it).
  await pressAndWait(page, panel.getByRole('button', { name: 'Save links' }))
  await expect(panel.locator('[role="status"]')).toHaveText('Nothing changed, so nothing was saved.')
  await panel.getByLabel('Commit').fill('')
  await pressAndWait(page, panel.getByRole('button', { name: 'Save links' }))
  await expect(panel.locator('[role="status"]')).toHaveText('Links saved.')
  expect((await cardRow(slug, 1)).commitSha).toBeNull()
})

test('links of a card changed in another tab are refused as stale, keeping what was typed', async ({ page }) => {
  const id = runId()
  await signedIn(page)
  const slug = await newProject(page, `E2E Links stale ${id}`)
  await seedCards(slug, [{ title: `Linked ${id}`, stage: 'refining' }])
  await page.goto(`/projects/${slug}/cards/1`)
  const panel = await open(page, 'Edit links')
  await changeCardElsewhere(slug, 1, { stage: 'refining' })
  await panel.getByLabel('Branch').fill('feature/stale')
  await pressAndWait(page, panel.getByRole('button', { name: 'Save links' }))
  await expect(alertOf(panel)).toContainText('This card changed since you opened it.')
  await expect(alertOf(panel).getByRole('link', { name: /Open the current card in a new tab/ })).toHaveAttribute('target', '_blank')
  await expect(panel.getByLabel('Branch')).toHaveValue('feature/stale')
  expect((await cardRow(slug, 1)).branch).toBeNull()
})

/** The "AC1 saved." / "AC3 added." status of a criterion form, wherever the form is. */
const formStatus = (form: Locator) => form.locator('[role="status"]')

test('links changed elsewhere are shown, not overwritten, once this tab blocks the card and opens Edit links', async ({ page }) => {
  const id = runId()
  await signedIn(page)
  const slug = await newProject(page, `E2E Links elsewhere ${id}`)
  await seedCards(slug, [{ title: `Linked ${id}`, stage: 'refining' }])
  await page.goto(`/projects/${slug}/cards/1`)
  // Another tab sets the pull request; this tab does not know yet. It blocks the card (no version needed; the page redraws newer).
  await changeContentElsewhere(slug, 1, { prUrl: 'https://example.test/other-tab' })
  const block = await open(page, 'Block')
  await block.getByLabel('Why is it blocked?').fill('Waiting for the other tab.')
  await block.getByRole('button', { name: 'Block card' }).click()
  await expect(status(page)).toHaveText('Card #1 is blocked.')
  // Edit links, not typed in yet: it shows what is there now, and a change to one field keeps the other tab's value.
  const panel = await open(page, 'Edit links')
  await expect(panel.getByLabel('Pull request')).toHaveValue('https://example.test/other-tab')
  await panel.getByLabel('Branch').fill('feature/this-tab')
  await pressAndWait(page, panel.getByRole('button', { name: 'Save links' }))
  await expect(formStatus(panel)).toHaveText('Links saved.')
  expect(await cardRow(slug, 1)).toMatchObject({ branch: 'feature/this-tab', prUrl: 'https://example.test/other-tab' })
})

test('a criterion changed elsewhere is shown, not overwritten, once this tab blocks the card and opens Edit', async ({ page }) => {
  const id = runId()
  await signedIn(page)
  const slug = await newProject(page, `E2E Criterion elsewhere ${id}`)
  await seedCards(slug, [{ title: `Criterion ${id}`, stage: 'refining', criteria: ['One', 'Two'] }])
  await page.goto(`/projects/${slug}/cards/1`)
  // Another tab rewrites AC1 and sets a link; this tab does not know. It blocks the card and the page is drawn again, newer.
  await changeContentElsewhere(slug, 1, { prUrl: 'https://example.test/follow', criterion: { number: 1, text: 'AC1 as another tab wrote it' } })
  const block = await open(page, 'Block')
  await block.getByLabel('Why is it blocked?').fill('Waiting for the other tab.')
  await block.getByRole('button', { name: 'Block card' }).click()
  await expect(status(page)).toHaveText('Card #1 is blocked.')
  // Edit AC1, not typed in yet: it shows what is there now, and saving on top of it is not refused as stale.
  const edit1 = page.locator('#criterion-1')
  await edit1.locator('summary').filter({ hasText: 'Edit AC1' }).click()
  await page.waitForTimeout(180)
  await expect(edit1.getByLabel('Text of AC1')).toHaveValue('AC1 as another tab wrote it')
  await edit1.getByLabel('Text of AC1').fill('AC1 edited here, on top')
  await pressAndWait(page, edit1.getByRole('button', { name: 'Save AC1' }))
  await expect(formStatus(edit1)).toHaveText('AC1 saved.')
  await page.goto(`/projects/${slug}/cards/1`)
  await expect(page.locator('#criterion-1 .ao-md')).toHaveText('AC1 edited here, on top')
  await expect(linksOf(page)).toContainText('https://example.test/follow')
})

test('a form with something typed in is refused as stale when another tab changed the card, and nothing is overwritten', async ({ page }) => {
  const id = runId()
  await signedIn(page)
  const slug = await newProject(page, `E2E Dirty ${id}`)
  await seedCards(slug, [{ title: `Dirty ${id}`, stage: 'refining', criteria: ['One'] }])
  await page.goto(`/projects/${slug}/cards/1`)
  const links = await open(page, 'Edit links')
  const edit1 = page.locator('#criterion-1')
  await edit1.locator('summary').filter({ hasText: 'Edit AC1' }).click()
  await page.waitForTimeout(180)
  await links.getByLabel('Branch').fill('feature/typed-here')
  await edit1.getByLabel('Text of AC1').fill('Typed here')
  // Another tab changes both; the forms here still carry the version their values belong to, so both saves are refused.
  // (A redraw in place that keeps a form mounted while the server's values differ cannot be reached through the page: every
  // other write of this tab either needs the version, and is refused too, or redirects. `nextBase` has that case in its unit test.)
  await changeContentElsewhere(slug, 1, { prUrl: 'https://example.test/kept', criterion: { number: 1, text: 'Kept from the other tab' } })
  await pressAndWait(page, links.getByRole('button', { name: 'Save links' }))
  await expect(alertOf(links)).toContainText('This card changed since you opened it.')
  await expect(links.getByLabel('Branch')).toHaveValue('feature/typed-here')
  await pressAndWait(page, edit1.getByRole('button', { name: 'Save AC1' }))
  await expect(alertOf(edit1)).toContainText('This card changed since you opened it.')
  await expect(edit1.getByLabel('Text of AC1')).toHaveValue('Typed here')
  const after = await cardRow(slug, 1)
  expect(after.branch).toBeNull()
  expect(after.prUrl).toBe('https://example.test/kept')
  await page.goto(`/projects/${slug}/cards/1`)
  await expect(page.locator('#criterion-1 .ao-md')).toHaveText('Kept from the other tab')
})

test('two in-place saves in a row, on different forms, both succeed', async ({ page }) => {
  const id = runId()
  await signedIn(page)
  const slug = await newProject(page, `E2E Two saves ${id}`)
  await seedCards(slug, [{ title: `Two ${id}`, stage: 'refining', criteria: ['One'] }])
  await page.goto(`/projects/${slug}/cards/1`)
  const links = await open(page, 'Edit links')
  const edit1 = page.locator('#criterion-1')
  await page.locator('#criterion-1 summary').filter({ hasText: 'Edit AC1' }).click()
  await page.waitForTimeout(180)
  const add = page.getByLabel('New criterion').locator('xpath=ancestor::form')
  await links.getByLabel('Branch').fill('feature/one')
  await pressAndWait(page, links.getByRole('button', { name: 'Save links' }))
  await expect(formStatus(links)).toHaveText('Links saved.')
  await edit1.getByLabel('Text of AC1').fill('One, edited')
  await pressAndWait(page, edit1.getByRole('button', { name: 'Save AC1' }))
  await expect(formStatus(edit1)).toHaveText('AC1 saved.')
  await links.getByLabel('Commit').fill('abc1234')
  await pressAndWait(page, links.getByRole('button', { name: 'Save links' }))
  await expect(formStatus(links)).toHaveText('Links saved.')
  await page.getByLabel('New criterion').fill('Two')
  await page.getByRole('button', { name: 'Add criterion' }).click()
  await expect(formStatus(add)).toHaveText('AC2 added.')
  await edit1.getByLabel('Text of AC1').fill('One, edited again')
  await pressAndWait(page, edit1.getByRole('button', { name: 'Save AC1' }))
  await expect(formStatus(edit1)).toHaveText('AC1 saved.')
  expect(await cardRow(slug, 1)).toMatchObject({ branch: 'feature/one', commitSha: 'abc1234' })
})

test('what is typed in a form survives another form saving in place, and is then saved, not refused as stale', async ({ page }) => {
  const id = runId()
  await signedIn(page)
  const slug = await newProject(page, `E2E Drafts ${id}`)
  await seedCards(slug, [{ title: `Drafts ${id}`, stage: 'refining', criteria: ['One'] }])
  await page.goto(`/projects/${slug}/cards/1`)
  const links = await open(page, 'Edit links')
  const edit1 = page.locator('#criterion-1')
  await edit1.locator('summary').filter({ hasText: 'Edit AC1' }).click()
  await page.waitForTimeout(180)
  const newText = page.getByLabel('New criterion')
  const add = newText.locator('xpath=ancestor::form')

  // 1. A draft in "New criterion"; the links are saved in place; the draft is still there, and adding it works.
  await newText.fill('A draft criterion')
  await links.getByLabel('Pull request').fill('https://example.test/draft-one')
  await pressAndWait(page, links.getByRole('button', { name: 'Save links' }))
  await expect(formStatus(links)).toHaveText('Links saved.')
  await expect(newText).toHaveValue('A draft criterion')
  await page.getByRole('button', { name: 'Add criterion' }).click()
  await expect(formStatus(add)).toHaveText('AC2 added.')

  // 2. A branch typed in "Edit links"; a criterion is added in place; the branch is still there, and saving it works.
  await links.getByLabel('Branch').fill('feature/typed-first')
  await newText.fill('Three')
  await page.getByRole('button', { name: 'Add criterion' }).click()
  await expect(formStatus(add)).toHaveText('AC3 added.')
  await expect(links.getByLabel('Branch')).toHaveValue('feature/typed-first')
  await pressAndWait(page, links.getByRole('button', { name: 'Save links' }))
  await expect(formStatus(links)).toHaveText('Links saved.')
  expect(await cardRow(slug, 1)).toMatchObject({ branch: 'feature/typed-first', prUrl: 'https://example.test/draft-one' })

  // 3. A changed text in "Edit AC1"; another criterion is added in place; the draft is still there, and saving it works.
  await edit1.getByLabel('Text of AC1').fill('AC1 drafted before the add')
  await newText.fill('Four')
  await page.getByRole('button', { name: 'Add criterion' }).click()
  await expect(formStatus(add)).toHaveText('AC4 added.')
  await expect(edit1.getByLabel('Text of AC1')).toHaveValue('AC1 drafted before the add')
  await pressAndWait(page, edit1.getByRole('button', { name: 'Save AC1' }))
  await expect(formStatus(edit1)).toHaveText('AC1 saved.')

  // After a form's own save the field shows what was saved, and a save with the text unchanged says so.
  await expect(edit1.getByLabel('Text of AC1')).toHaveValue('AC1 drafted before the add')
  await pressAndWait(page, edit1.getByRole('button', { name: 'Save AC1' }))
  await expect(formStatus(edit1)).toHaveText('AC1 was not changed.')
  await expect(edit1.getByLabel('Text of AC1')).toHaveValue('AC1 drafted before the add')
  await page.goto(`/projects/${slug}/cards/1`)
  await expect(page.locator('#criterion-1 .ao-md')).toHaveText('AC1 drafted before the add')
  await expect(page.locator('[data-criterion]')).toHaveCount(4)
})

test('with JavaScript off a second Save after a stale refusal is refused again and the other change stays', async ({ page, browser }) => {
  const id = runId()
  await signedIn(page)
  const slug = await newProject(page, `E2E No JS stale ${id}`)
  await seedCards(slug, [{ title: `Stale ${id}`, stage: 'refining' }])
  const context = await plainContext(browser, page)
  try {
    const plain = await context.newPage()
    await plain.goto(`/projects/${slug}/cards/1`)
    // Another tab changes the branch; this page does not know.
    await changeContentElsewhere(slug, 1, { branch: 'js-changed' })
    await linksOf(plain).locator('summary', { hasText: 'Edit links' }).click()
    await linksOf(plain).getByLabel('Branch').fill('nojs-over')
    await pressPlain(plain, linksOf(plain).getByRole('button', { name: 'Save links' }))
    await expect(alertOf(linksOf(plain))).toContainText('This card changed since you opened it.')
    await expect(linksOf(plain).getByRole('link', { name: /Open the current card in a new tab/ })).toBeVisible()
    await expect(linksOf(plain).getByLabel('Branch')).toHaveValue('nojs-over')
    expect((await cardRow(slug, 1)).branch).toBe('js-changed')
    // The page already lists the other change, and still the form's values belong to the old version: a second Save is refused again.
    await expect(linksOf(plain).locator('dd', { hasText: 'js-changed' })).toBeVisible()
    await pressPlain(plain, linksOf(plain).getByRole('button', { name: 'Save links' }))
    await expect(alertOf(linksOf(plain))).toContainText('This card changed since you opened it.')
    await expect(linksOf(plain).getByLabel('Branch')).toHaveValue('nojs-over')
    expect((await cardRow(slug, 1)).branch).toBe('js-changed')
  } finally {
    await context.close()
  }
})

test('with JavaScript off a refused links post for a bad address is corrected and saved', async ({ page, browser }) => {
  const id = runId()
  await signedIn(page)
  const slug = await newProject(page, `E2E No JS fix ${id}`)
  await seedCards(slug, [{ title: `Fix ${id}`, stage: 'refining' }])
  const context = await plainContext(browser, page)
  try {
    const plain = await context.newPage()
    await plain.goto(`/projects/${slug}/cards/1`)
    await linksOf(plain).locator('summary', { hasText: 'Edit links' }).click()
    await linksOf(plain).getByLabel('Pull request').fill('not a link')
    await pressPlain(plain, linksOf(plain).getByRole('button', { name: 'Save links' }))
    await expect(linksOf(plain)).toContainText('Enter a web address that starts with http:// or https://')
    expect((await cardRow(slug, 1)).prUrl).toBeNull()
    await linksOf(plain).getByLabel('Pull request').fill('https://example.test/fixed')
    await pressPlain(plain, linksOf(plain).getByRole('button', { name: 'Save links' }))
    await expect(linksOf(plain).locator('[role="status"]')).toHaveText('Links saved.')
    expect((await cardRow(slug, 1)).prUrl).toBe('https://example.test/fixed')
  } finally {
    await context.close()
  }
})

test('with JavaScript on a form refused for a bad value can be corrected after another form saved in place', async ({ page }) => {
  const id = runId()
  await signedIn(page)
  const slug = await newProject(page, `E2E Fix after save ${id}`)
  await seedCards(slug, [{ title: `Fix ${id}`, stage: 'refining', criteria: ['One'] }])
  await page.goto(`/projects/${slug}/cards/1`)
  const links = await open(page, 'Edit links')
  const edit1 = page.locator('#criterion-1')
  await edit1.locator('summary').filter({ hasText: 'Edit AC1' }).click()
  await page.waitForTimeout(180)
  const add = page.getByLabel('New criterion').locator('xpath=ancestor::form')

  // Both forms are refused for a value (a link that is not an address; a text of only spaces, which the browser lets through).
  await links.getByLabel('Pull request').fill('nope')
  await pressAndWait(page, links.getByRole('button', { name: 'Save links' }))
  await expect(links).toContainText('Enter a web address that starts with http:// or https://')
  await edit1.getByLabel('Text of AC1').fill('   ')
  await pressAndWait(page, edit1.getByRole('button', { name: 'Save AC1' }))
  await expect(edit1).toContainText('Enter the criterion')
  // Another form saves in place: the card is at a newer version, with the same links and the same AC1.
  await page.getByLabel('New criterion').fill('Two')
  await page.getByRole('button', { name: 'Add criterion' }).click()
  await expect(formStatus(add)).toHaveText('AC2 added.')
  // The corrected saves are not refused: the values they were typed against did not change.
  await links.getByLabel('Pull request').fill('https://example.test/corrected')
  await pressAndWait(page, links.getByRole('button', { name: 'Save links' }))
  await expect(formStatus(links)).toHaveText('Links saved.')
  await edit1.getByLabel('Text of AC1').fill('AC1 corrected')
  await pressAndWait(page, edit1.getByRole('button', { name: 'Save AC1' }))
  await expect(formStatus(edit1)).toHaveText('AC1 saved.')
  expect((await cardRow(slug, 1)).prUrl).toBe('https://example.test/corrected')
  await page.goto(`/projects/${slug}/cards/1`)
  await expect(page.locator('#criterion-1 .ao-md')).toHaveText('AC1 corrected')
})

test('with JavaScript on a Remove refused for the missing box can be confirmed after another form saved in place', async ({ page }) => {
  const id = runId()
  await signedIn(page)
  const slug = await newProject(page, `E2E Remove fix ${id}`)
  await seedCards(slug, [{ title: `Approved ${id}`, stage: 'ready', approved: true, ...READY, criteria: ['One', 'Two'] }])
  await page.goto(`/projects/${slug}/cards/1`)
  const links = await open(page, 'Edit links')
  const remove1 = page.locator('#criterion-1')
  await remove1.locator('summary').filter({ hasText: 'Remove AC1' }).click()
  await page.waitForTimeout(180)
  // Refused for the missing box (the version the post carried is echoed).
  await pressAndWait(page, remove1.getByRole('button', { name: 'Yes, remove AC1' }))
  await expect(remove1).toContainText('This card is approved. Changing it sends it back to Refining')
  expect(await criterionTexts(slug, 1)).toHaveProperty('1')
  // Another form saves in place: the card is at a newer version, with AC1's text untouched.
  await links.getByLabel('Branch').fill('feature/between')
  await pressAndWait(page, links.getByRole('button', { name: 'Save links' }))
  await expect(formStatus(links)).toHaveText('Links saved.')
  // The box ticked, the removal is not refused as stale.
  const removeForm = remove1.locator('[data-form="remove-AC1"]')
  await removeForm.getByLabel('Send the card back to Refining and remove its approval').check()
  await pressAndWait(page, removeForm.getByRole('button', { name: 'Yes, remove AC1' }))
  await expect(page.locator('#criteria-status')).toHaveText('AC1 is not on this card.')
  expect(Object.keys(await criterionTexts(slug, 1))).toEqual(['2'])
})

test('with JavaScript on a Remove of a criterion whose text changed elsewhere is refused as stale, again on a second press', async ({ page }) => {
  const id = runId()
  await signedIn(page)
  const slug = await newProject(page, `E2E Remove stale ${id}`)
  await seedCards(slug, [{ title: `Stale ${id}`, stage: 'refining', criteria: ['One', 'Two'] }])
  await page.goto(`/projects/${slug}/cards/1`)
  const remove1 = page.locator('#criterion-1')
  await remove1.locator('summary').filter({ hasText: 'Remove AC1' }).click()
  await page.waitForTimeout(180)
  await changeContentElsewhere(slug, 1, { criterion: { number: 1, text: 'AC1 as another tab wrote it' } })
  await pressAndWait(page, remove1.getByRole('button', { name: 'Yes, remove AC1' }))
  await expect(alertOf(remove1)).toContainText('This card changed since you opened it.')
  await pressAndWait(page, remove1.getByRole('button', { name: 'Yes, remove AC1' }))
  await expect(alertOf(remove1)).toContainText('This card changed since you opened it.')
  expect(await criterionTexts(slug, 1)).toMatchObject({ 1: 'AC1 as another tab wrote it', 2: 'Two' })
})

test('with JavaScript off a Remove of a criterion whose text changed elsewhere is refused as stale, again on a second press', async ({ page, browser }) => {
  const id = runId()
  await signedIn(page)
  const slug = await newProject(page, `E2E Remove stale no JS ${id}`)
  await seedCards(slug, [{ title: `Stale ${id}`, stage: 'refining', criteria: ['One', 'Two'] }])
  const context = await plainContext(browser, page)
  try {
    const plain = await context.newPage()
    await plain.goto(`/projects/${slug}/cards/1`)
    await changeContentElsewhere(slug, 1, { criterion: { number: 1, text: 'AC1 as another tab wrote it' } })
    const remove1 = plain.locator('#criterion-1')
    await remove1.locator('summary').filter({ hasText: 'Remove AC1' }).click()
    await pressPlain(plain, remove1.getByRole('button', { name: 'Yes, remove AC1' }))
    await expect(alertOf(plain.locator('#criterion-1'))).toContainText('This card changed since you opened it.')
    await pressPlain(plain, plain.locator('#criterion-1').getByRole('button', { name: 'Yes, remove AC1' }))
    await expect(alertOf(plain.locator('#criterion-1'))).toContainText('This card changed since you opened it.')
    expect(await criterionTexts(slug, 1)).toMatchObject({ 1: 'AC1 as another tab wrote it', 2: 'Two' })
  } finally {
    await context.close()
  }
})

/** Blocks the card through its panel: a panel action, which redirects and draws the page again, newer. */
async function blockCard(page: Page, reason: string) {
  const block = await open(page, 'Block')
  await block.getByLabel('Why is it blocked?').fill(reason)
  await block.getByRole('button', { name: 'Block card' }).click()
  await expect(status(page)).toHaveText('Card #1 is blocked.')
}

test('a links form with a draft keeps its values and its version through a panel action: the save is refused every time and nothing is overwritten', async ({ page }) => {
  const id = runId()
  await signedIn(page)
  const slug = await newProject(page, `E2E Draft block ${id}`)
  await seedCards(slug, [{ title: `Draft ${id}`, stage: 'refining' }])
  await page.goto(`/projects/${slug}/cards/1`)
  const links = await open(page, 'Edit links')
  await links.getByLabel('Branch').fill('typed-in-B')
  await changeContentElsewhere(slug, 1, { branch: 'saved-in-A' })
  await blockCard(page, 'Waiting.')
  await expect(links.getByLabel('Branch')).toHaveValue('typed-in-B')
  const save = links.getByRole('button', { name: 'Save links' })
  for (let press = 1; press <= 3; press++) {
    await pressAndWait(page, save)
    // In this order: no success, the stale alert, the typed value, and only then the database.
    await expect(formStatus(links), `press ${press}: no success status`).toHaveCount(0)
    await expect(alertOf(links), `press ${press}: stale alert`).toContainText('This card changed since you opened it.')
    await expect(links.getByLabel('Branch'), `press ${press}: typed value`).toHaveValue('typed-in-B')
    expect((await cardRow(slug, 1)).branch, `press ${press}: database`).toBe('saved-in-A')
  }
})

test('an edited criterion with a draft keeps its text and its version through a panel action: the save is refused every time and nothing is overwritten', async ({ page }) => {
  const id = runId()
  await signedIn(page)
  const slug = await newProject(page, `E2E Draft criterion ${id}`)
  await seedCards(slug, [{ title: `Draft ${id}`, stage: 'refining', criteria: ['One'] }])
  await page.goto(`/projects/${slug}/cards/1`)
  const edit1 = page.locator('#criterion-1')
  await edit1.locator('summary').filter({ hasText: 'Edit AC1' }).click()
  await page.waitForTimeout(180)
  await edit1.getByLabel('Text of AC1').fill('typed in B')
  await changeContentElsewhere(slug, 1, { criterion: { number: 1, text: 'saved in A' } })
  await blockCard(page, 'Waiting.')
  await expect(edit1.getByLabel('Text of AC1')).toHaveValue('typed in B')
  const save = edit1.getByRole('button', { name: 'Save AC1' })
  for (let press = 1; press <= 3; press++) {
    await pressAndWait(page, save)
    await expect(formStatus(edit1), `press ${press}: no success status`).toHaveCount(0)
    await expect(alertOf(edit1), `press ${press}: stale alert`).toContainText('This card changed since you opened it.')
    await expect(edit1.getByLabel('Text of AC1'), `press ${press}: typed value`).toHaveValue('typed in B')
    expect((await criterionTexts(slug, 1))[1], `press ${press}: database`).toBe('saved in A')
  }
})

test('a stale refusal, more typing and a panel action: the form keeps what was typed last and is refused every time', async ({ page }) => {
  const id = runId()
  await signedIn(page)
  const slug = await newProject(page, `E2E Variant ${id}`)
  await seedCards(slug, [{ title: `Variant ${id}`, stage: 'refining' }])
  await page.goto(`/projects/${slug}/cards/1`)
  const links = await open(page, 'Edit links')
  const save = links.getByRole('button', { name: 'Save links' })
  await links.getByLabel('Branch').fill('first-draft')
  await changeContentElsewhere(slug, 1, { branch: 'saved-in-A' })
  await pressAndWait(page, save)
  await expect(alertOf(links)).toContainText('This card changed since you opened it.')
  await links.getByLabel('Branch').fill('typed-after-the-refusal')
  await blockCard(page, 'Waiting.')
  await expect(links.getByLabel('Branch')).toHaveValue('typed-after-the-refusal')
  for (let press = 1; press <= 3; press++) {
    await pressAndWait(page, save)
    await expect(formStatus(links), `press ${press}: no success status`).toHaveCount(0)
    await expect(alertOf(links), `press ${press}: stale alert`).toContainText('This card changed since you opened it.')
    await expect(links.getByLabel('Branch'), `press ${press}: typed value`).toHaveValue('typed-after-the-refusal')
    expect((await cardRow(slug, 1)).branch, `press ${press}: database`).toBe('saved-in-A')
  }
})

test('a links validation refusal then a panel action keeps both typed values, and the corrected save writes both', async ({ page }) => {
  const id = runId()
  await signedIn(page)
  const slug = await newProject(page, `E2E Kept ${id}`)
  await seedCards(slug, [{ title: `Kept ${id}`, stage: 'refining' }])
  await page.goto(`/projects/${slug}/cards/1`)
  const links = await open(page, 'Edit links')
  await links.getByLabel('Branch').fill('both-kept')
  await links.getByLabel('Pull request').fill('nope')
  await pressAndWait(page, links.getByRole('button', { name: 'Save links' }))
  await expect(links).toContainText('Enter a web address that starts with http:// or https://')
  await blockCard(page, 'Waiting.')
  await expect(links.getByLabel('Branch')).toHaveValue('both-kept')
  await expect(links.getByLabel('Pull request')).toHaveValue('nope')
  await expect(links).not.toContainText('Enter a web address')
  await links.getByLabel('Pull request').fill('https://example.test/both')
  await pressAndWait(page, links.getByRole('button', { name: 'Save links' }))
  await expect(formStatus(links)).toHaveText('Links saved.')
  expect(await cardRow(slug, 1)).toMatchObject({ branch: 'both-kept', prUrl: 'https://example.test/both' })
})

for (const width of [390, 600]) {
  test(`at ${width} every opened panel of the actions and the links lies inside its sheet, and a criterion's Edit panel spans its row`, async ({ page }) => {
    const id = runId()
    await page.setViewportSize({ width, height: 900 })
    await signedIn(page)
    const slug = await newProject(page, `E2E Panels ${width} ${id}`)
    await seedCards(slug, [{ title: `Panels ${id}`, stage: 'awaiting-approval', ...READY }])
    await page.goto(`/projects/${slug}/cards/1`)
    for (const summary of ['Send back', 'Block', 'Archive']) {
      await actionsOf(page).locator('summary', { hasText: summary }).click()
    }
    await open(page, 'Edit links')
    await page.waitForTimeout(180)
    const inside = await page.evaluate(() => {
      const out: { name: string; left: number; right: number; sheetLeft: number; sheetRight: number }[] = []
      for (const details of document.querySelectorAll<HTMLDetailsElement>('details[open].ao-quiet-panel')) {
        if (details.closest('.ao-ac-tools')) continue
        const sheet = details.closest('section') as HTMLElement
        const sheetBox = sheet.getBoundingClientRect()
        const style = getComputedStyle(sheet)
        const box = details.getBoundingClientRect()
        out.push({
          name: details.querySelector('summary')?.textContent?.trim() ?? '',
          left: box.left,
          right: box.right,
          sheetLeft: sheetBox.left + parseFloat(style.paddingLeft) - 1,
          sheetRight: sheetBox.right - parseFloat(style.paddingRight) + 1,
        })
      }
      return out
    })
    expect(inside.length).toBe(4)
    for (const panel of inside) {
      expect(panel.left, `${panel.name} left edge`).toBeGreaterThanOrEqual(panel.sheetLeft)
      expect(panel.right, `${panel.name} right edge`).toBeLessThanOrEqual(panel.sheetRight)
    }
    // A criterion's Edit panel still leaves the ID column and spans its row below 48rem.
    await page.locator('#criterion-1 summary').filter({ hasText: 'Edit AC1' }).click()
    await page.waitForTimeout(180)
    const span = await page.evaluate(() => {
      const li = document.querySelector('#criterion-1') as HTMLElement
      const panel = li.querySelector('details[open]') as HTMLElement
      const row = li.getBoundingClientRect()
      const box = panel.getBoundingClientRect()
      return { panelLeft: box.left, panelRight: box.right, rowLeft: row.left, rowRight: row.right }
    })
    expect(span.panelLeft).toBeLessThanOrEqual(span.rowLeft + 1)
    expect(span.panelRight).toBeLessThanOrEqual(span.rowRight + 1)
    expect(span.panelRight - span.panelLeft).toBeGreaterThan((span.rowRight - span.rowLeft) * 0.9)
    expect(await sideways(page)).toBeLessThanOrEqual(0)
  })
}

test('the back links keep a space between the arrow and the words, and stay at least 24px high', async ({ page }) => {
  const id = runId()
  await signedIn(page)
  const slug = await newProject(page, `E2E Arrow ${id}`)
  await seedCards(slug, [{ title: `Arrow ${id}`, stage: 'refining' }])
  for (const [path, name] of [[`/projects/${slug}/cards/1`, 'Back to the board'], [`/projects/${slug}/cards/1/edit`, 'Back to card #1']] as const) {
    await page.goto(path)
    const link = page.getByRole('link', { name: new RegExp(name) })
    const apart = await link.evaluate((a) => {
      const arrow = a.querySelector('span[aria-hidden]') as HTMLElement
      const range = document.createRange()
      range.selectNodeContents(a.lastChild as Node)
      return { gap: range.getBoundingClientRect().left - arrow.getBoundingClientRect().right, height: a.getBoundingClientRect().height }
    })
    expect(apart.gap, name).toBeGreaterThanOrEqual(2)
    expect(apart.height, name).toBeGreaterThanOrEqual(24)
  }
})

test('a writer who may not approve sees one sentence and no Approve or Send back', async ({ page }) => {
  const id = runId()
  await signedIn(page)
  const slug = await newProject(page, `E2E No approver ${id}`)
  await seedCards(slug, [{ title: `Waiting ${id}`, stage: 'awaiting-approval', ...READY }])
  await setOwnerApprover(slug, false)
  try {
    await page.goto(`/projects/${slug}/cards/1`)
    await expect(actionsOf(page)).toContainText('needs the Approver role')
    await expect(actionsOf(page).getByRole('button', { name: 'Approve', exact: true })).toHaveCount(0)
    await expect(actionsOf(page).locator('summary', { hasText: 'Send back' })).toHaveCount(0)
    // The plain move back stays, and the rest of the panel too.
    await expect(actionsOf(page).locator('summary', { hasText: 'Move' })).toBeVisible()
    await expect(actionsOf(page).locator('summary', { hasText: 'Block' })).toBeVisible()
    expect((await cardRow(slug, 1)).stage).toBe('awaiting-approval')
  } finally {
    await setOwnerApprover(slug, true)
  }
  await page.reload()
  await expect(actionsOf(page).getByRole('button', { name: 'Approve', exact: true })).toBeVisible()
})

test('a post made after the Approver role was taken away is refused by the data layer, and nothing is approved', async ({ page }) => {
  const id = runId()
  await signedIn(page)
  const slug = await newProject(page, `E2E Role gone ${id}`)
  await seedCards(slug, [{ title: `Waiting ${id}`, stage: 'awaiting-approval', ...READY }])
  await page.goto(`/projects/${slug}/cards/1`)
  const approve = actionsOf(page).getByRole('button', { name: 'Approve', exact: true })
  await expect(approve).toBeVisible()
  // The page was drawn while the owner held the role; the role goes, then the post is made from that page.
  await setOwnerApprover(slug, false)
  try {
    await approve.click()
    await expect(alertOf(actionsOf(page))).toContainText('Only a member with the Approver role can approve a card or send it back.')
    expect(await cardRow(slug, 1)).toMatchObject({ stage: 'awaiting-approval', approved: false })
  } finally {
    await setOwnerApprover(slug, true)
  }
})

test('a reader sees the thread and the links and no control at all', async ({ page, browser }) => {
  const id = runId()
  await signedIn(page)
  const slug = await newProject(page, `E2E Reader ${id}`)
  await seedCards(slug, [{ title: `Readable ${id}`, stage: 'awaiting-approval', ...READY }])
  await seedHistory(slug, 1, [
    { kind: 'create', from: null, to: 'backlog' },
    { kind: 'move', from: 'backlog', to: 'refining' },
    { kind: 'move', from: 'refining', to: 'awaiting-approval', note: 'Ready for a look.' },
  ])
  const member = await createPerson(slug)
  const context = await browser.newContext({ baseURL: E2E_ORIGIN })
  try {
    const reader = await context.newPage()
    await reader.goto('/sign-in')
    await signInWith(reader, member.email, member.password)
    await expect(reader.getByRole('button', { name: 'Sign out' })).toBeVisible()
    await reader.goto(`/projects/${slug}/cards/1`)
    await expect(reader.getByRole('heading', { name: `Readable ${id}`, level: 2 })).toBeVisible()
    await expect(handoffsOf(reader)).toHaveCount(3)
    await expect(threadOf(reader)).toContainText('Ready for a look.')
    await expect(linksOf(reader)).toBeVisible()
    await expect(reader.getByRole('region', { name: 'Actions', exact: true })).toHaveCount(0)
    await expect(reader.locator('main summary, main select, main input, main textarea, main button')).toHaveCount(0)
    await expect(reader.locator('main form')).toHaveCount(0)
  } finally {
    await context.close()
    await member.remove()
  }
})

/** A browser context with scripts off that reuses the owner's session. Short timeouts: a post that never finishes fails in seconds. */
async function plainContext(browser: Browser, page: Page) {
  const context = await browser.newContext({ javaScriptEnabled: false, storageState: await page.context().storageState(), baseURL: E2E_ORIGIN })
  context.setDefaultTimeout(10_000)
  context.setDefaultNavigationTimeout(10_000)
  return context
}

test('the main actions work with JavaScript off, with their answers in the server render', async ({ page, browser }) => {
  const id = runId()
  await signedIn(page)
  const slug = await newProject(page, `E2E Actions No JS ${id}`)
  await seedCards(slug, [
    { title: `Plain ${id}`, stage: 'refining' }, // incomplete: Send for approval is refused
    { title: `Complete ${id}`, stage: 'refining', ...READY },
  ])
  const context = await plainContext(browser, page)
  try {
    const plain = await context.newPage()

    // Refused, listing what is missing, in the page the post returned.
    await plain.goto(`/projects/${slug}/cards/1`)
    await actionsOf(plain).getByRole('button', { name: 'Send for approval' }).click()
    await expect(alertOf(actionsOf(plain))).toContainText('Still missing: Problem, At least one acceptance criterion')
    expect((await cardRow(slug, 1)).stage).toBe('refining')

    // Send for approval, approve, then block and unblock, archive in two steps and restore, all on card 2.
    await plain.goto(`/projects/${slug}/cards/2`)
    await actionsOf(plain).getByRole('button', { name: 'Send for approval' }).click()
    await expect(status(plain)).toHaveText('Card #2 moved from Refining to Awaiting approval.')
    await actionsOf(plain).getByRole('button', { name: 'Approve', exact: true }).click()
    await expect(status(plain)).toHaveText('Card #2 was approved and moved from Awaiting approval to Ready.')
    expect(await cardRow(slug, 2)).toMatchObject({ stage: 'ready', approved: true })

    await actionsOf(plain).locator('summary', { hasText: 'Move' }).click()
    await actionsOf(plain).getByLabel(/^Move to stage/).selectOption({ label: 'In development' })
    await actionsOf(plain).getByRole('button', { name: /^Move card/ }).click()
    await expect(status(plain)).toHaveText('Card #2 moved from Ready to In development.')

    await actionsOf(plain).locator('summary', { hasText: 'Block' }).click()
    await actionsOf(plain).getByLabel('Why is it blocked?').fill('   ')
    await actionsOf(plain).getByRole('button', { name: 'Block card' }).click()
    // The refusal arrives with the panel open and the typed text kept.
    await expect(actionsOf(plain)).toContainText('Enter a reason')
    await actionsOf(plain).getByLabel('Why is it blocked?').fill('No scripts, still blocked.')
    await actionsOf(plain).getByRole('button', { name: 'Block card' }).click()
    await expect(status(plain)).toHaveText('Card #2 is blocked.')
    await actionsOf(plain).getByRole('button', { name: 'Unblock' }).click()
    await expect(status(plain)).toHaveText('Card #2 is not blocked.')

    await actionsOf(plain).locator('summary', { hasText: 'Archive' }).click()
    await actionsOf(plain).getByRole('button', { name: 'Yes, archive card #2' }).click()
    await expect(status(plain)).toHaveText('Card #2 is archived.')
    await plain.getByRole('button', { name: 'Restore card' }).click()
    await expect(status(plain)).toHaveText('Card #2 is on the board in In development.')
    expect(await cardRow(slug, 2)).toMatchObject({ stage: 'in-development', archived: false, blocked: false })

    // Links: a refusal keeps what was typed, a success answers in the page.
    await linksOf(plain).locator('summary', { hasText: 'Edit links' }).click()
    await linksOf(plain).getByLabel('Pull request').fill('not a link')
    await pressPlain(plain, linksOf(plain).getByRole('button', { name: 'Save links' }))
    await expect(linksOf(plain)).toContainText('Enter a web address that starts with http:// or https://')
    await expect(linksOf(plain).getByLabel('Pull request')).toHaveValue('not a link')
    await linksOf(plain).getByLabel('Pull request').fill('https://example.test/pull/2')
    await pressPlain(plain, linksOf(plain).getByRole('button', { name: 'Save links' }))
    await expect(linksOf(plain).locator('[role="status"]')).toHaveText('Links saved.')
    expect((await cardRow(slug, 2)).prUrl).toBe('https://example.test/pull/2')

    // A stale approve without scripts is refused too.
    await seedCards(slug, [{ title: `Stale ${id}`, stage: 'awaiting-approval', ...READY }])
    await plain.goto(`/projects/${slug}/cards/3`)
    await changeCardElsewhere(slug, 3, { stage: 'awaiting-approval' })
    await actionsOf(plain).getByRole('button', { name: 'Approve', exact: true }).click()
    await expect(alertOf(actionsOf(plain))).toContainText('This card changed since you opened it.')
    expect((await cardRow(slug, 3)).approved).toBe(false)
  } finally {
    await context.close()
  }
})

test('the card page does not scroll sideways with a long thread, long notes and long links, at 390, 768 and 1280', async ({ page }) => {
  const id = runId()
  await signedIn(page)
  const slug = await newProject(page, `E2E Widths ${id}`)
  await seedCards(slug, [
    { title: `Wide ${id} ${'W'.repeat(120)}`, stage: 'awaiting-approval', blockedReason: 'B'.repeat(300), ...READY },
  ])
  const long = 'x'.repeat(400)
  await seedHistory(slug, 1, [
    { kind: 'create', from: null, to: 'backlog' },
    { kind: 'move', from: 'backlog', to: 'refining', note: long },
    { kind: 'move', from: 'refining', to: 'awaiting-approval' },
    { kind: 'approve', from: 'awaiting-approval', to: 'ready' },
    { kind: 'edit_return', from: 'ready', to: 'refining' },
    { kind: 'move', from: 'refining', to: 'awaiting-approval', note: 'Line one\nLine two\n' + long },
    { kind: 'send_back', from: 'awaiting-approval', to: 'refining', note: 'Needs work.\n\nSecond paragraph.' },
    { kind: 'move', from: 'refining', to: 'awaiting-approval' },
    { kind: 'move', from: 'awaiting-approval', to: 'backlog', note: long },
    { kind: 'move', from: 'backlog', to: 'awaiting-approval' },
  ])
  await page.goto(`/projects/${slug}/cards/1`)
  const panel = await open(page, 'Edit links')
  await panel.getByLabel('Branch').fill('feature/' + 'b'.repeat(240))
  await panel.getByLabel('Pull request').fill('https://example.test/' + 'p'.repeat(1500))
  await pressAndWait(page, panel.getByRole('button', { name: 'Save links' }))
  await expect(panel.locator('[role="status"]')).toHaveText('Links saved.')
  await expect(handoffsOf(page)).toHaveCount(10)

  for (const width of [390, 768, 1280]) {
    await page.setViewportSize({ width, height: 900 })
    await page.goto(`/projects/${slug}/cards/1`)
    await actionsOf(page).locator('summary', { hasText: 'Send back' }).click()
    await actionsOf(page).locator('summary', { hasText: 'Move' }).click()
    await expect(threadOf(page)).toBeVisible()
    expect(await sideways(page), `${width}px`).toBeLessThanOrEqual(0)
  }
})
