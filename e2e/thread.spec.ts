import { expect, test as base, type Browser, type Locator, type Page } from '@playwright/test'
import { cardRow, seedHistory } from './support/card-actions.ts'
import { seedCards } from './support/cards.ts'
import { E2E_ORIGIN, TEST_OWNER } from './support/local-stack.ts'
import { createPerson } from './support/non-owner.ts'
import { pressAndWait } from './support/press.ts'
import { runId, signInAsOwner, signInWith } from './support/session.ts'
import { gapRows, stageChangesOf } from './support/stage-change.ts'

// Browser tests for the card's thread and the handoff of a move (specs/features/threads.md, "The thread on the card page"). Nothing resets
// the database between runs, so every project name carries an id made for this run, every test works in a project of its own
// and counts only what it made (the shared local database still holds cards from earlier runs that have no entries).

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

const alertOf = (scope: Page | Locator) => scope.locator('[role="alert"]:not(#__next-route-announcer__)')
const status = (page: Page) => page.locator('[role="status"]:not([data-ui-sdk-announcer])')
const actionsOf = (page: Page) => page.getByRole('region', { name: 'Actions', exact: true })
const threadOf = (page: Page) => page.getByRole('region', { name: 'Thread', exact: true })
const handoffsOf = (page: Page) => threadOf(page).locator('li.ao-entry[data-kind="handoff"]')
const sendForm = (page: Page) => actionsOf(page).locator('form[data-form="send-for-approval"]')
const moveForm = (page: Page) => actionsOf(page).locator('details.ao-move form')
const sideways = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)

const FULL = {
  problem: 'People cannot see what is on a card.\nThey open the board and guess.',
  technicalApproach: 'A server-rendered page.',
  testPlan: 'Browser tests.',
  qaPlan: 'Open it on a phone.',
  releaseNotes: 'Ships with the next deploy. Roll back by reverting.',
}
const READY = { priority: 'high' as const, texts: FULL, criteria: ['The page shows the actions.'] }

const LABELS = ['Summary', 'What was verified', 'What was not verified', 'What was changed', 'Next step'] as const
const FIELD_LABEL = [/^Summary/, /^What was verified/, /^What was not verified/, /^What was changed/, /^Next step/] as const

/** Opens the handoff disclosure of a form (a native details: a click works with or without scripts). */
async function openHandoff(form: Locator) {
  const details = form.locator('details.ao-handoff-fields')
  if (!(await details.evaluate((e) => (e as HTMLDetailsElement).open))) await details.locator('summary').click()
  await expect(details).toHaveJSProperty('open', true)
  return details
}

async function fillHandoff(form: Locator, texts: [string, string, string, string, string]) {
  for (const [i, label] of FIELD_LABEL.entries()) await form.getByLabel(label).fill(texts[i]!)
}

async function openMove(page: Page, stageName: string) {
  await actionsOf(page).locator('summary', { hasText: /^Move/ }).click()
  await actionsOf(page).getByLabel(/^Move to stage/).selectOption({ label: stageName })
}

test('a new card\'s thread starts with its creation as m1, and a move with a full handoff adds m2 with every field', async ({ page }) => {
  const id = runId()
  await signedIn(page)
  const slug = await newProject(page, `E2E Thread ${id}`)
  await createCard(page, slug, `Thread ${id}`)
  await page.goto(`/projects/${slug}/cards/1`)

  const thread = threadOf(page)
  await expect(thread.getByRole('heading', { name: 'Thread', level: 3 })).toBeVisible()
  await expect(thread.locator('#m1 h4')).toHaveText('m1 Created in Backlog')
  await expect(thread.locator('#m1')).toContainText('Handoff to Product')
  await expect(thread.locator('#m1 dl')).toHaveCount(0)

  const texts: [string, string, string, string, string] = [
    'Pulled into Refining.',
    'Opened the page on a laptop: **works**.',
    'The phone.',
    'The `thread` section.',
    'Write the criteria.',
  ]
  await openMove(page, 'Refining')
  await openHandoff(moveForm(page))
  await fillHandoff(moveForm(page), texts)
  await actionsOf(page).getByRole('button', { name: /^Move card/ }).click()
  await expect(status(page)).toHaveText('Card #1 moved from Backlog to Refining.')

  await expect(thread.locator('#m2 h4')).toHaveText('m2 Moved from Backlog to Refining')
  await expect(thread.locator('#m2')).toContainText('Handoff from Product to Product')
  await expect(thread.locator('#m2 dt')).toHaveText([...LABELS])
  await expect(thread.locator('#m2 dd').nth(1).locator('strong')).toHaveText('works')
  await expect(thread.locator('#m2 dd').nth(3).locator('code')).toHaveText('thread')
  await expect(thread.locator('#m2 time')).toHaveAttribute('datetime', /Z$/)
  await expect(thread.getByText('2 entries')).toBeVisible()

  const { changes, handoffEntries } = await stageChangesOf(slug, 1)
  expect(changes.map((c) => c.kind)).toEqual(['create', 'move'])
  expect(changes[1]).toMatchObject({ note: texts[0], verified: texts[1], notVerified: texts[2], changesMade: texts[3], nextStep: texts[4] })
  expect(handoffEntries).toBe(changes.length)
})

