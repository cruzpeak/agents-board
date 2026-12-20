import { sql as dsql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/postgres-js'
import { afterAll, describe, expect, it } from 'vitest'
import { createOwner, insertFirstOwner, ownerExists, type AuthAdmin } from '@/lib/auth/bootstrap-owner'
import * as schema from '@/lib/db/schema'
import { sql, uniq } from './helpers'

afterAll(async () => {
  await sql.end()
})

const db = drizzle(sql, { schema })

class Rollback extends Error {}
type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0]

async function inRollback(fn: (tx: Tx) => Promise<void>) {
  try {
    await db.transaction(async (tx) => {
      // A real owner may exist from manual testing; the rollback restores it.
      await tx.execute(dsql`update public.users set is_owner = false where is_owner`)
      await fn(tx)
      throw new Rollback()
    })
  } catch (e) {
    if (!(e instanceof Rollback)) throw e
  }
}

async function newAuthUser(tx: Tx): Promise<string> {
  const rows = await tx.execute<{ id: string }>(dsql`
    insert into auth.users (id, aud, role, email)
    values (gen_random_uuid(), 'authenticated', 'authenticated', ${`t-${uniq()}@example.test`})
    returning id`)
  return rows[0]!.id
}

// Each statement runs in a savepoint, so a refused one leaves the test transaction usable.
function savepointDb(tx: Tx) {
  return { execute: ((q: Parameters<Tx['execute']>[0]) => tx.transaction((sp) => sp.execute(q))) as unknown as Tx['execute'] }
}

function fakeAdmin(tx: Tx, log: { deleted: string[] }): AuthAdmin {
  return {
    createUser: () => newAuthUser(tx),
    async deleteUser(id) {
      log.deleted.push(id)
      await tx.execute(dsql`delete from auth.users where id = ${id}`)
    },
  }
}

describe('owner script database step', () => {
  it('inserts the owner and its audit row together, the owner being its own actor', async () => {
    await inRollback(async (tx) => {
      expect(await ownerExists(tx)).toBe(false)
      const authId = await newAuthUser(tx)
      const handle = `own${uniq()}`
      const made = await insertFirstOwner(tx, { authUserId: authId, displayName: 'Owner Person', handle })
      expect(made.handle).toBe(handle)
      expect(await ownerExists(tx)).toBe(true)
      const audit = await tx.execute<{ actor_user_id: string; target_id: string; target_type: string; details: unknown }>(
        dsql`select actor_user_id, target_id, target_type, details from public.audit_log where action = 'user.bootstrap_owner' and target_id = ${made.id}`,
      )
      expect(audit).toHaveLength(1)
      expect(audit[0]).toMatchObject({ actor_user_id: made.id, target_id: made.id, target_type: 'user', details: {} })
      const row = await tx.execute<{ kind: string; is_owner: boolean; auth_user_id: string }>(
        dsql`select kind, is_owner, auth_user_id from public.users where id = ${made.id}`,
      )
      expect(row[0]).toMatchObject({ kind: 'human', is_owner: true, auth_user_id: authId })
    })
  })

  it('refuses a second owner', async () => {
    await inRollback(async (tx) => {
      await insertFirstOwner(tx, { authUserId: await newAuthUser(tx), displayName: 'First', handle: `f${uniq()}` })
      const second = await newAuthUser(tx)
      await expect(
        insertFirstOwner(savepointDb(tx), { authUserId: second, displayName: 'Second', handle: `s${uniq()}` }),
      ).rejects.toThrow()
    })
  })

  it('createOwner succeeds and does not delete the Auth account', async () => {
    await inRollback(async (tx) => {
      const log = { deleted: [] as string[] }
      const result = await createOwner(
        { admin: fakeAdmin(tx, log), db: savepointDb(tx) },
        { email: 'owner@example.test', password: 'not-used-by-the-fake', displayName: 'Owner', handle: `ok${uniq()}` },
      )
      expect(result.ok).toBe(true)
      expect(log.deleted).toEqual([])
    })
  })

  it('removes the Auth account it just created when the database step fails', async () => {
    await inRollback(async (tx) => {
      const log = { deleted: [] as string[] }
      // A reserved handle is refused by the database.
      const result = await createOwner(
        { admin: fakeAdmin(tx, log), db: savepointDb(tx) },
        { email: 'owner@example.test', password: 'not-used-by-the-fake', displayName: 'Owner', handle: 'admin' },
      )
      // The reserved handle breaks users_handle_reserved_check: SQLSTATE 23514 (check_violation).
      expect(result).toMatchObject({ ok: false, stage: 'database', authUserRemoved: true, database: { code: '23514' } })
      if (!result.ok) {
        // Without `secrets` the description has no message, and the raw error is not returned at all.
        expect(result.database?.description).toContain('code=23514')
        expect(result.database?.description).not.toContain('message=')
        expect(result).not.toHaveProperty('databaseError')
        expect(result).not.toHaveProperty('reason')
      }
      expect(log.deleted).toHaveLength(1)
      const left = await tx.execute(dsql`select 1 from auth.users where id = ${log.deleted[0]!}`)
      expect(left).toHaveLength(0)
    })
  })

  it('says so when the Auth account could not be removed', async () => {
    await inRollback(async (tx) => {
      const admin: AuthAdmin = {
        createUser: () => newAuthUser(tx),
        deleteUser: () => Promise.reject(new Error('down')),
      }
      const result = await createOwner(
        { admin, db: savepointDb(tx) },
        { email: 'owner@example.test', password: 'x', displayName: 'Owner', handle: 'admin' },
      )
      expect(result).toMatchObject({ ok: false, stage: 'database', authUserRemoved: false, database: { code: '23514' } })
    })
  })

  it('carries the Auth status, code and class name, never the message', async () => {
    await inRollback(async (tx) => {
      const error = Object.assign(new Error('owner@example.test is taken'), { name: 'AuthApiError', status: 422, code: 'email_exists' })
      const admin: AuthAdmin = { createUser: () => Promise.reject(error), deleteUser: () => Promise.resolve() }
      const result = await createOwner(
        { admin, db: savepointDb(tx) },
        { email: 'owner@example.test', password: 'x', displayName: 'Owner', handle: `n${uniq()}` },
      )
      expect(result).toEqual({
        ok: false,
        stage: 'auth',
        authUserRemoved: false,
        reason: { status: 422, code: 'email_exists', name: 'AuthApiError' },
      })
      expect(JSON.stringify(result)).not.toContain('owner@example.test')
    })
  })

  it('stops before the database when the Auth account cannot be created', async () => {
    await inRollback(async (tx) => {
      const admin: AuthAdmin = { createUser: () => Promise.reject(new Error('taken')), deleteUser: () => Promise.resolve() }
      const result = await createOwner(
        { admin, db: savepointDb(tx) },
        { email: 'owner@example.test', password: 'x', displayName: 'Owner', handle: `n${uniq()}` },
      )
      // A plain Error carries no status, code or known class name, so the reason is empty.
      expect(result).toEqual({ ok: false, stage: 'auth', authUserRemoved: false, reason: {} })
      expect(await ownerExists(tx)).toBe(false)
    })
  })
})
