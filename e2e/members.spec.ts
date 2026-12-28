import { expect, test as base, type Locator, type Page } from '@playwright/test'
import { E2E_ORIGIN, TEST_OWNER } from './support/local-stack.ts'
import { createPerson } from './support/non-owner.ts'
import { pressAndWait } from './support/press.ts'
import { runId, signInAsOwner, signInWith } from './support/session.ts'

// Browser tests for the Members screen. Nothing resets the database between runs, so every
// project, agent name and handle carries an id made for this run. Only the owner can sign in
// today, so the read-only view is covered by components/members/members-view.test.tsx.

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

async function signedIn(page: Page) {
  await page.goto('/projects')
  await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible()
  await signInAsOwner(page)
  await expect(page.getByRole('button', { name: 'Sign out' })).toBeVisible()
}

/** Creates a project (the owner becomes its Approver) and opens its Members tab. */
async function newProject(page: Page, name: string): Promise<string> {
  await page.goto('/projects/new')
  await page.getByLabel('Name').fill(name)
  await page.getByRole('button', { name: 'Create project' }).click()
  await expect(page.getByRole('heading', { name, level: 1 })).toBeVisible()
  const slug = new URL(page.url()).pathname.split('/')[2] ?? ''
  await openMembers(page, slug)
  return slug
}

async function openMembers(page: Page, slug: string) {
  await page.goto(`/projects/${slug}/members`)
  await expect(page.getByRole('heading', { name: 'Members', level: 2 })).toBeVisible()
}

const addAgentForm = (page: Page) => page.getByRole('region', { name: 'Add an agent' })
const row = (page: Page, handle: string): Locator => page.getByRole('listitem').filter({ hasText: `@${handle}` })

async function fillAgent(page: Page, v: { name: string; handle: string; kind?: string; roles: string[] }) {
  const form = addAgentForm(page)
  await form.getByLabel('Display name').fill(v.name)
  await form.getByLabel('Handle').fill(v.handle)
  await form.getByLabel('Agent kind').fill(v.kind ?? 'grok')
  for (const role of v.roles) await form.getByLabel(role, { exact: true }).check()
}

async function addAgent(page: Page, v: { name: string; handle: string; kind?: string; roles: string[] }) {
  await fillAgent(page, v)
  await addAgentForm(page).getByRole('button', { name: 'Add agent' }).click()
}

const horizontalOverflow = (page: Page) =>
  page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)

test('the owner adds an agent with two roles and sees it with the stored handle; capitals are lowercased', async ({ page }) => {
  const id = runId()
  await signedIn(page)
  await newProject(page, `E2E Members ${id}`)
  // The owner is the creator: a member with the Approver role.
  await expect(row(page, TEST_OWNER.handle)).toContainText('Roles: Approver')
  await expect(row(page, TEST_OWNER.handle)).toContainText('Person')

  const handle = `bot${id}`
  await addAgent(page, { name: `Robo ${id}`, handle: handle.toUpperCase(), kind: 'claude-code', roles: ['Developer', 'QA'] })
  await expect(page.getByRole('status')).toHaveText(`Added @${handle}.`)
  // Focus moves to the confirmation (the submit button was disabled while the request ran).
  await expect(page.getByRole('status')).toBeFocused()
  const added = row(page, handle)
  await expect(added).toBeVisible()
  await expect(added).toContainText(`Robo ${id}`)
  await expect(added).toContainText('Agent (claude-code)')
  // Roles are listed in the project's role order, not the order they were ticked.
  await expect(added).toContainText('Roles: Developer, QA')
  expect(await added.textContent()).not.toContain(handle.toUpperCase())
  // The form is empty again for the next agent.
  await expect(addAgentForm(page).getByLabel('Handle')).toHaveValue('')
  await expect(addAgentForm(page).getByLabel('Developer')).not.toBeChecked()

  await page.reload()
  await expect(row(page, handle)).toContainText('Roles: Developer, QA')
  await expect(page.getByRole('link', { name: 'Members' })).toHaveAttribute('aria-current', 'page')
})