test("a card created on the board starts its thread with m1 by its author, and Waiting on names the Backlog role", async ({ page }) => {
  const id = runId()
  await signedIn(page)
  const slug = await newProject(page, `E2E Thread Board ${id}`)
  await page.goto(`/projects/${slug}/board`)
  await page.getByRole('link', { name: 'New card' }).click()
  await page.getByLabel('Title').fill(`Board made ${id}`)
  await page.getByLabel('Type', { exact: true }).selectOption({ label: 'Feature' })
  await page.getByRole('button', { name: 'Create card' }).click()
  await expect(page).toHaveURL(new RegExp(`/projects/${slug}/board\\?card=\\d+$`))
  await page.getByRole('link', { name: `Board made ${id}` }).click()
  await expect(page).toHaveURL(new RegExp(`/projects/${slug}/cards/1$`))

  const m1 = threadOf(page).locator('#m1')
  await expect(m1.locator('h4')).toHaveText('m1 Created in Backlog')
  await expect(m1).toContainText(TEST_OWNER.displayName)
  await expect(m1.locator('time')).toHaveAttribute('datetime', /^\d{4}-\d\d-\d\dT[\d:.]+Z$/)
  await expect(page.getByRole('region', { name: 'Waiting on', exact: true })).toContainText('Product, the role that acts in Backlog.')
  await expect(threadOf(page).getByRole('heading', { name: 'Write in the thread' })).toBeVisible()
})

test("an edit-form save in Refining adds a 'Card changed (version N)' entry with the saved version", async ({ page }) => {
  const id = runId()
  await signedIn(page)
  const slug = await newProject(page, `E2E Thread Edit ${id}`)
  await seedCards(slug, [{ title: `Edit ${id}`, stage: 'refining', ...READY }])
  await page.goto(`/projects/${slug}/cards/1/edit`)
  await page.getByLabel('Problem', { exact: true }).fill(`${FULL.problem}\nOne more line.`)
  await page.getByRole('button', { name: 'Save changes' }).click()
  await expect(page).toHaveURL(new RegExp(`/projects/${slug}/cards/1\\?saved=\\d+#card-status$`))
  const version = new URL(page.url()).searchParams.get('saved')
  expect(version).toMatch(/^\d+$/)
  await expect(threadOf(page).locator('li.ao-entry[data-kind="event"]').last().locator('h4')).toContainText(`Card changed (version ${version})`)
})

