import { expect, test as base, type Browser, type Locator, type Page } from '@playwright/test'
import { cardRow, seedHistory } from './support/card-actions.ts'
import { seedCards } from './support/cards.ts'
import { E2E_ORIGIN } from './support/local-stack.ts'
import { addAgentMember } from './support/live.ts'
import { createPerson } from './support/non-owner.ts'
import { pressAndWait, pressPlain } from './support/press.ts'
import { runId, signInAsOwner, signInWith } from './support/session.ts'
import { stageChangesOf } from './support/stage-change.ts'
import { disableUser, entryRows, roleNames } from './support/thread-write.ts'

// Browser tests for writing in a card's thread (specs/features/threads.md, "Writing"): the writing box, Answer, Withdraw and Remove text, with
// what the database holds checked after each step. Nothing resets the database between runs, so every project name carries an id made
// for this run and every test works in a project of its own.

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

const alertOf = (scope: Page | Locator) => scope.locator('[role="alert"]:not(#__next-route-announcer__)')
const status = (page: Page) => page.locator('[role="status"]:not([data-ui-sdk-announcer])')
const actionsOf = (page: Page) => page.getByRole('region', { name: 'Actions', exact: true })
const threadOf = (page: Page) => page.getByRole('region', { name: 'Thread', exact: true })
const entryOf = (page: Page, n: number) => threadOf(page).locator(`#m${n}`)
const composerOf = (page: Page) => threadOf(page).locator('form[data-form="thread-composer"]')
const sideways = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)

const FULL = {
  problem: 'People cannot see what is on a card.\nThey open the board and guess.',
  technicalApproach: 'A server-rendered page.',
  testPlan: 'Browser tests.',
  qaPlan: 'Open it on a phone.',
  releaseNotes: 'Ships with the next deploy. Roll back by reverting.',
}
const READY = { priority: 'high' as const, texts: FULL, criteria: ['The page shows the actions.'] }

/** A project with one card (#1) that is ready to be sent for approval, in the stage given. */
async function projectWithCard(page: Page, name: string, stage: 'refining' | 'awaiting-approval' | 'backlog' = 'refining', over: { archived?: boolean } = {}) {
  const id = runId()
  await signedIn(page)
  const slug = await newProject(page, `E2E TW ${name} ${id}`)
  await seedCards(slug, [{ title: `${name} ${id}`, stage, ...READY, ...over }])
  await page.goto(`/projects/${slug}/cards/1`)
  return slug
}

type Posted = { kind?: 'comment' | 'question'; body: string; to?: string; blocking?: boolean }

/** Fills the writing box and presses Post (with scripts on: waits for the action's own answer). */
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

const blockedSentence = (n: number, what: 'moving the card forward' | 'approving the card') =>
  `This card has an open blocking question (m${n}). Answer or withdraw it before ${what}.`

// ---------------------------------------------------------------- 1

test('posts a comment in Markdown with a tag: it is the newest entry, the status says Posted as mN and Tagged, focus is on the status, and the database stores the tag', async ({ page }) => {
  const slug = await projectWithCard(page, 'Comment')
  const before = (await entryRows(slug, 1)).length
  await expect(threadOf(page).getByRole('heading', { name: 'Write in the thread', level: 4 })).toBeVisible()
  await expect(composerOf(page).getByLabel('Comment', { exact: true })).toBeChecked()
  // The question's fields are hidden while Comment is chosen.
  await expect(composerOf(page).getByLabel('Question for')).toBeHidden()
  await expect(composerOf(page).getByLabel(/^Blocking:/)).toBeHidden()

  const box = await post(page, { body: 'This is **fine** for now.\n\n- one\n- two\n\nAsking @qa to look.' })
  const n = before + 1
  await expect(status(page)).toHaveText(`Posted as m${n}. Tagged @qa.`)
  // One inline sentence: the link and the full stop are not separate flex items of the callout (they would be spaced apart).
  expect(await status(page).evaluate((e) => ({ children: e.children.length, text: e.textContent }))).toEqual({ children: 1, text: `Posted as m${n}. Tagged @qa.` })
  await expect(status(page)).toBeFocused()
  await expect(status(page).getByRole('link', { name: `m${n}` })).toHaveAttribute('href', `#m${n}`)
  const last = threadOf(page).locator('li.ao-entry').last()
  await expect(last).toHaveAttribute('id', `m${n}`)
  await expect(last.locator('h4')).toHaveText(`m${n} Comment`)
  await expect(last.locator('strong')).toHaveText('fine')
  await expect(last.locator('li')).toHaveText(['one', 'two'])
  await expect(last.locator('.ao-entry-tags')).toHaveText(/^Tagged: .+ \(role\)$/)
  // The box is emptied and back at Comment.
  await expect(box.getByLabel(/^Message/)).toHaveValue('')
  await expect(box.getByLabel('Comment', { exact: true })).toBeChecked()
  const rows = await entryRows(slug, 1)
  expect(rows.at(-1)).toMatchObject({ number: n, kind: 'comment', blocking: false, to: null, tags: ['qa'], closedHow: null })
  expect(rows.at(-1)?.body).toContain('**fine**')
})