test('a taken handle and a reserved handle show a field error and keep what was typed', async ({ page }) => {
  const id = runId()
  await signedIn(page)
  await newProject(page, `E2E Dup ${id}`)
  const handle = `dup${id}`
  await addAgent(page, { name: `First ${id}`, handle, roles: ['Developer'] })
  await expect(row(page, handle)).toBeVisible()

  await addAgent(page, { name: `Second ${id}`, handle, kind: 'grok', roles: ['Product', 'QA'] })
  const field = addAgentForm(page).getByLabel('Handle')
  await expect(field).toHaveAttribute('aria-invalid', 'true')
  await expect(field).toHaveAccessibleDescription(/That handle is already taken/)
  await expect(field).toBeFocused()
  await expect(addAgentForm(page).getByLabel('Display name')).toHaveValue(`Second ${id}`)
  await expect(field).toHaveValue(handle)
  await expect(addAgentForm(page).getByLabel('Product')).toBeChecked()
  await expect(addAgentForm(page).getByLabel('QA')).toBeChecked()
  await expect(addAgentForm(page).getByLabel('Developer')).not.toBeChecked()
  await expect(page.getByText(`Second ${id}`, { exact: true })).toHaveCount(0)

  // Editing the field dismisses its error. Look for it in the form only: UI SDK also says a field error in its shared
  // `role="status"` announcer outside the form, and that region keeps the text until its next announcement.
  await field.press('End')
  await field.pressSequentially('x')
  await expect(addAgentForm(page).getByText('That handle is already taken')).toHaveCount(0)
  await expect(field).not.toHaveAccessibleDescription(/That handle is already taken/)

  await field.fill('developer')
  await addAgentForm(page).getByRole('button', { name: 'Add agent' }).click()
  await expect(field).toHaveAccessibleDescription(/That handle is reserved/)
  await expect(addAgentForm(page).getByLabel('Display name')).toHaveValue(`Second ${id}`)
  await expect(field).toHaveValue('developer')

  // No role chosen: the roles field says so.
  await field.fill(`ok${id}`)
  await addAgentForm(page).getByLabel('Product').uncheck()
  await addAgentForm(page).getByLabel('QA').uncheck()
  await addAgentForm(page).getByRole('button', { name: 'Add agent' }).click()
  await expect(addAgentForm(page).getByText('Choose at least one role')).toBeVisible()
  await expect(addAgentForm(page).getByLabel('Product')).toHaveAttribute('aria-invalid', 'true')
})

test('roles can be changed and survive a reload; an agent is disabled after confirming, then enabled', async ({ page }) => {
  const id = runId()
  await signedIn(page)
  const slug = await newProject(page, `E2E Roles ${id}`)
  const handle = `rol${id}`
  await addAgent(page, { name: `Roles Bot ${id}`, handle, roles: ['Developer'] })
  const member = row(page, handle)
  await expect(member).toContainText('Roles: Developer')

  await member.getByText('Change roles').click()
  await expect(member.getByLabel('Developer')).toBeChecked()
  await member.getByLabel('Developer').uncheck()
  await member.getByLabel('QA').check()
  await member.getByLabel('Product').check()
  await member.getByRole('button', { name: 'Save roles' }).click()
  await expect(member.getByRole('status')).toHaveText('Roles saved.')
  await expect(member).toContainText('Roles: Product, QA')
  await page.reload()
  await expect(row(page, handle)).toContainText('Roles: Product, QA')

  // Disable: nothing happens until the confirmation is opened and confirmed.
  const again = row(page, handle)
  await expect(again.getByRole('button', { name: 'Confirm disable' })).not.toBeVisible()
  await again.locator('summary').filter({ hasText: /^Disable/ }).click()
  await expect(again.getByText('This applies in every project')).toBeVisible()
  await expect(again.getByText('Disabled', { exact: true })).toHaveCount(0)
  await again.getByRole('button', { name: 'Confirm disable' }).click()
  // The answer to Disable stays on screen next to Enable, and the answer to Enable replaces it.
  await expect(again.getByRole('status')).toHaveText('Disabled.')
  await expect(again.getByText('Disabled', { exact: true })).toBeVisible()
  await expect(again).toContainText('Roles: Product, QA')
  await page.reload()
  await expect(row(page, handle).getByText('Disabled', { exact: true })).toBeVisible()

  await expect(page.getByRole('button', { name: 'Confirm disable' })).toHaveCount(0)
  await row(page, handle).getByRole('button', { name: 'Enable' }).click()
  await expect(row(page, handle).getByRole('status')).toHaveText('Enabled.')
  await expect(row(page, handle).getByText('Disabled', { exact: true })).toHaveCount(0)
  await expect(row(page, handle).locator('summary').filter({ hasText: /^Disable/ })).toBeVisible()
  await openMembers(page, slug)
  await expect(row(page, handle).getByText('Disabled', { exact: true })).toHaveCount(0)
})

