import { randomBytes } from 'node:crypto'
import { expect, test, type Page } from '@playwright/test'
import { createClient } from '@supabase/supabase-js'
import { assertLocalStack, TEST_OWNER } from './local-stack.ts'

/**
 * Signs the test owner in on the sign-in page the visitor is on. The password is
 * set through `evaluate`, not `fill`, so it never appears in a step title of the
 * report (see docs/tech/browser-tests.md).
 */
export async function signInAsOwner(page: Page): Promise<void> {
  const password = process.env.E2E_OWNER_PASSWORD
  if (!password) throw new Error('E2E_OWNER_PASSWORD is set by e2e/global-setup.ts')
  await signInWith(page, TEST_OWNER.email, password)
}

/** Signs in with the given account on the sign-in page the visitor is on. */
export async function signInWith(page: Page, email: string, password: string): Promise<void> {
  await test.step(
    'sign in',
    async () => {
      await page.getByLabel('Email').fill(email)
      const field = page.getByLabel('Password', { exact: true })
      await expect(field).toBeEditable()
      await field.focus()
      await field.evaluate((input, value) => {
        ;(input as HTMLInputElement).value = value
        input.dispatchEvent(new Event('input', { bubbles: true }))
      }, password)
      await page.getByRole('button', { name: 'Sign in', exact: true }).click()
    },
    { box: true },
  )
}

/** A short id that differs on every run, so names and slugs never collide with an earlier run. */
export function runId(): string {
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`
}

/**
 * An Auth account with no board user, so the app answers /no-access for it.
 * Local stack only. Returns what the test needs to sign in and to clean up.
 */
export async function createAccountWithoutAccess(): Promise<{ email: string; password: string; remove: () => Promise<void> }> {
  assertLocalStack()
  const supabase = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL as string, process.env.SUPABASE_SECRET_KEY as string, {
    auth: { autoRefreshToken: false, persistSession: false },
  })
  const email = `e2e-noaccess-${runId()}@example.test`
  const password = randomBytes(24).toString('base64url')
  const { data, error } = await supabase.auth.admin.createUser({ email, password, email_confirm: true })
  if (error || !data.user) throw new Error(`could not create the account (${error?.code ?? 'unknown'})`)
  const id = data.user.id
  return { email, password, remove: async () => void (await supabase.auth.admin.deleteUser(id)) }
}