test('Send for approval refused by the checklist keeps the handoff texts typed, open, with focus on the alert; completed, it sends them', async ({ page }) => {
  const id = runId()
  await signedIn(page)
  const slug = await newProject(page, `E2E Thread Send ${id}`)
  await seedCards(slug, [
    { title: `Incomplete ${id}`, stage: 'refining' },
    { title: `Complete ${id}`, stage: 'refining', ...READY },
  ])

  await page.goto(`/projects/${slug}/cards/1`)
  const form = sendForm(page)
  const details = form.locator('details.ao-handoff-fields')
  await expect(details).toHaveJSProperty('open', false)
  await openHandoff(form)
  await form.getByLabel(FIELD_LABEL[0]).fill('Sending it early.')
  await form.getByLabel(FIELD_LABEL[4]).fill('Fill in the checklist.')
  await pressAndWait(page, form.getByRole('button', { name: 'Send for approval' }))
  await expect(alertOf(form)).toContainText('This card is not ready for approval. Still missing: Problem')
  await expect(alertOf(form).locator('p')).toBeFocused()
  await expect(details).toHaveJSProperty('open', true)
  await expect(form.getByLabel(FIELD_LABEL[0])).toHaveValue('Sending it early.')
  await expect(form.getByLabel(FIELD_LABEL[4])).toHaveValue('Fill in the checklist.')
  expect((await cardRow(slug, 1)).stage).toBe('refining')
  expect((await stageChangesOf(slug, 1)).changes).toHaveLength(0)

  await page.goto(`/projects/${slug}/cards/2`)
  await openHandoff(sendForm(page))
  await fillHandoff(sendForm(page), ['Ready for a look.', 'All the cases.', 'Nothing yet.', 'The page.', 'Approve it.'])
  await pressAndWait(page, sendForm(page).getByRole('button', { name: 'Send for approval' }))
  await expect(status(page)).toHaveText('Card #2 moved from Refining to Awaiting approval.')
  const last = handoffsOf(page).last()
  await expect(last.locator('h4')).toContainText('Moved from Refining to Awaiting approval')
  await expect(last).toContainText('Handoff from Product to Approver')
  await expect(last.locator('dd')).toHaveText(['Ready for a look.', 'All the cases.', 'Nothing yet.', 'The page.', 'Approve it.'])
  const { changes } = await stageChangesOf(slug, 2)
  expect(changes.at(-1)).toMatchObject({ kind: 'move', note: 'Ready for a look.', nextStep: 'Approve it.' })
})

test('a summary over 2,000 characters is refused at its field, keeps what was typed, and the card does not move', async ({ page }) => {
  const id = runId()
  await signedIn(page)
  const slug = await newProject(page, `E2E Thread Long ${id}`)
  await seedCards(slug, [{ title: `Long ${id}`, stage: 'backlog' }])
  await page.goto(`/projects/${slug}/cards/1`)

  const long = 'S'.repeat(2001)
  await openMove(page, 'Refining')
  const form = moveForm(page)
  await openHandoff(form)
  await form.getByLabel(FIELD_LABEL[0]).fill(long)
  await form.getByLabel(FIELD_LABEL[1]).fill('Kept as well.')
  await pressAndWait(page, form.getByRole('button', { name: /^Move card/ }))

  const summary = form.getByLabel(FIELD_LABEL[0])
  await expect(form).toContainText('Use 2000 characters or fewer')
  await expect(summary).toHaveAttribute('aria-invalid', 'true')
  await expect(summary).toBeFocused()
  await expect(summary).toHaveValue(long)
  await expect(form.getByLabel(FIELD_LABEL[1])).toHaveValue('Kept as well.')
  await expect(alertOf(form)).toHaveCount(0)
  await expect(page.getByLabel('Move to stage, card #1')).toHaveValue('refining')
  expect((await cardRow(slug, 1)).stage).toBe('backlog')
  expect((await stageChangesOf(slug, 1)).changes).toHaveLength(0)

  // A kept field that was not the focused one takes new text in place of the kept text, as a person does it: click, select all, type.
  // (Playwright's fill() as the FIRST action on a field the keyed remount just created inserts in front of the kept text: that is
  // fill()'s synchronous focus, select and insert against the new node, not something a person can do.)
  const kept = form.getByLabel(FIELD_LABEL[1])
  await kept.click()
  await page.keyboard.press('ControlOrMeta+a')
  await page.keyboard.type('Replaced by typing.')
  await expect(kept).toHaveValue('Replaced by typing.')
  await kept.click({ clickCount: 3 })
  await page.keyboard.type('Replaced by a triple click.')
  await expect(kept).toHaveValue('Replaced by a triple click.')
  await form.getByLabel(FIELD_LABEL[4]).pressSequentially('Typed at the end.')
  await expect(form.getByLabel(FIELD_LABEL[4])).toHaveValue('Typed at the end.')

  // Shortened, it goes through.
  await summary.click()
  await page.keyboard.press('ControlOrMeta+a')
  await page.keyboard.type('Short now.')
  await expect(summary).toHaveValue('Short now.')
  await pressAndWait(page, form.getByRole('button', { name: /^Move card/ }))
  await expect(status(page)).toHaveText('Card #1 moved from Backlog to Refining.')
  expect((await cardRow(slug, 1)).stage).toBe('refining')
})

