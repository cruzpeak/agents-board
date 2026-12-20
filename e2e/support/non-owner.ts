import { randomBytes } from 'node:crypto'
import { createClient } from '@supabase/supabase-js'
import postgres from 'postgres'
import { assertLocalStack } from './local-stack.ts'
import { runId } from './session.ts'

export type Person = { email: string; password: string; displayName: string; handle: string; remove: () => Promise<void> }

/**
 * A person who is not the owner, on the local stack only: an Auth account made with the admin API
 * (as global-setup does for the owner) linked to a `users` row, and, when `projectSlug` is given,
 * a membership with the Developer role. Everything is made with unique names and removed again
 * by `remove()`. No audit row is written (the rows are inserted directly), so nothing here
 * outlives the test; the audit log is append-only and could not be cleaned.
 */
export async function createPerson(projectSlug?: string): Promise<Person> {
  assertLocalStack()
  const supabase = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL as string, process.env.SUPABASE_SECRET_KEY as string, {
    auth: { autoRefreshToken: false, persistSession: false },
  })
  const sql = postgres(process.env.POSTGRES_URL_NON_POOLING as string, { prepare: false, max: 1, connect_timeout: 10, onnotice: () => {} })
  const id = runId()
  const email = `e2e-member-${id}@example.test`
  const password = randomBytes(24).toString('base64url')
  const displayName = `E2E Member ${id}`
  const handle = `e2em${id}`
  const { data, error } = await supabase.auth.admin.createUser({ email, password, email_confirm: true })
  if (error || !data.user) {
    await sql.end({ timeout: 5 })
    throw new Error(`could not create the account (${error?.code ?? 'unknown'})`)
  }
  const authId = data.user.id
  const remove = async () => {
    try {
      const [user] = await sql<{ id: string }[]>`select id from public.users where auth_user_id = ${authId}`
      if (user) {
        await sql`delete from public.project_member_roles where member_id in (select id from public.project_members where user_id = ${user.id})`
        await sql`delete from public.project_members where user_id = ${user.id}`
        await sql`delete from public.users where id = ${user.id}`
      }
    } finally {
      await supabase.auth.admin.deleteUser(authId)
      await sql.end({ timeout: 5 })
    }
  }
  try {
    const [user] = await sql<{ id: string }[]>`
      insert into public.users (kind, auth_user_id, display_name, handle) values ('human', ${authId}, ${displayName}, ${handle}) returning id`
    if (projectSlug) {
      const [project] = await sql<{ id: string }[]>`select id from public.projects where slug = ${projectSlug}`
      const [role] = await sql<{ id: string }[]>`select id from public.project_roles where project_id = ${project!.id} and key = 'developer'`
      const [member] = await sql<{ id: string }[]>`
        insert into public.project_members (project_id, user_id) values (${project!.id}, ${user!.id}) returning id`
      await sql`insert into public.project_member_roles (member_id, role_id, project_id) values (${member!.id}, ${role!.id}, ${project!.id})`
    }
  } catch (failure) {
    await remove()
    throw failure
  }
  return { email, password, displayName, handle, remove }
}

/**
 * Removes the people `createPerson` left behind when a run was killed before its `finally` ran:
 * their memberships, `users` rows and Auth accounts (address `e2e-member-*@example.test`). Runs
 * once before the tests, on the local stack only. An error deleting an Auth account is thrown.
 */
export async function sweepStalePeople(): Promise<void> {
  assertLocalStack()
  const supabase = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL as string, process.env.SUPABASE_SECRET_KEY as string, {
    auth: { autoRefreshToken: false, persistSession: false },
  })
  const sql = postgres(process.env.POSTGRES_URL_NON_POOLING as string, { prepare: false, max: 1, connect_timeout: 10, onnotice: () => {} })
  try {
    const stale = await sql<{ id: string }[]>`select id from auth.users where email like 'e2e-member-%@example.test'`
    for (const account of stale) {
      const [user] = await sql<{ id: string }[]>`select id from public.users where auth_user_id = ${account.id} and not is_owner`
      if (user) {
        await sql`delete from public.project_member_roles where member_id in (select id from public.project_members where user_id = ${user.id})`
        await sql`delete from public.project_members where user_id = ${user.id}`
        await sql`delete from public.users where id = ${user.id}`
      }
      const { error } = await supabase.auth.admin.deleteUser(account.id)
      if (error) throw new Error(`Could not remove a stale test account (${error.code ?? 'unknown'})`)
    }
  } finally {
    await sql.end({ timeout: 5 })
  }
}