test('an existing agent is added to a second project', async ({ page }) => {
  const id = runId()
  await signedIn(page)
  await newProject(page, `E2E First ${id}`)
  const handle = `shr${id}`
  const name = `Shared Bot ${id}`
  await addAgent(page, { name, handle, roles: ['Developer'] })
  await expect(row(page, handle)).toBeVisible()

  const second = await newProject(page, `E2E Second ${id}`)
  await expect(row(page, handle)).toHaveCount(0)
  const form = page.getByRole('region', { name: 'Add an existing agent' })
  await form.getByLabel('Agent').selectOption({ label: `${name} (@${handle})` })
  await form.getByLabel('QA', { exact: true }).check()
  await form.getByRole('button', { name: 'Add to project' }).click()
  await expect(row(page, handle)).toContainText('Roles: QA')
  await page.reload()
  await expect(row(page, handle)).toContainText('Roles: QA')
  await expect(page).toHaveURL(new RegExp(`/projects/${second}/members$`))
  // It is a member now, so it is no longer offered.
  await expect(page.getByRole('option', { name: `${name} (@${handle})` })).toHaveCount(0)
})

test('removing your own Approver role as the last approver is refused, naming the project', async ({ page }) => {
  const id = runId()
  const projectName = `E2E Approver ${id}`
  await signedIn(page)
  await newProject(page, projectName)
  const owner = row(page, TEST_OWNER.handle)
  await owner.getByText('Change roles').click()
  await owner.getByLabel('Approver').uncheck()
  await owner.getByLabel('Product').check()
  await owner.getByRole('button', { name: 'Save roles' }).click()
  const message = owner.getByRole('alert')
  await expect(message).toContainText('at least one enabled Approver')
  await expect(message).toContainText(projectName)
  // The change was not made, and what was ticked is still ticked.
  await expect(owner.getByLabel('Product')).toBeChecked()
  await page.reload()
  await expect(row(page, TEST_OWNER.handle)).toContainText('Roles: Approver')
})

test('an agent with the Approver role does not count as an approver', async ({ page }) => {
  const id = runId()
  const projectName = `E2E Agent Approver ${id}`
  await signedIn(page)
  await newProject(page, projectName)
  const handle = `apr${id}`
  await addAgent(page, { name: `Approver Bot ${id}`, handle, roles: ['Approver'] })
  // The owner unticks his own Approver: the agent holds it too, but it does not count, so he is refused.
  const owner = row(page, TEST_OWNER.handle)
  await owner.getByText('Change roles').click()
  await owner.getByLabel('Approver').uncheck()
  await owner.getByLabel('Product').check()
  await pressAndWait(page, owner.getByRole('button', { name: 'Save roles' }))
  const message = owner.getByRole('alert')
  await expect(message).toContainText('at least one enabled Approver')
  await expect(message).toContainText(projectName)
  await expect(message).toContainText('An agent with the Approver role does not count.')
  await page.reload()
  await expect(row(page, TEST_OWNER.handle)).toContainText('Roles: Approver')

  // Disabling the agent is never refused as the last approver: it never counted.
  const bot = row(page, handle)
  await bot.locator('summary').filter({ hasText: /^Disable/ }).click()
  await pressAndWait(page, bot.getByRole('button', { name: 'Confirm disable' }))
  await expect(bot.getByRole('status')).toHaveText('Disabled.')
})