test('approve, send back and a return by an edit appear as handoffs; the send-back reason is labelled Reason and rendered as Markdown', async ({ page }) => {
  const id = runId()
  await signedIn(page)
  const slug = await newProject(page, `E2E Thread Flow ${id}`)
  await seedCards(slug, [{ title: `Flow ${id}`, stage: 'awaiting-approval', ...READY }])
  await page.goto(`/projects/${slug}/cards/1`)

  await actionsOf(page).getByRole('button', { name: 'Approve', exact: true }).click()
  await expect(status(page)).toHaveText('Card #1 was approved and moved from Awaiting approval to Ready.')

  await page.getByRole('link', { name: 'Edit card #1' }).click()
  await expect(page).toHaveURL(new RegExp(`/projects/${slug}/cards/1/edit$`))
  await page.getByLabel('Problem', { exact: true }).fill(`${FULL.problem}\nOne more line.`)
  await page.getByLabel('Send the card back to Refining and remove its approval').check()
  await page.getByRole('button', { name: 'Save changes' }).click()
  await expect(page).toHaveURL(new RegExp(`/projects/${slug}/cards/1\\?saved=\\d+#card-status$`))

  await actionsOf(page).getByRole('button', { name: 'Send for approval' }).click()
  await expect(status(page)).toHaveText('Card #1 moved from Refining to Awaiting approval.')

  const panel = actionsOf(page).locator('details').filter({ has: page.locator('summary', { hasText: 'Send back' }) })
  await panel.locator('summary').click()
  await expect(panel).toHaveJSProperty('open', true)
  await page.waitForTimeout(180)
  await panel.getByLabel('Why is it sent back?').fill('**Too vague.**\n\n- name the cases\n- name the devices')
  await pressAndWait(page, panel.getByRole('button', { name: 'Send back to Refining' }))
  await expect(status(page)).toHaveText('Card #1 was sent back from Awaiting approval to Refining.')

  await expect(handoffsOf(page).locator('h4')).toHaveText([
    /Approved and moved from Awaiting approval to Ready/,
    /Returned by an edit from Ready to Refining/,
    /Moved from Refining to Awaiting approval/,
    /Sent back from Awaiting approval to Refining/,
  ])
  const sentBack = handoffsOf(page).last()
  await expect(sentBack.locator('dt')).toHaveText(['Reason'])
  await expect(sentBack.locator('dd strong')).toHaveText('Too vague.')
  await expect(sentBack.locator('dd li')).toHaveText(['name the cases', 'name the devices'])
  // The approval and the return say which roles they pass between.
  await expect(handoffsOf(page).first()).toContainText('Handoff from Approver to Developer')
  expect((await stageChangesOf(slug, 1)).changes.map((c) => c.kind)).toEqual(['approve', 'edit_return', 'move', 'send_back'])
})

test('block, unblock, archive, restore and a links change appear as events in order; the block reason stays plain text', async ({ page }) => {
  const id = runId()
  await signedIn(page)
  const slug = await newProject(page, `E2E Thread Events ${id}`)
  await seedCards(slug, [{ title: `Events ${id}`, stage: 'refining', ...READY }])
  await page.goto(`/projects/${slug}/cards/1`)

  const panel = async (summary: string) => {
    const details = actionsOf(page).locator('details').filter({ has: page.locator('summary', { hasText: summary }) })
    await details.locator('summary').first().click()
    await expect(details.first()).toHaveJSProperty('open', true)
    await page.waitForTimeout(180)
    return details.first()
  }
  await (await panel('Block')).getByLabel('Why is it blocked?').fill('Waiting for **the vendor**')
  await actionsOf(page).getByRole('button', { name: 'Block card' }).click()
  await expect(status(page)).toHaveText('Card #1 is blocked.')
  await actionsOf(page).getByRole('button', { name: 'Unblock' }).click()
  await expect(status(page)).toHaveText('Card #1 is not blocked.')
  await (await panel('Archive')).getByRole('button', { name: 'Yes, archive card #1' }).click()
  await expect(status(page)).toHaveText('Card #1 is archived.')
  await page.getByRole('button', { name: 'Restore card' }).click()
  await expect(status(page)).toHaveText('Card #1 is on the board in Refining.')
  const links = page.getByRole('region', { name: 'Links', exact: true }).locator('details').filter({ has: page.locator('summary', { hasText: 'Edit links' }) })
  await links.locator('summary').click()
  await expect(links).toHaveJSProperty('open', true)
  await page.waitForTimeout(180)
  await links.getByLabel('Branch').fill('feature/thread')
  await pressAndWait(page, links.getByRole('button', { name: 'Save links' }))
  await expect(links.locator('[role="status"]')).toHaveText('Links saved.')
  await page.reload()

  const events = threadOf(page).locator('li.ao-entry[data-kind="event"]')
  await expect(events.locator('h4')).toHaveText([/Blocked/, /Unblocked/, /Archived/, /Restored/, /Card changed \(version \d+\)/])
  const reason = events.first().locator('.ao-prose')
  await expect(reason).toHaveText('Waiting for **the vendor**')
  await expect(events.first().locator('strong')).toHaveCount(0)
  await expect(events.nth(1).locator('.ao-prose, dl')).toHaveCount(0)
  // Numbered in order, with no handoff in between: these writes are not stage changes.
  await expect(threadOf(page).locator('li.ao-entry')).toHaveCount(5)
  await expect(threadOf(page).locator('li.ao-entry h4 .ao-entry-number')).toHaveText(['m1', 'm2', 'm3', 'm4', 'm5'])
})

