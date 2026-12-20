import postgres from 'postgres'

import { readLocalPorts, resolveTestDatabaseUrl } from '../support/local-stack-check'

// Database tests run against the local Supabase stack only. Most create their rows
// inside a transaction that is always rolled back, so nothing is left behind. The
// tests that must COMMIT (races between connections) use a throwaway database
// (tests/db/throwaway.ts) and never touch this one.

/**
 * The one database URL every database test uses. `TEST_DATABASE_URL` may replace it, but it
 * must reach this project's own local database: same checks as the browser tests
 * (port from supabase/config.toml, no `?host=`, fragment, comma or second `@`).
 */
export const TEST_DATABASE_URL = resolveTestDatabaseUrl(process.env.TEST_DATABASE_URL, readLocalPorts())

export const sql = postgres(TEST_DATABASE_URL, { prepare: false, max: 2, onnotice: () => {} })

export type Tx = postgres.TransactionSql

class Rollback extends Error {}

/** Runs `fn` in a transaction and always rolls it back. */
export async function inRollback(fn: (tx: Tx) => Promise<void>): Promise<void> {
  try {
    await sql.begin(async (tx) => {
      await fn(tx)
      throw new Rollback()
    })
  } catch (e) {
    if (!(e instanceof Rollback)) throw e
  }
}

/**
 * Runs `fn` in a savepoint that is rolled back when it fails.
 * Returns the SQLSTATE the database refused with, or undefined if it was accepted.
 */
export async function refusedWith(tx: Tx, fn: () => Promise<unknown>): Promise<string | undefined> {
  try {
    await tx.savepoint(async () => {
      await fn()
    })
  } catch (e) {
    return (e as { code?: string }).code
  }
  return undefined
}

export type Refusal = { code?: string; constraint?: string; message?: string }

/**
 * Like refusedWith, but also returns the constraint name and message, so a
 * test can tell WHICH rule refused the statement. Returns undefined if accepted.
 */
export async function refusal(tx: Tx, fn: () => Promise<unknown>): Promise<Refusal | undefined> {
  try {
    await tx.savepoint(async () => {
      await fn()
    })
  } catch (e) {
    const err = e as { code?: string; constraint_name?: string; message?: string }
    return { code: err.code, constraint: err.constraint_name, message: err.message }
  }
  return undefined
}

let counter = 0
/** A short unique lowercase suffix, so fixtures never collide with each other. */
export function uniq(): string {
  counter += 1
  return `${Date.now().toString(36)}${counter}`
}

export async function authUser(tx: Tx): Promise<string> {
  const email = `t-${uniq()}@example.test`
  const [row] = await tx<{ id: string }[]>`
    insert into auth.users (id, aud, role, email)
    values (gen_random_uuid(), 'authenticated', 'authenticated', ${email})
    returning id`
  return row!.id
}

export async function human(tx: Tx, handle = `h${uniq()}`, owner = false): Promise<string> {
  const authId = await authUser(tx)
  const [row] = await tx<{ id: string }[]>`
    insert into public.users (kind, auth_user_id, display_name, handle, is_owner)
    values ('human', ${authId}, 'Test person', ${handle}, ${owner})
    returning id`
  return row!.id
}

export async function agent(tx: Tx, handle = `a${uniq()}`): Promise<string> {
  const [row] = await tx<{ id: string }[]>`
    insert into public.users (kind, display_name, handle, agent_kind)
    values ('agent', 'Test agent', ${handle}, 'grok')
    returning id`
  return row!.id
}

export async function project(tx: Tx, slug = `p${uniq()}`): Promise<string> {
  const [row] = await tx<{ id: string }[]>`
    insert into public.projects (slug, name) values (${slug}, 'Test project') returning id`
  return row!.id
}

export async function role(tx: Tx, projectId: string, key = `r${uniq()}`): Promise<string> {
  const [row] = await tx<{ id: string }[]>`
    insert into public.project_roles (project_id, key, name, kind)
    values (${projectId}, ${key}, 'Test role', 'participant') returning id`
  return row!.id
}

export async function member(tx: Tx, projectId: string, userId: string): Promise<string> {
  const [row] = await tx<{ id: string }[]>`
    insert into public.project_members (project_id, user_id) values (${projectId}, ${userId}) returning id`
  return row!.id
}

export async function stage(tx: Tx, projectId: string, key = `s${uniq()}`): Promise<string> {
  const [row] = await tx<{ id: string }[]>`
    insert into public.project_stages (project_id, key, name) values (${projectId}, ${key}, 'Test stage') returning id`
  return row!.id
}

/** A card in the given stage; `number` is the caller's to choose (the counter belongs to a later task). */
export async function card(
  tx: Tx,
  projectId: string,
  stageId: string,
  createdBy: string,
  number = 1,
): Promise<string> {
  const [row] = await tx<{ id: string }[]>`
    insert into public.cards (project_id, number, title, type, stage_id, created_by_user_id)
    values (${projectId}, ${number}, 'Test card', 'feature', ${stageId}, ${createdBy}) returning id`
  return row!.id
}