// Delays the page's scripts so a form can be used before React has hydrated it.
async function delayScripts(page: Page, ms: number) {
  await page.route('**/_next/static/**/*.js', async (route) => {
    await new Promise((resolve) => setTimeout(resolve, ms))
    await route.continue()
  })
}

test('text typed into the add-agent form before hydration is kept', async ({ page }) => {
  const id = runId()
  await signedIn(page)
  const slug = await newProject(page, `E2E Early ${id}`)
  await delayScripts(page, 2500)
  await page.goto(`/projects/${slug}/members`, { waitUntil: 'domcontentloaded' })
  const handle = `early${id}`
  await fillAgent(page, { name: `Early Bot ${id}`, handle, kind: 'grok', roles: ['Developer', 'Product'] })
  await page.waitForLoadState('load')
  await page.waitForLoadState('networkidle')
  const form = addAgentForm(page)
  await expect(form.getByLabel('Display name')).toHaveValue(`Early Bot ${id}`)
  await expect(form.getByLabel('Handle')).toHaveValue(handle)
  await expect(form.getByLabel('Developer')).toBeChecked()
  await form.getByRole('button', { name: 'Add agent' }).click()
  await expect(row(page, handle)).toContainText('Roles: Product, Developer')
})

test('the forms work without JavaScript, including the disable confirmation', async ({ page, browser }) => {
  const id = runId()
  await signedIn(page)
  const slug = await newProject(page, `E2E No JS ${id}`)
  const context = await browser.newContext({ javaScriptEnabled: false, storageState: await page.context().storageState() })
  // A page that never finishes (a broken action identity makes the server render retry forever) must fail in seconds.
  context.setDefaultTimeout(10_000)
  context.setDefaultNavigationTimeout(10_000)
  try {
    const plain = await context.newPage()
    await plain.goto(`/projects/${slug}/members`)
    const handle = `njs${id}`
    await fillAgent(plain, { name: `No JS ${id}`, handle, roles: ['QA'] })
    await addAgentForm(plain).getByRole('button', { name: 'Add agent' }).click()
    await expect(row(plain, handle)).toContainText('Roles: QA')

    const member = row(plain, handle)
    // Without a script the confirmation is a details element: opening it is native.
    await member.locator('summary').filter({ hasText: /^Disable/ }).click()
    await expect(member.getByText('This applies in every project')).toBeVisible()
    await member.getByRole('button', { name: 'Confirm disable' }).click()
    await expect(row(plain, handle).getByText('Disabled', { exact: true })).toBeVisible()
  } finally {
    await context.close()
  }
})

test('a 100-character name and a long handle never cause horizontal scroll', async ({ page }) => {
  const id = runId()
  await page.setViewportSize({ width: 390, height: 800 })
  await signedIn(page)
  const slug = await newProject(page, `E2E Wide ${id}`)
  const name = `wide${id}`.padEnd(100, 'w')
  const handle = `h${id}`.padEnd(32, 'x')
  await fillAgent(page, { name, handle, kind: 'k'.repeat(40), roles: ['Developer', 'Product', 'QA'] })
  expect(await horizontalOverflow(page)).toBeLessThanOrEqual(0)
  await addAgentForm(page).getByRole('button', { name: 'Add agent' }).click()
  await expect(row(page, handle)).toBeVisible()
  for (const width of [390, 1280]) {
    await page.setViewportSize({ width, height: 800 })
    await openMembers(page, slug)
    const member = row(page, handle)
    await member.getByText('Change roles').click()
    await member.locator('summary').filter({ hasText: /^Disable/ }).click()
    expect(await horizontalOverflow(page), `members at ${width}px`).toBeLessThanOrEqual(0)
  }
})