/** A browser context with scripts off that reuses the owner's session. Short timeouts: a post that never finishes fails in seconds. */
async function plainContext(browser: Browser, page: Page) {
  const context = await browser.newContext({ javaScriptEnabled: false, storageState: await page.context().storageState(), baseURL: E2E_ORIGIN })
  context.setDefaultTimeout(10_000)
  context.setDefaultNavigationTimeout(10_000)
  return context
}

test('with JavaScript off a move carries its summary, and a refused move comes back with the handoff fields open and filled', async ({ page, browser }) => {
  const id = runId()
  await signedIn(page)
  const slug = await newProject(page, `E2E Thread No JS ${id}`)
  await seedCards(slug, [
    { title: `Plain ${id}`, stage: 'refining' }, // incomplete: Send for approval is refused
    { title: `Backlog ${id}`, stage: 'backlog' },
  ])
  const context = await plainContext(browser, page)
  try {
    const plain = await context.newPage()

    // Send for approval refused: the page the post returned has the fields open and filled, and the sentence.
    await plain.goto(`/projects/${slug}/cards/1`)
    await openHandoff(sendForm(plain))
    await sendForm(plain).getByLabel(FIELD_LABEL[0]).fill('Typed without scripts.')
    await sendForm(plain).getByRole('button', { name: 'Send for approval' }).click()
    await expect(alertOf(sendForm(plain))).toContainText('Still missing: Problem')
    await expect(sendForm(plain).locator('details.ao-handoff-fields')).toHaveJSProperty('open', true)
    await expect(sendForm(plain).getByLabel(FIELD_LABEL[0])).toHaveValue('Typed without scripts.')

    // A summary over the limit: refused at its field, the text kept, the card in place.
    await plain.goto(`/projects/${slug}/cards/2`)
    await actionsOf(plain).locator('summary', { hasText: /^Move/ }).click()
    await actionsOf(plain).getByLabel(/^Move to stage/).selectOption({ label: 'Refining' })
    await openHandoff(moveForm(plain))
    await moveForm(plain).getByLabel(FIELD_LABEL[0]).fill('L'.repeat(2001))
    await actionsOf(plain).getByRole('button', { name: /^Move card/ }).click()
    await expect(moveForm(plain)).toContainText('Use 2000 characters or fewer')
    await expect(moveForm(plain).locator('details.ao-handoff-fields')).toHaveJSProperty('open', true)
    await expect(moveForm(plain).getByLabel(FIELD_LABEL[0])).toHaveValue('L'.repeat(2001))
    expect((await cardRow(slug, 2)).stage).toBe('backlog')

    // Then a move that works, with its summary, in the thread.
    await moveForm(plain).getByLabel(FIELD_LABEL[0]).fill('Moved without scripts.')
    await actionsOf(plain).getByRole('button', { name: /^Move card/ }).click()
    await expect(status(plain)).toHaveText('Card #2 moved from Backlog to Refining.')
    await expect(handoffsOf(plain).last().locator('dd')).toHaveText(['Moved without scripts.'])
    expect((await stageChangesOf(slug, 2)).changes.at(-1)).toMatchObject({ kind: 'move', note: 'Moved without scripts.' })
  } finally {
    await context.close()
  }
})

