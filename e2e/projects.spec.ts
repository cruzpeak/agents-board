import { expect, test as base, type Page } from '@playwright/test'
import { TEST_OWNER } from './support/local-stack.ts'
import { createAccountWithoutAccess, runId, signInAsOwner, signInWith } from './support/session.ts'

// Browser tests for the app shell and projects. Nothing resets the database
// between runs, so every project name and slug carries an id made for this run.

// `expect404` lets one test visit a page that is meant to answer 404: the browser logs that
// as a console error, and only that line is let through.
const test = base.extend<{ noBrowserProblems: void; expect404: boolean }>({
  expect404: [false, { option: true }],
  noBrowserProblems: [
    async ({ page, expect404 }, provide) => {
      const problems: string[] = []
      page.on('console', (message) => {
        const text = message.text()
        if (expect404 && /status of 404/.test(text)) return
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

async function signedIn(page: Page, path = '/projects') {
  await page.goto(path)
  await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible()
  await signInAsOwner(page)
  await expect(page.getByRole('button', { name: 'Sign out' })).toBeVisible()
}

async function createProject(page: Page, name: string, slug?: string) {
  await page.goto('/projects/new')
  await page.getByLabel('Name').fill(name)
  if (slug !== undefined) await page.getByLabel('Slug').fill(slug)
  await page.getByRole('button', { name: 'Create project' }).click()
}

test('the owner creates a project, finds it in the list and the switcher, and renames it', async ({ page }) => {
  const id = runId()
  const name = `E2E Project ${id}`
  const slug = `e2e-project-${id}`
  const newName = `E2E Renamed ${id}`

  await signedIn(page, '/')
  await expect(page).toHaveURL(/\/projects$/)
  await expect(page.getByRole('heading', { name: 'Projects', level: 1 })).toBeVisible()
  await expect(page.getByText(TEST_OWNER.displayName)).toBeVisible()

  await page.getByRole('link', { name: 'New project' }).click()
  await expect(page).toHaveURL(/\/projects\/new$/)
  // The slug is suggested from the name and can be edited before creating.
  await page.getByLabel('Name').fill(name)
  await expect(page.getByLabel('Slug')).toHaveValue(slug)
  await page.getByLabel('Description (optional)').fill('Made by the browser test')
  await page.getByRole('button', { name: 'Create project' }).click()

  await expect(page).toHaveURL(new RegExp(`/projects/${slug}$`))
  await expect(page.getByRole('heading', { name, level: 1 })).toBeVisible()
  await expect(page.getByRole('paragraph').filter({ hasText: 'Made by the browser test' })).toBeVisible()
  await expect(page).toHaveTitle(`${name} - Agents Board`)

  // In the list.
  await page.getByRole('link', { name: 'Agents Board' }).click()
  await expect(page.getByRole('link', { name })).toBeVisible()
  await expect(page.getByText(slug, { exact: true })).toBeVisible()

  // In the switcher, marked as current once the project is open.
  await page.getByRole('link', { name }).click()
  await page.getByRole('banner').getByRole('button', { name }).click()
  const current = page.getByRole('menuitem', { name: new RegExp(name) })
  await expect(current).toBeVisible()
  await expect(current).toHaveAttribute('aria-current', 'page')
  await expect(page.getByRole('menuitem', { name: 'All projects' })).toBeVisible()
  await page.keyboard.press('Escape')

  // Rename. The slug is shown and cannot be edited.
  await expect(page.getByLabel('Slug')).toHaveCount(0)
  await expect(page.getByText(slug, { exact: true }).first()).toBeVisible()
  await page.getByLabel('Name').fill(newName)
  await page.getByRole('button', { name: 'Save changes' }).click()
  await expect(page.getByRole('status')).toHaveText('Saved.')
  await expect(page.getByRole('heading', { name: newName, level: 1 })).toBeVisible()
  await page.reload()
  await expect(page.getByRole('heading', { name: newName, level: 1 })).toBeVisible()
  await expect(page).toHaveURL(new RegExp(`/projects/${slug}$`))
  await expect(page).toHaveTitle(`${newName} - Agents Board`)
})

test('a signed-out visit to a project returns to it after sign-in', async ({ page }) => {
  const id = runId()
  const name = `E2E Return ${id}`
  const slug = `e2e-return-${id}`
  await signedIn(page)
  await createProject(page, name)
  await expect(page).toHaveURL(new RegExp(`/projects/${slug}$`))

  await page.getByRole('button', { name: 'Sign out' }).click()
  await expect(page).toHaveURL(/\/sign-in/)

  await page.goto(`/projects/${slug}`)
  const url = new URL(page.url())
  expect(url.pathname).toBe('/sign-in')
  expect(url.searchParams.get('next')).toBe(`/projects/${slug}`)
  await signInAsOwner(page)
  await expect(page).toHaveURL(new RegExp(`/projects/${slug}$`))
  await expect(page.getByRole('heading', { name, level: 1 })).toBeVisible()
})

test('a slug that is taken shows a field error and creates nothing', async ({ page }) => {
  const id = runId()
  const slug = `e2e-dup-${id}`
  await signedIn(page)
  await createProject(page, `E2E Dup ${id}`, slug)
  await expect(page).toHaveURL(new RegExp(`/projects/${slug}$`))

  await createProject(page, `E2E Other ${id}`, slug)
  await expect(page).toHaveURL(/\/projects\/new$/)
  const field = page.getByLabel('Slug')
  await expect(field).toHaveAttribute('aria-invalid', 'true')
  await expect(field).toHaveAccessibleDescription(/That slug is already taken/)
  await expect(page.getByText('That slug is already taken')).toBeVisible()
  // What was typed is kept, and the error moves focus to the field.
  await expect(page.getByLabel('Name')).toHaveValue(`E2E Other ${id}`)
  await expect(field).toBeFocused()
})

test.describe('unknown project', () => {
  test.use({ expect404: true })
  test('shows the not-found page inside the signed-in shell', async ({ page }) => {
    await signedIn(page)
    const response = await page.goto(`/projects/no-such-project-${runId()}`)
    expect(response?.status()).toBe(404)
    await expect(page.getByText('This page could not be found.')).toBeVisible()
    await expect(page.getByRole('button', { name: 'Sign out' })).toBeVisible()
  })
})

test('an unknown project does not reveal itself to a signed-out visitor', async ({ page }) => {
  await page.goto('/projects/no-such-project')
  expect(new URL(page.url()).pathname).toBe('/sign-in')
})

const horizontalOverflow = (page: Page) =>
  page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)

test('long names and slugs never cause horizontal scroll, at phone and desktop width', async ({ page }) => {
  const id = runId()
  // 100 characters, no spaces; the slug suggested from it is 40 characters.
  const name = `e2e${id}`.padEnd(100, 'w')
  const slug = name.slice(0, 40)
  await page.setViewportSize({ width: 390, height: 800 })
  await signedIn(page)
  expect(await horizontalOverflow(page)).toBeLessThanOrEqual(0)

  await page.goto('/projects/new')
  await page.getByLabel('Name').fill(name)
  await expect(page.getByLabel('Slug')).toHaveValue(slug)
  await page.getByLabel('Description (optional)').fill(`${'long '.repeat(80)}\n${'x'.repeat(150)}`)
  expect(await horizontalOverflow(page)).toBeLessThanOrEqual(0)
  await page.getByRole('button', { name: 'Create project' }).click()
  await expect(page).toHaveURL(new RegExp(`/projects/${slug}$`))

  for (const width of [390, 1280]) {
    await page.setViewportSize({ width, height: 800 })
    for (const path of ['/projects', `/projects/${slug}`]) {
      await page.goto(path)
      await expect(page.getByRole('heading', { name: new RegExp(`^e2e${id}`) }).first()).toBeVisible()
      expect(await horizontalOverflow(page), `${path} at ${width}px`).toBeLessThanOrEqual(0)
    }
    // The open switcher stays inside the viewport.
    await page.getByRole('banner').getByRole('button', { name: /^Project:/ }).click()
    const menu = page.getByRole('menu')
    await expect(menu).toBeVisible()
    const box = (await menu.boundingBox())!
    expect(box.x).toBeGreaterThanOrEqual(0)
    expect(box.x + box.width).toBeLessThanOrEqual(width)
    expect(await horizontalOverflow(page), `switcher at ${width}px`).toBeLessThanOrEqual(0)
    await page.keyboard.press('Escape')
  }
})

// Delays the page's scripts so a form can be used before React has hydrated it.
async function delayScripts(page: Page, ms: number) {
  await page.route('**/_next/static/**/*.js', async (route) => {
    await new Promise((resolve) => setTimeout(resolve, ms))
    await route.continue()
  })
}

test('text typed into the create form before hydration is kept, and the slug follows the full name', async ({ page }) => {
  const id = runId()
  await signedIn(page)
  await delayScripts(page, 2500)
  await page.goto('/projects/new', { waitUntil: 'domcontentloaded' })
  await page.getByLabel('Name').fill(`Customer Portal ${id}`)
  await page.getByLabel('Description (optional)').fill('typed early')
  // Hydration runs the suggestion once for what is already there.
  await expect(page.getByLabel('Slug')).toHaveValue(`customer-portal-${id}`, { timeout: 15_000 })
  await expect(page.getByLabel('Name')).toHaveValue(`Customer Portal ${id}`)
  await expect(page.getByLabel('Description (optional)')).toHaveValue('typed early')

  await page.getByLabel('Name').press('End')
  await page.getByLabel('Name').pressSequentially(' v2')
  await expect(page.getByLabel('Name')).toHaveValue(`Customer Portal ${id} v2`)
  await expect(page.getByLabel('Slug')).toHaveValue(`customer-portal-${id}-v2`)

  // Once the person edits the slug it stops following the name.
  await page.getByLabel('Slug').fill(`custom-${id}`)
  await page.getByLabel('Name').press('End')
  await page.getByLabel('Name').pressSequentially(' more')
  await expect(page.getByLabel('Slug')).toHaveValue(`custom-${id}`)
  await page.getByRole('button', { name: 'Create project' }).click()
  await expect(page).toHaveURL(new RegExp(`/projects/custom-${id}$`))
})

test('a slug typed before hydration counts as edited and is not replaced', async ({ page }) => {
  const id = runId()
  await signedIn(page)
  await delayScripts(page, 2500)
  await page.goto('/projects/new', { waitUntil: 'domcontentloaded' })
  await page.getByLabel('Slug').fill(`early-${id}`)
  await page.getByLabel('Name').fill(`Some Name ${id}`)
  await page.waitForLoadState('load')
  await page.waitForLoadState('networkidle')
  await page.getByLabel('Name').press('End')
  await page.getByLabel('Name').pressSequentially(' again')
  await expect(page.getByLabel('Slug')).toHaveValue(`early-${id}`)
})

test('edits typed into the rename form before hydration are kept', async ({ page }) => {
  const id = runId()
  const slug = `e2e-early-${id}`
  await signedIn(page)
  await createProject(page, `E2E Early ${id}`, slug)
  await expect(page).toHaveURL(new RegExp(`/projects/${slug}$`))

  await delayScripts(page, 2500)
  await page.goto(`/projects/${slug}`, { waitUntil: 'domcontentloaded' })
  await page.getByLabel('Name').fill(`E2E Early renamed ${id}`)
  await page.getByLabel('Description (optional)').fill('described early')
  await page.waitForLoadState('load')
  await page.waitForLoadState('networkidle')
  await expect(page.getByLabel('Name')).toHaveValue(`E2E Early renamed ${id}`)
  await expect(page.getByLabel('Description (optional)')).toHaveValue('described early')
  await page.getByRole('button', { name: 'Save changes' }).click()
  await expect(page.getByRole('status')).toHaveText('Saved.')
  await expect(page.getByRole('heading', { name: `E2E Early renamed ${id}`, level: 1 })).toBeVisible()
  await expect(page.getByLabel('Description (optional)')).toHaveValue('described early')
})

test('a description with line breaks is accepted at the textarea limit and shown as typed', async ({ page }) => {
  const id = runId()
  const slug = `e2e-lines-${id}`
  await signedIn(page)
  await page.goto('/projects/new')
  await page.getByLabel('Name').fill(`E2E Lines ${id}`)
  // 2000 characters as the textarea counts them, 20 of them line breaks (submitted as \r\n).
  const description = `first line\nsecond line\n${'\n'.repeat(18)}${'x'.repeat(1959)}`
  expect(description.length).toBe(2000)
  await page.getByLabel('Description (optional)').fill(description)
  await page.getByRole('button', { name: 'Create project' }).click()
  await expect(page).toHaveURL(new RegExp(`/projects/${slug}$`))
  const shown = page.getByRole('paragraph').filter({ hasText: 'first line' })
  expect(await shown.evaluate((el) => el.textContent)).toMatch(/^first line\nsecond line\n/)
  expect(await shown.evaluate((el) => getComputedStyle(el).whiteSpace)).toBe('pre-line')
})

test('server errors and "Saved." disappear when the field is edited', async ({ page }) => {
  const id = runId()
  const slug = `e2e-clear-${id}`
  await signedIn(page)
  await createProject(page, `E2E Clear ${id}`, slug)
  await createProject(page, `E2E Clear again ${id}`, slug)
  await expect(page.locator('form').getByText('That slug is already taken')).toBeVisible()
  await page.getByLabel('Slug').press('End')
  await page.getByLabel('Slug').pressSequentially('-2')
  // In the form only: UI SDK's shared announcer (outside it) keeps the error's text until its next announcement.
  await expect(page.locator('form').getByText('That slug is already taken')).toHaveCount(0)
  await expect(page.getByLabel('Slug')).not.toHaveAccessibleDescription(/That slug is already taken/)
  await expect(page.getByLabel('Slug')).not.toHaveAttribute('aria-invalid', 'true')

  await page.goto(`/projects/${slug}`)
  await page.getByLabel('Name').fill(`E2E Clear renamed ${id}`)
  await page.getByRole('button', { name: 'Save changes' }).click()
  await expect(page.getByRole('status')).toHaveText('Saved.')
  await page.getByLabel('Name').press('End')
  await page.getByLabel('Name').pressSequentially('!')
  await expect(page.getByRole('status')).toHaveCount(0)
})

test('an account with no access sees /no-access without the shell and can sign out', async ({ page }) => {
  const account = await createAccountWithoutAccess()
  try {
    await page.goto('/sign-in')
    await signInWith(page, account.email, account.password)
    await expect(page).toHaveURL(/\/no-access$/)
    await expect(page.getByRole('heading', { name: 'No access' })).toBeVisible()
    await expect(page.getByRole('banner')).toHaveCount(0)
    await expect(page.getByRole('link', { name: 'Agents Board' })).toHaveCount(0)
    await page.getByRole('button', { name: 'Sign out' }).click()
    await expect(page).toHaveURL(/\/sign-in/)
  } finally {
    await account.remove()
  }
})

test.describe('unmatched address', () => {
  test.use({ expect404: true })
  test('a signed-in visit keeps the shell and links back to projects', async ({ page }) => {
    await signedIn(page)
    const response = await page.goto(`/no/such/route-${runId()}`)
    expect(response?.status()).toBe(404)
    await expect(page.getByText('This page could not be found.')).toBeVisible()
    await expect(page.getByRole('button', { name: 'Sign out' })).toBeVisible()
    await page.getByRole('link', { name: 'Back to projects' }).click()
    await expect(page).toHaveURL(/\/projects$/)
  })
})

test('a signed-out visit to an unmatched address goes to sign-in and says nothing about it', async ({ page }) => {
  await page.goto('/no/such/route')
  expect(new URL(page.url()).pathname).toBe('/sign-in')
  await expect(page.getByText('could not be found')).toHaveCount(0)
})