test('the Change roles panel stays open while editing, and its answers are always visible', async ({ page }) => {
  const id = runId()
  await signedIn(page)
  await newProject(page, `E2E Panel ${id}`)
  const owner = row(page, TEST_OWNER.handle)
  const panel = owner.locator('details').first()
  await owner.locator('summary').filter({ hasText: /^Change roles/ }).click()
  await owner.getByLabel('Approver').uncheck()
  await owner.getByLabel('Product').check()
  await owner.getByRole('button', { name: 'Save roles' }).click()
  // A refusal: the message is in the row (not inside the panel) and focus is on it.
  const message = owner.getByRole('alert')
  await expect(message).toContainText('at least one enabled Approver')
  await expect(message).toBeFocused()
  await expect(panel).toHaveAttribute('open', '')

  // Editing clears the message and the panel stays open, mid-edit.
  await owner.getByLabel('QA').check()
  await expect(owner.getByRole('alert')).toHaveCount(0)
  await expect(panel).toHaveAttribute('open', '')
  await expect(owner.getByLabel('QA')).toBeVisible()

  // A save that works after a refusal: its answer is visible and the panel is still open.
  await owner.getByLabel('Approver').check()
  await owner.getByRole('button', { name: 'Save roles' }).click()
  await expect(owner.getByRole('status')).toHaveText('Roles saved.')
  await expect(panel).toHaveAttribute('open', '')
  await expect(owner).toContainText('Roles: Product, QA, Approver')

  // The person can still close it, and the answer stays visible.
  await owner.locator('summary').filter({ hasText: /^Change roles/ }).click()
  await expect(panel).not.toHaveAttribute('open', '')
  await expect(owner.getByRole('status')).toBeVisible()
})

test('without JavaScript a saved change and a refusal are both visible after the page reloads', async ({ page, browser }) => {
  const id = runId()
  await signedIn(page)
  const slug = await newProject(page, `E2E Panel No JS ${id}`)
  const handle = `pnj${id}`
  await addAgent(page, { name: `Panel Bot ${id}`, handle, roles: ['Developer'] })
  await expect(row(page, handle)).toBeVisible()
  const context = await browser.newContext({ javaScriptEnabled: false, storageState: await page.context().storageState() })
  // A page that never finishes (a broken action identity makes the server render retry forever) must fail in seconds.
  context.setDefaultTimeout(10_000)
  context.setDefaultNavigationTimeout(10_000)
  try {
    const plain = await context.newPage()
    await plain.goto(`/projects/${slug}/members`)
    const bot = row(plain, handle)
    await bot.locator('summary').filter({ hasText: /^Change roles/ }).click()
    await bot.getByLabel('QA').check()
    await bot.getByRole('button', { name: 'Save roles' }).click()
    // The page came back with the confirmation shown and the panel open.
    await expect(row(plain, handle).getByRole('status')).toHaveText('Roles saved.')
    await expect(row(plain, handle).locator('details').first()).toHaveAttribute('open', '')
    await expect(row(plain, handle)).toContainText('Roles: Developer, QA')

    // A refusal also comes back visible, with the panel open.
    const owner = row(plain, TEST_OWNER.handle)
    await owner.locator('summary').filter({ hasText: /^Change roles/ }).click()
    await owner.getByLabel('Approver').uncheck()
    await owner.getByLabel('Product').check()
    await owner.getByRole('button', { name: 'Save roles' }).click()
    await expect(row(plain, TEST_OWNER.handle).getByRole('alert')).toContainText('at least one enabled Approver')
    await expect(row(plain, TEST_OWNER.handle).locator('details').first()).toHaveAttribute('open', '')
  } finally {
    await context.close()
  }
})