test('seeded history has a handoff entry for every stage change', async ({ page }) => {
  const id = runId()
  await signedIn(page)
  const slug = await newProject(page, `E2E Thread Seeds ${id}`)
  await seedCards(slug, [
    { title: `Approved ${id}`, stage: 'ready', approved: true, ...READY },
    { title: `History ${id}`, stage: 'awaiting-approval', ...READY },
  ])
  await seedHistory(slug, 2, [
    { kind: 'create', from: null, to: 'backlog' },
    { kind: 'move', from: 'backlog', to: 'refining', note: 'Pulled in.' },
    { kind: 'move', from: 'refining', to: 'awaiting-approval', note: 'Ready.', verified: 'All of it.' },
  ])
  expect(await gapRows(slug)).toBe(0)
  await page.goto(`/projects/${slug}/cards/1`)
  await expect(handoffsOf(page)).toHaveCount(1)
  await expect(handoffsOf(page).first().locator('h4')).toHaveText('m1 Approved and moved from Awaiting approval to Ready')
  await page.goto(`/projects/${slug}/cards/2`)
  await expect(handoffsOf(page).locator('h4 .ao-entry-number')).toHaveText(['m1', 'm2', 'm3'])
  await expect(handoffsOf(page).last().locator('dt')).toHaveText(['Summary', 'What was verified'])
})

test('a reader sees the thread and no Move or handoff fields', async ({ page, browser }) => {
  const id = runId()
  await signedIn(page)
  const slug = await newProject(page, `E2E Thread Reader ${id}`)
  await seedCards(slug, [{ title: `Readable ${id}`, stage: 'refining', ...READY }])
  await seedHistory(slug, 1, [
    { kind: 'create', from: null, to: 'backlog' },
    { kind: 'move', from: 'backlog', to: 'refining', note: 'For the reader.' },
  ])
  const member = await createPerson(slug)
  const context = await browser.newContext({ baseURL: E2E_ORIGIN })
  try {
    const reader = await context.newPage()
    await reader.goto('/sign-in')
    await signInWith(reader, member.email, member.password)
    await expect(reader.getByRole('button', { name: 'Sign out' })).toBeVisible()
    await reader.goto(`/projects/${slug}/cards/1`)
    await expect(handoffsOf(reader)).toHaveCount(2)
    await expect(threadOf(reader)).toContainText('For the reader.')
    await expect(reader.getByText('Add a handoff note')).toHaveCount(0)
    await expect(reader.locator('main textarea, main select, main form, main button')).toHaveCount(0)
  } finally {
    await context.close()
    await member.remove()
  }
})

test('with 105 entries the page shows m6 to m105, the earlier link shows m1 to m5, and the latest link returns', async ({ page }) => {
  const id = runId()
  await signedIn(page)
  const slug = await newProject(page, `E2E Thread Paging ${id}`)
  await seedCards(slug, [{ title: `Paged ${id}`, stage: 'refining', ...READY }])
  await seedHistory(
    slug,
    1,
    Array.from({ length: 105 }, (_, i) => (i % 2 === 0 ? { kind: 'move' as const, from: 'backlog', to: 'refining', note: `Entry ${i + 1}` } : { kind: 'move' as const, from: 'refining', to: 'backlog', note: `Entry ${i + 1}` })),
  )
  await page.goto(`/projects/${slug}/cards/1`)
  const thread = threadOf(page)
  await expect(thread.getByText('105 entries')).toBeVisible()
  await expect(thread.locator('li.ao-entry')).toHaveCount(100)
  await expect(thread.locator('li.ao-entry').first()).toHaveAttribute('id', 'm6')
  await expect(thread.locator('li.ao-entry').last()).toHaveAttribute('id', 'm105')
  await expect(thread.locator('#m5')).toHaveCount(0)
  await expect(thread.getByRole('link', { name: 'Show the latest entries' })).toHaveCount(0)

  await thread.getByRole('link', { name: 'Show earlier entries' }).click()
  await expect(page).toHaveURL(new RegExp(`/projects/${slug}/cards/1\\?before=6#thread$`))
  await expect(thread.locator('li.ao-entry')).toHaveCount(5)
  await expect(thread.locator('li.ao-entry').first()).toHaveAttribute('id', 'm1')
  await expect(thread.locator('li.ao-entry').last()).toHaveAttribute('id', 'm5')
  await expect(thread.getByText('Showing m1 to m5 of 105 entries')).toBeVisible()
  await expect(thread.getByRole('link', { name: 'Show earlier entries' })).toHaveCount(0)

  await thread.getByRole('link', { name: 'Show the latest entries' }).click()
  await expect(thread.locator('li.ao-entry')).toHaveCount(100)
  await expect(thread.locator('li.ao-entry').first()).toHaveAttribute('id', 'm6')

  // An address that is not an entry number, or names none that exists, never breaks the page or says something false.
  await page.goto(`/projects/${slug}/cards/1?before=abc`)
  await expect(thread.locator('li.ao-entry')).toHaveCount(100)
  await expect(thread.getByText('105 entries')).toBeVisible()
  await page.goto(`/projects/${slug}/cards/1?before=1`)
  await expect(thread.getByText('No entries before m1.')).toBeVisible()
  await expect(thread.getByRole('link', { name: 'Show the latest entries' })).toBeVisible()
  // Beyond the last entry it is the latest page: no "Showing" line, no link back.
  for (const beyond of ['106', '999999']) {
    await page.goto(`/projects/${slug}/cards/1?before=${beyond}`)
    await expect(thread.locator('li.ao-entry').last()).toHaveAttribute('id', 'm105')
    await expect(thread.getByText('105 entries')).toBeVisible()
    await expect(thread.getByRole('link', { name: 'Show the latest entries' })).toHaveCount(0)
  }
})

