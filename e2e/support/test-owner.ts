import { randomBytes } from 'node:crypto'
import { createClient } from '@supabase/supabase-js'
import { drizzle } from 'drizzle-orm/postgres-js'
import postgres from 'postgres'
import { createOwner, type AuthAdmin } from '../../lib/auth/bootstrap-owner.ts'
import { assertLocalStack, TEST_OWNER } from './local-stack.ts'

/** A fresh password for this run. Only the local test owner ever gets it. */
export function generatePassword(): string {
  return randomBytes(24).toString('base64url')
}

/**
 * Makes sure the test owner exists on the local stack and can sign in with
 * `password`.
 *
 * - No owner yet: creates the Auth account and the board owner with
 *   `createOwner` (the same code as scripts/create-user.ts).
 * - The owner from an earlier run exists: resets its password through the
 *   Auth admin API.
 * - Any other owner exists (a real local one): throws and changes nothing.
 */
export async function ensureTestOwner(password: string): Promise<void> {
  assertLocalStack()
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL as string
  const secret = process.env.SUPABASE_SECRET_KEY as string
  const dbUrl = process.env.POSTGRES_URL_NON_POOLING as string

  const supabase = createClient(url, secret, { auth: { autoRefreshToken: false, persistSession: false } })
  const client = postgres(dbUrl, { prepare: false, max: 1, connect_timeout: 10, onnotice: () => {} })
  try {
    const db = drizzle(client)
    const owners = await client<{ auth_user_id: string; email: string | null; disabled_at: Date | null }[]>`
      select u.auth_user_id, a.email, u.disabled_at
      from public.users u join auth.users a on a.id = u.auth_user_id
      where u.is_owner`
    const owner = owners[0]

    if (owner) {
      if (owner.email !== TEST_OWNER.email) {
        throw new Error(
          `The local database already has an owner that is not the test owner (${TEST_OWNER.email}). ` +
            'Run `pnpm exec supabase db reset` to start from an empty database. Nothing was changed.',
        )
      }
      if (owner.disabled_at) throw new Error('The test owner is disabled. Run `pnpm exec supabase db reset`.')
      const { error } = await supabase.auth.admin.updateUserById(owner.auth_user_id, {
        password,
        email_confirm: true,
        ban_duration: 'none',
      })
      if (error) throw new Error(`Could not reset the test owner's password (${error.code ?? 'unknown'})`)
      return
    }

    // No owner row. An Auth account left behind by an interrupted run would make
    // createOwner fail on the duplicate email; it has no board user, so it is safe to remove.
    const stale = await client<{ id: string }[]>`
      select a.id from auth.users a
      where a.email = ${TEST_OWNER.email} and not exists (select 1 from public.users u where u.auth_user_id = a.id)`
    for (const row of stale) {
      const { error } = await supabase.auth.admin.deleteUser(row.id)
      if (error) throw new Error(`Could not remove a stale test account (${error.code ?? 'unknown'})`)
    }

    const admin: AuthAdmin = {
      async createUser(email, pw) {
        const { data, error } = await supabase.auth.admin.createUser({ email, password: pw, email_confirm: true })
        if (error || !data.user) throw new Error(error?.code ?? 'create_user_failed')
        return data.user.id
      },
      async deleteUser(id) {
        const { error } = await supabase.auth.admin.deleteUser(id)
        if (error) throw new Error(error.code ?? 'delete_user_failed')
      },
    }
    const result = await createOwner(
      { admin, db },
      { email: TEST_OWNER.email, password, displayName: TEST_OWNER.displayName, handle: TEST_OWNER.handle },
    )
    if (!result.ok) throw new Error(`Could not create the test owner (failed at: ${result.stage})`)
  } finally {
    await client.end({ timeout: 5 })
  }
}