test('the controls have names that say which member they belong to', async ({ page }) => {
  const id = runId()
  await signedIn(page)
  await newProject(page, `E2E Names ${id}`)
  const handle = `nam${id}`
  const name = `Named Bot ${id}`
  await addAgent(page, { name, handle, roles: ['Developer'] })
  const bot = row(page, handle)
  await bot.locator('summary').filter({ hasText: /^Change roles/ }).click()
  await expect(bot.getByRole('group', { name: `Roles for ${name}` })).toBeVisible()
  await expect(bot.getByRole('button', { name: `Save roles for ${name}` })).toBeVisible()
  await bot.locator('summary').filter({ hasText: /^Disable/ }).click()
  await expect(bot.getByRole('button', { name: `Confirm disable for ${name}` })).toBeVisible()
  await bot.getByRole('button', { name: `Confirm disable for ${name}` }).click()
  await expect(bot.getByRole('button', { name: `Enable for ${name}` })).toBeVisible()
  // The visible texts are unchanged.
  await expect(bot.getByRole('button', { name: 'Enable' })).toHaveText(/^Enable/)
})

test('a roles error marks the group and every checkbox', async ({ page }) => {
  const id = runId()
  await signedIn(page)
  await newProject(page, `E2E Roles Error ${id}`)
  await fillAgent(page, { name: `No Roles ${id}`, handle: `nor${id}`, roles: [] })
  await addAgentForm(page).getByRole('button', { name: 'Add agent' }).click()
  const group = addAgentForm(page).getByRole('group', { name: 'Roles' })
  await expect(group).toHaveAccessibleDescription('Choose at least one role')
  for (const role of ['Product', 'Developer', 'QA', 'Approver']) {
    await expect(addAgentForm(page).getByLabel(role, { exact: true })).toHaveAttribute('aria-invalid', 'true')
  }
})

test('disabling in one project shows in another project reached by in-app navigation', async ({ page }) => {
  const id = runId()
  await signedIn(page)
  const nameA = `E2E Cross A ${id}`
  const nameB = `E2E Cross B ${id}`
  const slugA = await newProject(page, nameA)
  const handle = `crs${id}`
  await addAgent(page, { name: `Cross Bot ${id}`, handle, roles: ['Developer'] })
  await expect(row(page, handle)).toBeVisible()
  await newProject(page, nameB)
  const existing = page.getByRole('region', { name: 'Add an existing agent' })
  await existing.getByLabel('Agent').selectOption({ label: `Cross Bot ${id} (@${handle})` })
  await existing.getByLabel('QA', { exact: true }).check()
  await existing.getByRole('button', { name: 'Add to project' }).click()
  await expect(existing.getByRole('status')).toHaveText('Added to this project.')
  await expect(row(page, handle)).toBeVisible()
  await expect(row(page, handle).getByText('Disabled', { exact: true })).toHaveCount(0)

  // Go to project A without a page load, and disable the agent there.
  await page.getByRole('link', { name: 'Agents Board' }).click()
  await page.getByRole('link', { name: nameA }).click()
  await page.getByRole('navigation', { name: 'Project sections' }).getByRole('link', { name: 'Members' }).click()
  await expect(page).toHaveURL(new RegExp(`/projects/${slugA}/members$`))
  const inA = row(page, handle)
  await inA.locator('summary').filter({ hasText: /^Disable/ }).click()
  await inA.getByRole('button', { name: 'Confirm disable' }).click()
  await expect(inA.getByText('Disabled', { exact: true })).toBeVisible()

  // Back to project B with the browser's back button, which reuses what the client already holds:
  // without a revalidation B would still show the agent as enabled.
  await page.goBack()
  await page.goBack()
  await page.goBack()
  await expect(page).toHaveURL(/\/members$/)
  await expect(page.getByRole('heading', { name: nameB, level: 1 })).toBeVisible()
  await expect(row(page, handle).getByText('Disabled', { exact: true })).toBeVisible()
})

