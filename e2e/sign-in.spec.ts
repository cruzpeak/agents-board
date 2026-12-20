import { expect, test as base, type Page } from '@playwright/test'
import { TEST_OWNER } from './support/local-stack.ts'

// Browser tests for sign-in, against a production build and the local stack.
// After sign-in the page is not inspected beyond "inside the app, and the
// owner's display name is visible", because the home page will change.

const GENERIC_ERROR = 'Sign-in failed. Check your email and password and try again.'

const password = () => {
  const value = process.env.E2E_OWNER_PASSWORD
  if (!value) throw new Error('E2E_OWNER_PASSWORD is set by e2e/global-setup.ts')
  return value
}

// The password is set through `evaluate`, not `fill`: Playwright puts the text of a
// `fill` into its step title (`Fill "<password>"`), which ends up in the HTML report,
// while an `evaluate` step is titled "Evaluate" and its arguments are only recorded
// in traces, which are off (playwright.config.ts). A boxed step does not hide this.
async function fillAndSubmit(page: Page, pw: string, email: string = TEST_OWNER.email) {
  await base.step(
    'fill in the sign-in form and submit it',
    async () => {
      await page.getByLabel('Email').fill(email)
      // `evaluate` skips the checks `fill` makes that a person could type here, so make them.
      const field = page.getByLabel('Password', { exact: true })
      await expect(field).toBeVisible()
      await expect(field).toBeEditable()
      await field.focus()
      await field.evaluate((input, value) => {
        ;(input as HTMLInputElement).value = value
        input.dispatchEvent(new Event('input', { bubbles: true }))
      }, pw)
      await page.getByRole('button', { name: 'Sign in', exact: true }).click()
    },
    { box: true },
  )
}

async function expectSignedIn(page: Page) {
  await expect(page).not.toHaveURL(/\/sign-in/)
  expect(new URL(page.url()).origin).toBe(new URL(test.info().project.use.baseURL as string).origin)
  await expect(page.getByText(TEST_OWNER.displayName)).toBeVisible()
}

/** What the visitor can read on the sign-in page, minus the fixed labels. */
async function visibleMessages(page: Page): Promise<string[]> {
  const fixed = new Set(['Sign in', 'Email', 'Password'])
  const text = await page.locator('body').innerText()
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '' && !fixed.has(line))
}

/**
 * The failed-sign-in page must carry the one generic message and nothing else.
 * The message is not a role="alert" element today (the field errors have no alert
 * role); the check that no other alert appears is there to catch a revealing one
 * being added (Next's own route announcer repeats the page title and is ignored).
 * Both fields must be marked invalid and describe themselves with the generic
 * message, and no other text may be on the page.
 */
async function expectOnlyGenericError(page: Page) {
  await expect(page.getByText(GENERIC_ERROR).first()).toBeVisible()
  const alerts = (await page.getByRole('alert').allTextContents())
    .map((t) => t.trim())
    .filter((t) => t !== '' && t !== 'Sign in')
  expect(alerts.every((t) => t === GENERIC_ERROR), `alerts: ${JSON.stringify(alerts)}`).toBe(true)
  for (const label of ['Email', 'Password']) {
    const field = page.getByLabel(label, { exact: true })
    await expect(field).toHaveAttribute('aria-invalid', 'true')
    await expect(field).toHaveAccessibleDescription(GENERIC_ERROR)
  }
  // The message is shown once per field (one for screen readers only), never anything else.
  expect(await visibleMessages(page)).toEqual([GENERIC_ERROR, GENERIC_ERROR])
}

// Console errors, uncaught page errors and hydration warnings fail every test.
// In a production build React reports a hydration mismatch as a minified error,
// which arrives as a page error or console error rather than a "hydration" warning.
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

test('a signed-out visit to / ends on /sign-in and keeps next', async ({ page }) => {
  await page.goto('/')
  const url = new URL(page.url())
  expect(url.pathname).toBe('/sign-in')
  expect(url.searchParams.get('next')).toBe('/')
  await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible()
})

test('a signed-out visit to a deep path keeps its path and query in next', async ({ page }) => {
  await page.goto('/projects/some-slug?tab=x')
  const url = new URL(page.url())
  expect(url.pathname).toBe('/sign-in')
  expect(url.searchParams.get('next')).toBe('/projects/some-slug?tab=x')
  // Let the page finish loading so the console and page error checks cover it.
  await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible()
})

test('the right password signs in and shows the display name', async ({ page }) => {
  await page.goto('/')
  await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible()
  await fillAndSubmit(page, password())
  await expectSignedIn(page)
})

test('a wrong password shows one generic error and stays signed out', async ({ page }) => {
  await page.goto('/sign-in')
  await fillAndSubmit(page, `${password()}-wrong`)
  await expect(page).toHaveURL(/\/sign-in\?error=1/)
  await expectOnlyGenericError(page)
  await expect(page.getByText(TEST_OWNER.displayName)).toHaveCount(0)
  // Still signed out: the home page sends us back.
  await page.goto('/')
  expect(new URL(page.url()).pathname).toBe('/sign-in')
})

test('a wrong password and an unknown email look the same', async ({ page }) => {
  await page.goto('/sign-in')
  await fillAndSubmit(page, `${password()}-wrong`)
  await expect(page).toHaveURL(/\/sign-in\?error=1/)
  await expectOnlyGenericError(page)
  const wrongPassword = { url: page.url(), messages: await visibleMessages(page) }

  await page.goto('/sign-in')
  await fillAndSubmit(page, `${password()}-wrong`, 'nobody-here@example.test')
  await expect(page).toHaveURL(/\/sign-in\?error=1/)
  await expectOnlyGenericError(page)
  const unknownEmail = { url: page.url(), messages: await visibleMessages(page) }

  expect(unknownEmail).toEqual(wrongPassword)
})

test('signing out returns to /sign-in and / redirects again', async ({ page }) => {
  await page.goto('/')
  await fillAndSubmit(page, password())
  await expectSignedIn(page)
  await page.getByRole('button', { name: 'Sign out' }).click()
  await expect(page).toHaveURL(/\/sign-in/)
  await page.goto('/')
  expect(new URL(page.url()).pathname).toBe('/sign-in')
})

test('next=//evil.example lands inside the app', async ({ page }) => {
  await page.goto('/sign-in?next=//evil.example')
  await fillAndSubmit(page, password())
  await expectSignedIn(page)
})
