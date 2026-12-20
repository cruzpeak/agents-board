import { sql as dsql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/postgres-js'
import { afterAll, describe, expect, it } from 'vitest'
import { lookupUserByAuthId } from '@/lib/auth/lookup'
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
      await fn(tx)
      throw new Rollback()
    })
  } catch (e) {
    if (!(e instanceof Rollback)) throw e
  }
}

async function newAuthUser(tx: Tx): Promise<string> {
  const email = `t-${uniq()}@example.test`
  const rows = await tx.execute<{ id: string }>(dsql`
    insert into auth.users (id, aud, role, email)
    values (gen_random_uuid(), 'authenticated', 'authenticated', ${email})
    returning id`)
  return rows[0]!.id
}

describe('lookupUserByAuthId', () => {
  it('returns only the fields pages need for an active person', async () => {
    await inRollback(async (tx) => {
      const authId = await newAuthUser(tx)
      const handle = `h${uniq()}`
      await tx.insert(schema.users).values({ kind: 'human', authUserId: authId, displayName: 'Ada Active', handle, isOwner: false })
      const found = await lookupUserByAuthId(tx, authId)
      expect(found.status).toBe('ok')
      if (found.status === 'ok') {
        expect(Object.keys(found.user).sort()).toEqual(['displayName', 'handle', 'id', 'isOwner'])
        expect(found.user).toMatchObject({ displayName: 'Ada Active', handle, isOwner: false })
      }
    })
  })

  it('reports the owner flag', async () => {
    await inRollback(async (tx) => {
      await tx.execute(dsql`update public.users set is_owner = false where is_owner`)
      const authId = await newAuthUser(tx)
      await tx.insert(schema.users).values({ kind: 'human', authUserId: authId, displayName: 'Olga', handle: `o${uniq()}`, isOwner: true })
      const found = await lookupUserByAuthId(tx, authId)
      expect(found.status === 'ok' && found.user.isOwner).toBe(true)
    })
  })

  it('refuses a disabled person', async () => {
    await inRollback(async (tx) => {
      const authId = await newAuthUser(tx)
      await tx.insert(schema.users).values({
        kind: 'human',
        authUserId: authId,
        displayName: 'Dan Disabled',
        handle: `d${uniq()}`,
        disabledAt: new Date(),
      })
      expect(await lookupUserByAuthId(tx, authId)).toEqual({ status: 'no-access' })
    })
  })

  it('refuses an Auth account that has no users row', async () => {
    await inRollback(async (tx) => {
      const authId = await newAuthUser(tx)
      expect(await lookupUserByAuthId(tx, authId)).toEqual({ status: 'no-access' })
    })
  })

  it('refuses an id nobody has', async () => {
    await inRollback(async (tx) => {
      expect(await lookupUserByAuthId(tx, '00000000-0000-4000-8000-000000000000')).toEqual({ status: 'no-access' })
    })
  })

  it('does not match an agent through another person', async () => {
    await inRollback(async (tx) => {
      const authId = await newAuthUser(tx)
      await tx.insert(schema.users).values({ kind: 'agent', displayName: 'Bot', handle: `b${uniq()}`, agentKind: 'grok' })
      expect(await lookupUserByAuthId(tx, authId)).toEqual({ status: 'no-access' })
    })
  })
})