test('disabling an agent in one project revokes its token in another, and enabling it again does not bring the token back', async ({ page, request }) => {
  const id = runId()
  await signedIn(page)
  const nameA = `E2E Revoke A ${id}`
  const nameB = `E2E Revoke B ${id}`
  const slugA = await newProject(page, nameA)
  const handle = `rev${id}`
  await addAgent(page, { name: `Revoke Bot ${id}`, handle, roles: ['Developer'] })
  await expect(row(page, handle)).toBeVisible()
  await newProject(page, nameB)
  const existing = page.getByRole('region', { name: 'Add an existing agent' })
  await existing.getByLabel('Agent').selectOption({ label: `Revoke Bot ${id} (@${handle})` })
  await existing.getByLabel('QA', { exact: true }).check()
  await existing.getByRole('button', { name: 'Add to project' }).click()
  await expect(existing.getByRole('status')).toHaveText('Added to this project.')

  // A token in project B (the one created here is shown once; it is read, then Done hides it at once).
  const inB = row(page, handle)
  await inB.locator('summary').filter({ hasText: /^Tokens/ }).click()
  const tokensB = inB.locator('details.ao-quiet-panel').filter({ has: page.locator('summary', { hasText: /^Tokens/ }) })
  await tokensB.getByLabel('Label').fill('in B')
  await pressAndWait(page, tokensB.getByRole('button', { name: /^Create token/ }))
  await expect(inB.getByRole('status').filter({ hasText: 'Created the token' })).toBeVisible()
  const token = (await inB.locator('.ao-secret').textContent()) ?? ''
  expect(/^aoa_[A-Za-z0-9_-]{43}$/.test(token)).toBe(true)
  await inB.getByRole('link', { name: /^Done/ }).click()
  await expect(inB.locator('.ao-secret')).toHaveCount(0)
  const me = () => request.get('/api/v1/me', { headers: { Authorization: `Bearer ${token}` }, failOnStatusCode: false }).then((r) => r.status())
  expect(await me()).toBe(200)
  await expect(tokensB).toContainText('1 of 2 active.')

  // Disable it from project A's Members tab, by in-app navigation.
  await page.getByRole('link', { name: 'Agents Board' }).click()
  await page.getByRole('link', { name: nameA }).click()
  await page.getByRole('navigation', { name: 'Project sections' }).getByRole('link', { name: 'Members' }).click()
  await expect(page).toHaveURL(new RegExp(`/projects/${slugA}/members$`))
  const inA = row(page, handle)
  await inA.locator('summary').filter({ hasText: /^Disable/ }).click()
  await inA.getByRole('button', { name: 'Confirm disable' }).click()
  await expect(inA.getByText('Disabled', { exact: true })).toBeVisible()
  expect(await me()).toBe(401)

  // Back in B (the browser's back button): the Tokens panel holds none.
  await page.goBack()
  await page.goBack()
  await page.goBack()
  await expect(page.getByRole('heading', { name: nameB, level: 1 })).toBeVisible()
  const backInB = row(page, handle)
  await backInB.locator('summary').filter({ hasText: /^Tokens/ }).click()
  const panelB = backInB.locator('details.ao-quiet-panel').filter({ has: page.locator('summary', { hasText: /^Tokens/ }) })
  await expect(panelB).toContainText('0 of 2 active.')
  await expect(panelB.locator('.ao-tokens li')).toHaveCount(0)

  // Enabling again brings nothing back.
  await backInB.getByRole('button', { name: 'Enable' }).click()
  await expect(backInB.getByText('Enabled.')).toBeVisible()
  expect(await me()).toBe(401)
  await expect(panelB).toContainText('0 of 2 active.')
})