test('a comment that tags an agent member by a handle typed with a capital letter names it in lowercase', async ({ page }) => {
  const slug = await projectWithCard(page, 'Tag agent')
  const agentName = `E2E Tag Agent ${runId()}`
  const handle = await addAgentMember(slug, agentName)
  await page.goto(`/projects/${slug}/cards/1`)
  const typed = handle.charAt(0).toUpperCase() + handle.slice(1)
  expect(typed).not.toBe(handle)
  const before = (await entryRows(slug, 1)).length

  const box = await post(page, { body: `Over to @${typed}\n- a list item` })
  const n = before + 1
  await expect(status(page)).toHaveText(`Posted as m${n}. Tagged @${handle}.`)
  const last = entryOf(page, n)
  await expect(last.locator('.ao-entry-tags')).toHaveText(`Tagged: ${agentName} (@${handle})`)
  await expect(last.locator('li')).toHaveText('a list item')
  await expect(box.getByLabel(/^Message/)).toHaveValue('')
  expect((await entryRows(slug, 1)).at(-1)?.tags).toEqual([handle])
})

// ---------------------------------------------------------------- 2

test('a blocking question to the Approver makes Send for approval refuse and name it; after the answer the card goes to Awaiting approval', async ({ page }) => {
  const slug = await projectWithCard(page, 'Block send')
  await post(page, { kind: 'question', body: 'Is the scope **right**?', to: 'Approver', blocking: true })
  await expect(status(page)).toHaveText('Posted as m1.')
  const q = entryOf(page, 1)
  await expect(q.locator('h4')).toHaveText('m1 Question to Approver')
  await expect(q.locator('.ao-badge')).toHaveText(['Open', 'Blocking'])
  expect((await entryRows(slug, 1))[0]).toMatchObject({ kind: 'question', blocking: true, to: 'approver', closedHow: null })

  const send = actionsOf(page).locator('form[data-form="send-for-approval"]')
  await pressAndWait(page, send.getByRole('button', { name: 'Send for approval' }))
  await expect(alertOf(send)).toHaveText(blockedSentence(1, 'moving the card forward'))
  expect((await cardRow(slug, 1)).stage).toBe('refining')

  await q.locator('summary', { hasText: /^Answer/ }).click()
  await q.getByLabel(/^Answer to m1/).fill('Yes, **it is**.')
  await q.getByRole('button', { name: 'Post answer to m1' }).click()
  await expect(page).toHaveURL(/\?done=answered&entry=1#thread-status$/)
  await expect(status(page)).toHaveText('m1 is answered by m2.')
  await expect(status(page)).toBeFocused()
  await expect(entryOf(page, 1)).toContainText('Answered in m2 by')
  await expect(entryOf(page, 1)).toContainText('Was blocking.')
  await expect(entryOf(page, 1).locator('.ao-badge')).toHaveCount(0)
  await expect(entryOf(page, 2).locator('h4')).toHaveText('m2 Answer to m1')
  await expect(entryOf(page, 2).locator('strong')).toHaveText('it is')
  const rows = await entryRows(slug, 1)
  expect(rows[0]).toMatchObject({ closedHow: 'answered', closedAnswer: 2 })
  expect(rows[1]).toMatchObject({ kind: 'answer' })

  await actionsOf(page).getByRole('button', { name: 'Send for approval' }).click()
  await expect(status(page)).toHaveText('Card #1 moved from Refining to Awaiting approval.')
  expect((await cardRow(slug, 1)).stage).toBe('awaiting-approval')
})

// ---------------------------------------------------------------- 3

test('a blocking question stops Approve; withdrawing it lets the approval through, and the question reads Withdrawn', async ({ page }) => {
  const slug = await projectWithCard(page, 'Block approve', 'awaiting-approval')
  await post(page, { kind: 'question', body: 'Hold on?', to: 'Approver', blocking: true })
  await expect(status(page)).toHaveText('Posted as m1.')
  await pressAndWait(page, actionsOf(page).getByRole('button', { name: 'Approve', exact: true }))
  await expect(alertOf(actionsOf(page))).toHaveText(blockedSentence(1, 'approving the card'))
  expect((await cardRow(slug, 1)).stage).toBe('awaiting-approval')

  const q = entryOf(page, 1)
  await q.locator('summary', { hasText: /^Withdraw/ }).click()
  await expect(q).toContainText('Withdraw m1? It stays in the thread, marked withdrawn. It no longer stops moves forward.')
  await q.getByRole('button', { name: 'Yes, withdraw m1' }).click()
  await expect(page).toHaveURL(/\?done=withdrawn&entry=1#thread-status$/)
  await expect(status(page)).toHaveText('m1 is withdrawn.')
  await expect(status(page)).toBeFocused()
  await expect(entryOf(page, 1)).toContainText('Withdrawn by')
  await expect(entryOf(page, 1).locator('summary', { hasText: /^(Answer|Withdraw)/ })).toHaveCount(0)
  expect((await entryRows(slug, 1))[0]).toMatchObject({ closedHow: 'withdrawn', closedAnswer: null })

  await actionsOf(page).getByRole('button', { name: 'Approve', exact: true }).click()
  await expect(status(page)).toHaveText('Card #1 was approved and moved from Awaiting approval to Ready.')
  expect((await cardRow(slug, 1)).stage).toBe('ready')
})

// ---------------------------------------------------------------- 4

test('with a blocking question open, a move back is allowed and the question stays open', async ({ page }) => {
  const slug = await projectWithCard(page, 'Block back')
  await post(page, { kind: 'question', body: 'Still open?', to: 'Product', blocking: true })
  await expect(status(page)).toHaveText('Posted as m1.')
  await actionsOf(page).locator('summary', { hasText: /^Move/ }).click()
  await actionsOf(page).getByLabel(/^Move to stage/).selectOption({ label: 'Backlog' })
  await actionsOf(page).getByRole('button', { name: /^Move card/ }).click()
  await expect(status(page)).toHaveText('Card #1 moved from Refining to Backlog.')
  expect((await cardRow(slug, 1)).stage).toBe('backlog')
  expect((await entryRows(slug, 1)).find((r) => r.kind === 'question')).toMatchObject({ closedHow: null, blocking: true })
  await expect(threadOf(page).locator('li[data-kind="question"] .ao-badge')).toHaveText(['Open', 'Blocking'])
})

// ---------------------------------------------------------------- 5

test('refusals keep what was typed and focus the field: an empty message, a question for nobody, 10,001 characters, a body of only U+2800', async ({ page }) => {
  const slug = await projectWithCard(page, 'Refusals')
  const url = page.url()
  const count = async () => (await entryRows(slug, 1)).length

  // A message of spaces passes the browser's own `required` and is refused by the server.
  let box = await post(page, { body: '   ' })
  let body = box.getByLabel(/^Message/)
  await expect(box).toContainText('Write something')
  await expect(body).toHaveAttribute('aria-invalid', 'true')
  await expect(body).toBeFocused()
  await expect(body).toHaveValue('   ')
  expect(await count()).toBe(0)

  // A question for nobody: the select is marked, focused, and the text and the choices are kept.
  await page.goto(url)
  box = await post(page, { kind: 'question', body: 'Who is this for?', to: 'Choose who it is for', blocking: true })
  const to = box.getByLabel('Question for')
  await expect(box).toContainText('Choose who the question is for')
  await expect(to).toHaveAttribute('aria-invalid', 'true')
  await expect(to).toBeFocused()
  await expect(box.getByLabel(/^Message/)).toHaveValue('Who is this for?')
  await expect(box.getByLabel('Question', { exact: true })).toBeChecked()
  await expect(box.getByLabel(/^Blocking:/)).toBeChecked()
  expect(await count()).toBe(0)

  // 10,001 characters. Set in one step: typing that many would take minutes.
  await page.goto(url)
  box = composerOf(page)
  const long = 'x'.repeat(10001)
  await box.getByLabel(/^Message/).evaluate((field, text) => {
    ;(field as HTMLTextAreaElement).value = text
  }, long)
  await pressAndWait(page, box.getByRole('button', { name: 'Post', exact: true }))
  body = box.getByLabel(/^Message/)
  await expect(box).toContainText('Use 10000 characters or fewer')
  await expect(body).toHaveAttribute('aria-invalid', 'true')
  await expect(body).toBeFocused()
  expect(await body.inputValue()).toHaveLength(10001)
  expect(await count()).toBe(0)

  // A body of only a braille blank: no visible character.
  await page.goto(url)
  box = await post(page, { body: '\u2800\u2800' })
  await expect(box).toContainText('Write something')
  await expect(box.getByLabel(/^Message/)).toBeFocused()
  await expect(box.getByLabel(/^Message/)).toHaveValue('\u2800\u2800')
  expect(await count()).toBe(0)

  // Corrected, the same box goes through (click, select all, type: see e2e/thread.spec.ts on a kept field).
  const kept = box.getByLabel(/^Message/)
  await kept.click()
  await page.keyboard.press('ControlOrMeta+a')
  await page.keyboard.type('A visible message.')
  await pressAndWait(page, box.getByRole('button', { name: 'Post', exact: true }))
  await expect(status(page)).toHaveText('Posted as m1.')
  expect(await count()).toBe(1)
})

// ---------------------------------------------------------------- 6

test('the addressee list holds the roles, the enabled members with the asker marked (you), and no disabled member', async ({ page }) => {
  const id = runId()
  await signedIn(page)
  const slug = await newProject(page, `E2E TW List ${id}`)
  await seedCards(slug, [{ title: `List ${id}`, stage: 'refining', ...READY }])
  const active = await createPerson(slug)
  const gone = await createPerson(slug)
  try {
    await disableUser(gone.handle)
    await page.goto(`/projects/${slug}/cards/1`)
    await composerOf(page).getByLabel('Question', { exact: true }).check()
    const select = composerOf(page).getByLabel('Question for')
    await expect(select.locator('option').first()).toHaveText('Choose who it is for')
    await expect(select).toHaveValue('')
    expect(await select.locator('optgroup[label="Roles"] option').allTextContents()).toEqual(await roleNames(slug))
    const people = await select.locator('optgroup[label="People and agents"] option').allTextContents()
    expect(people.filter((p) => p.endsWith(' (you)'))).toHaveLength(1)
    expect(people).toContain(`${active.displayName} (@${active.handle})`)
    expect(people.join('\n')).not.toContain(gone.handle)
    // The disabled member was a member: the data layer refuses them too, so the list and the check agree.
    await expect(select.locator(`option:has-text("${gone.handle}")`)).toHaveCount(0)
  } finally {
    await active.remove()
    await gone.remove()
  }
})

// ---------------------------------------------------------------- 7

test('an answer to a question already answered in another tab is refused with the answer\'s sentence, the text kept, and no second answer written', async ({ page }) => {
  const slug = await projectWithCard(page, 'Two tabs')
  await post(page, { kind: 'question', body: 'Which one?', to: 'Developer' })
  await expect(status(page)).toHaveText('Posted as m1.')
  const other = await page.context().newPage()
  await other.goto(page.url())
  await entryOf(other, 1).locator('summary', { hasText: /^Answer/ }).click()
  await entryOf(page, 1).locator('summary', { hasText: /^Answer/ }).click()

  await entryOf(page, 1).getByLabel(/^Answer to m1/).fill('The first.')
  await entryOf(page, 1).getByRole('button', { name: 'Post answer to m1' }).click()
  await expect(status(page)).toHaveText('m1 is answered by m2.')

  const form = entryOf(other, 1).locator('form[data-form="answer-m1"]')
  await form.getByLabel(/^Answer to m1/).fill('The second, typed in the stale tab.')
  await pressAndWait(other, form.getByRole('button', { name: 'Post answer to m1' }))
  await expect(alertOf(form)).toHaveText('This question was already answered. Reload the page to see the answer.')
  await expect(alertOf(form).locator('p')).toBeFocused()
  await expect(form.getByLabel(/^Answer to m1/)).toHaveValue('The second, typed in the stale tab.')
  const rows = await entryRows(slug, 1)
  expect(rows.filter((r) => r.kind === 'answer')).toHaveLength(1)
  expect(rows[0]).toMatchObject({ closedHow: 'answered', closedAnswer: 2 })
  await other.close()
})

// ---------------------------------------------------------------- 8

test('the owner removes the text of a comment, a handoff and an open blocking question; the question is withdrawn and no longer blocks', async ({ page }) => {
  const slug = await projectWithCard(page, 'Remove', 'backlog')
  // m1: a move with a summary (a handoff that holds text).
  await actionsOf(page).locator('summary', { hasText: /^Move/ }).click()
  await actionsOf(page).getByLabel(/^Move to stage/).selectOption({ label: 'Refining' })
  await actionsOf(page).locator('details.ao-handoff-fields summary').click()
  await actionsOf(page).getByLabel(/^Summary/).fill('Pulled into Refining with a note.')
  await actionsOf(page).getByRole('button', { name: /^Move card/ }).click()
  await expect(status(page)).toHaveText('Card #1 moved from Backlog to Refining.')
  await post(page, { body: 'A comment to remove.' }) // m2
  await post(page, { kind: 'question', body: 'A blocking question to remove.', to: 'Approver', blocking: true }) // m3
  await expect(status(page)).toHaveText('Posted as m3.')

  // The comment.
  await entryOf(page, 2).locator('summary', { hasText: /^Remove text/ }).click()
  await expect(entryOf(page, 2)).toContainText('Remove the text of m2? The entry stays and says who removed its text and when. This cannot be undone.')
  await expect(entryOf(page, 2)).not.toContainText('It also withdraws the question')
  await entryOf(page, 2).getByRole('button', { name: 'Yes, remove the text of m2' }).click()
  await expect(status(page)).toHaveText('The text of m2 is removed.')
  await expect(status(page)).toBeFocused()
  await expect(entryOf(page, 2)).toContainText('Text removed by')
  await expect(entryOf(page, 2)).not.toContainText('A comment to remove.')
  expect((await entryRows(slug, 1))[1]).toMatchObject({ removed: true, body: null })

  // The handoff.
  await entryOf(page, 1).locator('summary', { hasText: /^Remove text/ }).click()
  await expect(entryOf(page, 1)).toContainText('All its handoff texts are removed.')
  await entryOf(page, 1).getByRole('button', { name: 'Yes, remove the text of m1' }).click()
  await expect(status(page)).toHaveText('The text of m1 is removed.')
  await expect(entryOf(page, 1)).not.toContainText('Pulled into Refining')
  const { changes } = await stageChangesOf(slug, 1)
  expect(changes.at(-1)).toMatchObject({ kind: 'move', note: null, verified: null, notVerified: null, changesMade: null, nextStep: null })

  // The open blocking question: removed, withdrawn, and it no longer blocks.
  await expect(actionsOf(page).locator('form[data-form="send-for-approval"]')).toBeVisible()
  await entryOf(page, 3).locator('summary', { hasText: /^Remove text/ }).click()
  await expect(entryOf(page, 3)).toContainText('It also withdraws the question.')
  await entryOf(page, 3).getByRole('button', { name: 'Yes, remove the text of m3' }).click()
  await expect(status(page)).toHaveText('The text of m3 is removed.')
  await expect(entryOf(page, 3)).toContainText('Withdrawn by')
  await expect(entryOf(page, 3)).toContainText('Text removed by')
  await expect(entryOf(page, 3).locator('summary')).toHaveCount(0)
  expect((await entryRows(slug, 1))[2]).toMatchObject({ removed: true, body: null, closedHow: 'withdrawn' })
  await actionsOf(page).getByRole('button', { name: 'Send for approval' }).click()
  await expect(status(page)).toHaveText('Card #1 moved from Refining to Awaiting approval.')
})

// ---------------------------------------------------------------- 9

test('an archived card has no writing box and no Answer or Withdraw, and the owner can still remove text', async ({ page }) => {
  const slug = await projectWithCard(page, 'Archived')
  await post(page, { kind: 'question', body: 'Archive me.', to: 'Approver', blocking: true })
  await expect(status(page)).toHaveText('Posted as m1.')
  await actionsOf(page).locator('summary', { hasText: /^Archive/ }).click()
  await actionsOf(page).getByRole('button', { name: 'Yes, archive card #1' }).click()
  await expect(status(page)).toHaveText('Card #1 is archived.')

  await expect(composerOf(page)).toHaveCount(0)
  await expect(threadOf(page).getByText('This card is archived, so nothing can be added to its thread.')).toBeVisible()
  const q = entryOf(page, 1)
  await expect(q.locator('summary', { hasText: /^Answer/ })).toHaveCount(0)
  await expect(q.locator('summary', { hasText: /^Withdraw/ })).toHaveCount(0)
  await q.locator('summary', { hasText: /^Remove text/ }).click()
  await q.getByRole('button', { name: 'Yes, remove the text of m1' }).click()
  await expect(status(page)).toHaveText('The text of m1 is removed.')
  expect((await entryRows(slug, 1)).find((r) => r.kind === 'question')).toMatchObject({ removed: true, body: null, closedHow: 'withdrawn' })
  expect((await cardRow(slug, 1)).archived).toBe(true)
})

// ---------------------------------------------------------------- 10

test('a reader sees questions, answers and tags, and no writing box or tools', async ({ page, browser }) => {
  const slug = await projectWithCard(page, 'Reader')
  await post(page, { kind: 'question', body: 'For @qa to see?', to: 'Developer', blocking: true })
  await entryOf(page, 1).locator('summary', { hasText: /^Answer/ }).click()
  await entryOf(page, 1).getByLabel(/^Answer to m1/).fill('Seen.')
  await entryOf(page, 1).getByRole('button', { name: 'Post answer to m1' }).click()
  await expect(status(page)).toHaveText('m1 is answered by m2.')
  await post(page, { kind: 'question', body: 'Still open?', to: 'Developer' })

  const reader = await createPerson(slug)
  const context = await browser.newContext({ baseURL: E2E_ORIGIN })
  try {
    const read = await context.newPage()
    await read.goto('/projects')
    await signInWith(read, reader.email, reader.password)
    await expect(read.getByRole('button', { name: 'Sign out' })).toBeVisible()
    await read.goto(`/projects/${slug}/cards/1`)
    await expect(entryOf(read, 1).locator('h4')).toHaveText('m1 Question to Developer')
    await expect(entryOf(read, 1)).toContainText('Answered in m2 by')
    await expect(entryOf(read, 1).locator('.ao-entry-tags')).toContainText('(role)')
    await expect(entryOf(read, 2).locator('h4')).toHaveText('m2 Answer to m1')
    await expect(entryOf(read, 3).locator('.ao-badge')).toHaveText(['Open'])
    await expect(threadOf(read).locator('summary')).toHaveCount(0)
    await expect(threadOf(read).locator('form')).toHaveCount(0)
    await expect(threadOf(read).getByText('Write in the thread')).toHaveCount(0)
    await expect(threadOf(read).getByText('archived')).toHaveCount(0)
  } finally {
    await context.close()
    await reader.remove()
  }
})

// ---------------------------------------------------------------- 11

/** A browser context with scripts off that reuses the owner's session. Short timeouts: a post that never finishes fails in seconds. */
async function plainContext(browser: Browser, page: Page) {
  const context = await browser.newContext({ javaScriptEnabled: false, storageState: await page.context().storageState(), baseURL: E2E_ORIGIN })
  context.setDefaultTimeout(10_000)
  context.setDefaultNavigationTimeout(10_000)
  return context
}

test('with JavaScript off: comment, blocking question, Send for approval refused, answer, send, withdraw, remove, and a refused post that keeps its text', async ({ page, browser }) => {
  const slug = await projectWithCard(page, 'No JS')
  const context = await plainContext(browser, page)
  try {
    const plain = await context.newPage()
    await plain.goto(`/projects/${slug}/cards/1`)

    // A comment: the post returns the page with the answer in it and the new entry in the list.
    let box = composerOf(plain)
    await box.getByLabel(/^Message/).fill('A plain comment @qa')
    await pressPlain(plain, box.getByRole('button', { name: 'Post', exact: true }))
    await expect(status(plain)).toHaveText('Posted as m1. Tagged @qa.')
    await expect(entryOf(plain, 1).locator('h4')).toHaveText('m1 Comment')

    // A refused post keeps its text and its choices.
    box = composerOf(plain)
    await box.getByLabel('Question', { exact: true }).check()
    await box.getByLabel(/^Message/).fill('Who?')
    await box.getByLabel(/^Blocking:/).check()
    await pressPlain(plain, box.getByRole('button', { name: 'Post', exact: true }))
    await expect(composerOf(plain)).toContainText('Choose who the question is for')
    await expect(composerOf(plain).getByLabel(/^Message/)).toHaveValue('Who?')
    await expect(composerOf(plain).getByLabel('Question', { exact: true })).toBeChecked()
    await expect(composerOf(plain).getByLabel(/^Blocking:/)).toBeChecked()
    expect(await entryRows(slug, 1)).toHaveLength(1)

    // The blocking question.
    box = composerOf(plain)
    await box.getByLabel('Question for').selectOption({ label: 'Approver' })
    await pressPlain(plain, box.getByRole('button', { name: 'Post', exact: true }))
    await expect(status(plain)).toHaveText('Posted as m2.')
    await expect(entryOf(plain, 2).locator('.ao-badge')).toHaveText(['Open', 'Blocking'])

    // Send for approval is refused with the question named.
    const send = actionsOf(plain).locator('form[data-form="send-for-approval"]')
    await pressPlain(plain, send.getByRole('button', { name: 'Send for approval' }))
    await expect(alertOf(actionsOf(plain))).toContainText(blockedSentence(2, 'moving the card forward'))
    expect((await cardRow(slug, 1)).stage).toBe('refining')

    // Answer: a native disclosure, a post, and the redirect to the checked note.
    const q = entryOf(plain, 2)
    await q.locator('summary', { hasText: /^Answer/ }).click()
    await q.getByLabel(/^Answer to m2/).fill('Plain answer.')
    await pressPlain(plain, q.getByRole('button', { name: 'Post answer to m2' }))
    await expect(plain).toHaveURL(/\?done=answered&entry=2#thread-status$/)
    await expect(status(plain)).toHaveText('m2 is answered by m3.')
    await pressPlain(plain, actionsOf(plain).locator('form[data-form="send-for-approval"]').getByRole('button', { name: 'Send for approval' }))
    await expect(status(plain)).toHaveText('Card #1 moved from Refining to Awaiting approval.')
    expect((await cardRow(slug, 1)).stage).toBe('awaiting-approval')

    // Withdraw and remove.
    box = composerOf(plain)
    await box.getByLabel('Question', { exact: true }).check()
    await box.getByLabel('Question for').selectOption({ label: 'Developer' })
    await box.getByLabel(/^Message/).fill('To be withdrawn')
    await pressPlain(plain, box.getByRole('button', { name: 'Post', exact: true }))
    // Without scripts the card's own sentence ("Card #1 moved ...") from the earlier move stays in the address, so two statuses are on the page.
    await expect(status(plain).filter({ hasText: /^Posted as/ })).toHaveText('Posted as m5.')
    await entryOf(plain, 5).locator('summary', { hasText: /^Withdraw/ }).click()
    await pressPlain(plain, entryOf(plain, 5).getByRole('button', { name: 'Yes, withdraw m5' }))
    await expect(status(plain)).toHaveText('m5 is withdrawn.')
    await entryOf(plain, 1).locator('summary', { hasText: /^Remove text/ }).click()
    await pressPlain(plain, entryOf(plain, 1).getByRole('button', { name: 'Yes, remove the text of m1' }))
    await expect(status(plain)).toHaveText('The text of m1 is removed.')
    const rows = await entryRows(slug, 1)
    expect(rows.map((r) => [r.number, r.kind, r.closedHow, r.removed])).toEqual([
      [1, 'comment', null, true],
      [2, 'question', 'answered', false],
      [3, 'answer', null, false],
      [4, 'handoff', null, false],
      [5, 'question', 'withdrawn', false],
    ])
  } finally {
    await context.close()
  }
})

// ---------------------------------------------------------------- 12

test('keyboard only: post a question, open Answer, answer; focus lands on each status', async ({ page }) => {
  const slug = await projectWithCard(page, 'Keyboard')
  const box = composerOf(page)
  await box.getByLabel('Comment', { exact: true }).focus()
  await page.keyboard.press('ArrowRight') // radios: the arrow moves the choice
  await expect(box.getByLabel('Question', { exact: true })).toBeChecked()
  await page.keyboard.press('Tab')
  await expect(box.getByLabel(/^Message/)).toBeFocused()
  await page.keyboard.type('Can the keyboard do this?')
  await page.keyboard.press('Tab')
  await expect(box.getByLabel('Question for')).toBeFocused()
  await page.keyboard.type('Approver')
  await expect(box.getByLabel('Question for').locator('option:checked')).toHaveText('Approver')
  await page.keyboard.press('Tab')
  await expect(box.getByLabel(/^Blocking:/)).toBeFocused()
  await page.keyboard.press('Space')
  await expect(box.getByLabel(/^Blocking:/)).toBeChecked()
  await page.keyboard.press('Tab')
  await expect(box.getByRole('button', { name: 'Post', exact: true })).toBeFocused()
  const posted = page.waitForResponse((r) => r.request().method() === 'POST' && 'next-action' in r.request().headers())
  await page.keyboard.press('Enter')
  await posted
  await expect(status(page)).toHaveText('Posted as m1.')
  await expect(status(page)).toBeFocused()
  expect((await entryRows(slug, 1))[0]).toMatchObject({ kind: 'question', blocking: true, to: 'approver' })

  const summary = entryOf(page, 1).locator('summary', { hasText: /^Answer/ })
  await summary.focus()
  await page.keyboard.press('Enter')
  await page.keyboard.press('Tab')
  await expect(entryOf(page, 1).getByLabel(/^Answer to m1/)).toBeFocused()
  await page.keyboard.type('Yes it can.')
  await page.keyboard.press('Tab')
  await expect(entryOf(page, 1).getByRole('button', { name: 'Post answer to m1' })).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(status(page)).toHaveText('m1 is answered by m2.')
  await expect(status(page)).toBeFocused()
  expect((await entryRows(slug, 1))[0]).toMatchObject({ closedHow: 'answered', closedAnswer: 2 })
})

// ---------------------------------------------------------------- 13

test('made-up ?done= and ?entry= addresses never state something false', async ({ page }) => {
  const slug = await projectWithCard(page, 'Addresses')
  await post(page, { body: 'A plain comment.' }) // m1
  await post(page, { kind: 'question', body: 'Open one', to: 'Developer' }) // m2
  await post(page, { kind: 'question', body: 'To be answered', to: 'Developer' }) // m3
  await entryOf(page, 3).locator('summary', { hasText: /^Answer/ }).click()
  await entryOf(page, 3).getByLabel(/^Answer to m3/).fill('Done.')
  await entryOf(page, 3).getByRole('button', { name: 'Post answer to m3' }).click()
  await expect(status(page)).toHaveText('m3 is answered by m4.')
  const base = `/projects/${slug}/cards/1`
  const none = [
    '?done=answered&entry=2', // an open question
    '?done=withdrawn&entry=2',
    '?done=withdrawn&entry=3', // answered, not withdrawn
    '?done=removed&entry=1', // never removed
    '?done=removed&entry=99',
    '?done=answered&entry=abc',
    '?done=answered&entry=0',
    '?done=bogus&entry=1',
    '?done=answered&done=removed&entry=3',
    '?done=answered&entry=3&entry=2',
    '?done=answered',
    '?entry=3',
    '?done=answered&entry=1', // a comment
  ]
  for (const query of none) {
    await page.goto(`${base}${query}`)
    await expect(threadOf(page).locator('li.ao-entry')).toHaveCount(4)
    await expect(status(page), query).toHaveCount(0)
    await expect(page.locator('#thread-status'), query).toHaveCount(0)
  }
  // The one true address says its fact.
  await page.goto(`${base}?done=answered&entry=3#thread-status`)
  await expect(status(page)).toHaveText('m3 is answered by m4.')
})

// ---------------------------------------------------------------- 14

test('on an earlier page the writing box is a link to the latest entries', async ({ page }) => {
  const slug = await projectWithCard(page, 'Earlier', 'backlog')
  await seedHistory(
    slug,
    1,
    Array.from({ length: 105 }, (_, i) => ({ kind: 'move' as const, from: i % 2 === 0 ? 'backlog' : 'refining', to: i % 2 === 0 ? 'refining' : 'backlog', note: `Move ${i + 1}` })),
  )
  await page.goto(`/projects/${slug}/cards/1`)
  await expect(composerOf(page)).toHaveCount(1)
  await expect(page.getByRole('link', { name: 'Show earlier entries' })).toBeVisible()
  await page.getByRole('link', { name: 'Show earlier entries' }).click()
  await expect(page).toHaveURL(/\?before=\d+#thread$/)
  await expect(composerOf(page)).toHaveCount(0)
  const link = threadOf(page).getByRole('link', { name: 'Write in the thread' })
  await expect(link).toHaveAttribute('href', `/projects/${slug}/cards/1#thread`)
  await link.click()
  await expect(page).not.toHaveURL(/before=/)
  await expect(composerOf(page)).toBeVisible()
})

// ---------------------------------------------------------------- 15

test('no sideways scroll at 390, 768 and 1280 with the writing box, an open Answer and a long unbroken question', async ({ page }) => {
  const slug = await projectWithCard(page, 'Sideways')
  await post(page, { kind: 'question', body: `${'Unbroken'.repeat(40)} and https://example.test/${'a'.repeat(200)}`, to: 'Approver', blocking: true })
  await expect(status(page)).toHaveText('Posted as m1.')
  await entryOf(page, 1).locator('summary', { hasText: /^Answer/ }).click()
  await entryOf(page, 1).getByLabel(/^Answer to m1/).fill('b'.repeat(300))
  await composerOf(page).getByLabel('Question', { exact: true }).check()
  await composerOf(page).getByLabel(/^Message/).fill('c'.repeat(300))
  for (const width of [390, 768, 1280]) {
    await page.setViewportSize({ width, height: 900 })
    await page.goto(`/projects/${slug}/cards/1`)
    await entryOf(page, 1).locator('summary', { hasText: /^Answer/ }).click()
    await composerOf(page).getByLabel('Question', { exact: true }).check()
    await expect(composerOf(page).getByLabel('Question for')).toBeVisible()
    expect(await sideways(page), `${width}px`).toBe(0)
  }
  await entryOf(page, 1).locator('summary', { hasText: /^Remove text/ }).click()
  expect(await sideways(page)).toBe(0)
})

// ---------------------------------------------------------------- 16

test('after a thread action the page has exactly one status, even after a refused move in the panel', async ({ page }) => {
  const slug = await projectWithCard(page, 'One status')
  await post(page, { kind: 'question', body: 'Blocks the move', to: 'Approver', blocking: true })
  await expect(status(page)).toHaveCount(1)
  await entryOf(page, 1).locator('summary', { hasText: /^Answer/ }).click()
  await entryOf(page, 1).getByLabel(/^Answer to m1/).fill('Answered.')
  await entryOf(page, 1).getByRole('button', { name: 'Post answer to m1' }).click()
  await expect(page).toHaveURL(/\?done=answered&entry=1#thread-status$/)
  await expect(status(page)).toHaveCount(1)
  await expect(status(page)).toHaveText('m1 is answered by m2.')

  // A refused move in the panel (the card is not ready: the question is answered, so make it fail another way: block it, then move).
  await post(page, { kind: 'question', body: 'Blocks again', to: 'Approver', blocking: true })
  await expect(status(page)).toHaveCount(1)
  await expect(status(page)).toHaveText('Posted as m3.')
  const send = actionsOf(page).locator('form[data-form="send-for-approval"]')
  await pressAndWait(page, send.getByRole('button', { name: 'Send for approval' }))
  await expect(alertOf(send)).toHaveText(blockedSentence(3, 'moving the card forward'))
  await expect(status(page)).toHaveCount(1)
  await expect(status(page)).toHaveText('Posted as m3.')

  // A thread action after a refused move: the note replaces the old statement and the panel starts afresh.
  await entryOf(page, 3).locator('summary', { hasText: /^Withdraw/ }).click()
  await entryOf(page, 3).getByRole('button', { name: 'Yes, withdraw m3' }).click()
  await expect(page).toHaveURL(/\?done=withdrawn&entry=3#thread-status$/)
  await expect(status(page)).toHaveCount(1)
  await expect(status(page)).toHaveText('m3 is withdrawn.')
  await expect(alertOf(actionsOf(page))).toHaveCount(0)

  // And a successful move afterwards: one status again, the card's.
  await actionsOf(page).getByRole('button', { name: 'Send for approval' }).click()
  await expect(status(page)).toHaveCount(1)
  await expect(status(page)).toHaveText('Card #1 moved from Refining to Awaiting approval.')
  expect((await cardRow(slug, 1)).stage).toBe('awaiting-approval')
})

// ---------------------------------------------------------------- 17 to 19: notes carried by the address

test('a comment, then a criterion removed: the removal note is shown and focused, and is the only status', async ({ page }) => {
  await projectWithCard(page, 'Note removed')
  await post(page, { body: 'Before the removal.' })
  await expect(status(page)).toHaveText('Posted as m1.')
  const row = page.locator('#criterion-1')
  await row.locator('summary').filter({ hasText: 'Remove AC1' }).click()
  await row.getByRole('button', { name: 'Yes, remove AC1' }).click()
  await expect(page).toHaveURL(/\?removed=1#criteria-status$/)
  await expect(status(page)).toHaveCount(1)
  await expect(status(page)).toHaveText('AC1 is not on this card.')
  await expect(page.locator('#criteria-status')).toBeFocused()
})

test('a comment, then a card edit saved: the saved note is shown and focused, and is the only status', async ({ page }) => {
  await projectWithCard(page, 'Note saved')
  await post(page, { body: 'Before the edit.' })
  await expect(status(page)).toHaveText('Posted as m1.')
  await page.getByRole('link', { name: 'Edit card #1' }).click()
  await expect(page).toHaveURL(/\/cards\/1\/edit$/)
  await page.getByRole('textbox', { name: 'Problem', exact: true }).fill('A changed problem.')
  await page.getByRole('button', { name: 'Save changes' }).click()
  await expect(page).toHaveURL(/\?saved=\d+#card-status$/)
  await expect(status(page)).toHaveCount(1)
  await expect(page.locator('#card-status')).toBeFocused()
})

test('after a ?did= note an in-place card form shows its own answer as the only status', async ({ page }) => {
  const slug = await projectWithCard(page, 'Note did')
  await actionsOf(page).locator('summary', { hasText: /^Move/ }).click()
  await actionsOf(page).getByLabel(/^Move to stage/).selectOption({ label: 'Backlog' })
  await actionsOf(page).getByRole('button', { name: /^Move card/ }).click()
  await expect(page).toHaveURL(/\?did=stage&v=\d+#card-status$/)
  await expect(status(page)).toHaveText('Card #1 moved from Refining to Backlog.')
  await page.getByLabel('New criterion').fill('A second criterion.')
  await pressAndWait(page, page.getByRole('button', { name: 'Add criterion' }))
  await expect(status(page)).toHaveCount(1)
  await expect(status(page)).toHaveText('AC2 added.')
  await expect(status(page)).toBeFocused()
  expect((await cardRow(slug, 1)).stage).toBe('backlog')
})