test('Jump to thread by keyboard: the next Tab after it goes into the thread, and no entry is a tab stop', async ({ page }) => {
  const id = runId()
  await signedIn(page)
  const slug = await newProject(page, `E2E Thread Keys ${id}`)
  await seedCards(slug, [{ title: `Keys ${id}`, stage: 'refining', ...READY }])
  await seedHistory(slug, 1, [
    { kind: 'create', from: null, to: 'backlog' },
    { kind: 'move', from: 'backlog', to: 'refining', note: 'See [the docs](https://example.test/docs) and [more](https://example.test/more).' },
  ])
  await page.goto(`/projects/${slug}/cards/1`)
  const jump = page.getByRole('link', { name: 'Jump to thread' })
  await page.locator('body').click({ position: { x: 1, y: 1 } })
  for (let i = 0; i < 40; i++) {
    await page.keyboard.press('Tab')
    if (await jump.evaluate((e) => e === document.activeElement)) break
  }
  await expect(jump).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(page).toHaveURL(/#thread$/)
  await page.keyboard.press('Tab')
  expect(await page.evaluate(() => document.activeElement?.closest('#thread') !== null)).toBe(true)
  await expect(threadOf(page).getByRole('link', { name: 'the docs' })).toBeFocused()

  // Walk the rest of the page: an entry itself is never a stop.
  const stops: boolean[] = []
  for (let i = 0; i < 60; i++) {
    await page.keyboard.press('Tab')
    stops.push(await page.evaluate(() => document.activeElement?.matches('li.ao-entry') ?? false))
  }
  expect(stops.some(Boolean)).toBe(false)
})

test('no sideways page scroll at 390, 768 and 1280 with a 400-character unbroken summary, a 12-column table in What was verified, and every handoff field open in the Move form', async ({ page }) => {
  const id = runId()
  await signedIn(page)
  const slug = await newProject(page, `E2E Thread Widths ${id}`)
  await seedCards(slug, [{ title: `Wide ${id}`, stage: 'refining', ...READY }])
  const cols = Array.from({ length: 12 }, (_, i) => `Column ${i + 1}`)
  const table = [`| ${cols.join(' | ')} |`, `|${cols.map(() => '---').join('|')}|`, `| ${cols.map((_, i) => `cell number ${i + 1}`).join(' | ')} |`].join('\n')
  const long = 'u'.repeat(400)
  await seedHistory(slug, 1, [
    { kind: 'create', from: null, to: 'backlog' },
    { kind: 'move', from: 'backlog', to: 'refining', note: long, verified: table, notVerified: `\`${long}\``, changesMade: `[${long}](https://example.test/${long})`, nextStep: long },
  ])
  for (const width of [390, 768, 1280]) {
    await page.setViewportSize({ width, height: 900 })
    await page.goto(`/projects/${slug}/cards/1`)
    await actionsOf(page).locator('summary', { hasText: /^Move/ }).click()
    await openHandoff(moveForm(page))
    await openHandoff(sendForm(page))
    await moveForm(page).getByLabel(FIELD_LABEL[0]).fill(long)
    await expect(threadOf(page)).toBeVisible()
    expect(await sideways(page), `${width}px`).toBeLessThanOrEqual(0)
  }
})