test('after Enable the Disable confirmation is closed, and a row shows only its latest answer', async ({ page }) => {
  const id = runId()
  await signedIn(page)
  await newProject(page, `E2E Reopen ${id}`)
  const handle = `reo${id}`
  await addAgent(page, { name: `Reopen Bot ${id}`, handle, roles: ['Developer'] })
  const bot = row(page, handle)
  await bot.locator('summary').filter({ hasText: /^Change roles/ }).click()
  await bot.getByLabel('QA').check()
  await bot.getByRole('button', { name: 'Save roles' }).click()
  await expect(bot.getByRole('status')).toHaveText('Roles saved.')

  // Starting another action in the row replaces the earlier answer.
  await bot.locator('summary').filter({ hasText: /^Disable/ }).click()
  await bot.getByRole('button', { name: 'Confirm disable' }).click()
  await expect(bot.getByRole('status')).toHaveText('Disabled.')
  await expect(bot.getByRole('status')).toHaveCount(1)
  await bot.getByRole('button', { name: 'Enable' }).click()
  await expect(bot.getByRole('status')).toHaveText('Enabled.')
  await expect(bot.getByRole('status')).toHaveCount(1)

  // The confirmation never opens by itself.
  const confirm = bot.getByRole('button', { name: /Confirm disable/, includeHidden: true })
  await expect(bot.locator('summary').filter({ hasText: /^Disable/ })).toBeVisible()
  await expect(confirm).toBeHidden()
  await expect(bot.locator('details').filter({ has: page.locator('summary', { hasText: /^Disable/ }) })).not.toHaveAttribute('open', '')
})

test('a member who is not the owner sees the list and no controls; a non-member gets the not-found page', async ({ page, browser }) => {
  const id = runId()
  await signedIn(page)
  const slug = await newProject(page, `E2E Read Only ${id}`)
  const handle = `ro${id}`
  await addAgent(page, { name: `Read Only Bot ${id}`, handle, roles: ['QA'] })
  await expect(row(page, handle)).toBeVisible()
  const member = await createPerson(slug)
  const outsider = await createPerson()
  const context = await browser.newContext({ baseURL: E2E_ORIGIN })
  const context2 = await browser.newContext({ baseURL: E2E_ORIGIN })
  try {
    const asMember = await context.newPage()
    await asMember.goto('/sign-in')
    await signInWith(asMember, member.email, member.password)
    await expect(asMember.getByRole('button', { name: 'Sign out' })).toBeVisible()
    await asMember.goto(`/projects/${slug}/members`)
    await expect(asMember.getByRole('heading', { name: 'Members', level: 2 })).toBeVisible()
    // The list is there, with the roles.
    await expect(row(asMember, handle)).toContainText('Roles: QA')
    await expect(row(asMember, TEST_OWNER.handle)).toContainText('Roles: Approver')
    await expect(row(asMember, member.handle)).toContainText('Roles: Developer')
    // No control of any kind: the only form is the header's sign-out, and nothing else can be operated.
    await expect(asMember.locator('form')).toHaveCount(1)
    await expect(asMember.locator('form').first()).toContainText('Sign out')
    await expect(asMember.locator('summary')).toHaveCount(0)
    await expect(asMember.locator('select')).toHaveCount(0)
    await expect(asMember.locator('main input, main textarea, main select, main button')).toHaveCount(0)
    await expect(asMember.getByRole('region', { name: 'Add an agent' })).toHaveCount(0)
    await expect(asMember.getByRole('region', { name: 'Add an existing agent' })).toHaveCount(0)
    for (const text of ['Add an agent', 'Change roles', 'Enable', 'Save roles', 'every project']) {
      await expect(asMember.getByText(text)).toHaveCount(0)
    }
    await expect(asMember.getByRole('button', { name: /disable/i })).toHaveCount(0)

    // A person who is not a member: the page is the not-found page, the same as for an unknown slug.
    const asOutsider = await context2.newPage()
    await asOutsider.goto('/sign-in')
    await signInWith(asOutsider, outsider.email, outsider.password)
    await expect(asOutsider.getByRole('button', { name: 'Sign out' })).toBeVisible()
    const real = await asOutsider.goto(`/projects/${slug}/members`)
    const realText = await asOutsider.locator('main').innerText()
    const unknown = await asOutsider.goto(`/projects/no-such-project-${id}/members`)
    const unknownText = await asOutsider.locator('main').innerText()
    expect(real?.status()).toBe(404)
    expect(unknown?.status()).toBe(404)
    expect(realText).toContain('This page could not be found.')
    expect(realText).toBe(unknownText)
    expect(realText).not.toContain(`E2E Read Only ${id}`)
  } finally {
    await context.close()
    await context2.close()
    await member.remove()
    await outsider.remove()
  }
})
