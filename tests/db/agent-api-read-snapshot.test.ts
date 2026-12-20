import { randomUUID } from 'node:crypto'
import { drizzle } from 'drizzle-orm/postgres-js'
import postgres from 'postgres'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { inReadTransaction } from '@/lib/agent-api/frame'
import { getCardOp, listCardsOp } from '@/lib/agent-api/ops'
import type { AgentContext } from '@/lib/agent-auth/authenticate'
import { cardAcceptanceCriteria, cards } from '@/lib/db/schema'
import * as schema from '@/lib/db/schema'
import type { Db } from '@/lib/db/types'
import { addAgent } from '@/lib/members/data'
import { createCard } from '@/lib/cards/data'
import { createProject } from '@/lib/projects/data'
import { createThrowawayDatabase, type Throwaway } from './throwaway'

// One snapshot per read (task A8d, fix round). A read is several statements; under READ COMMITTED each would see the writes
// committed since the one before. Real connections (a throwaway database): a writer commits at a CONTROLLED point between two
// statements of one read, and the read must answer one consistent state. The same hook run under READ COMMITTED shows the
// inconsistency, so the tests have teeth.

type DrizzleDb = ReturnType<typeof drizzle<typeof schema>>

let box: Throwaway
let admin: postgres.Sql
let pool: postgres.Sql
let db: DrizzleDb
let owner = { id: '' }
let agent: AgentContext
let slug = ''
let projectId = ''

beforeAll(async () => {
  box = await createThrowawayDatabase()
  admin = postgres(box.url, { prepare: false, max: 2, onnotice: () => {} })
  pool = postgres(box.url, { prepare: false, max: 1, onnotice: () => {} })
  db = drizzle(pool, { schema })
  const auth = randomUUID()
  await admin`insert into auth.users (id, aud, role, email) values (${auth}, 'authenticated', 'authenticated', 'owner@example.test')`
  const [o] = await admin<{ id: string }[]>`
    insert into public.users (kind, auth_user_id, display_name, handle, is_owner) values ('human', ${auth}, 'Owner', 'snap-owner', true) returning id`
  owner = { id: o!.id }
  slug = 'snap'
  const made = await createProject(db, owner, { name: 'Snap', slug, description: '' })
  if (!made.ok) throw new Error('could not create project')
  projectId = made.value.id
  const roles = await admin<{ id: string; key: string }[]>`select id, key from public.project_roles where project_id = ${projectId}`
  const added = await addAgent(db, owner, slug, { displayName: 'Dev', handle: 'snap-dev', agentKind: 'grok', roleIds: [roles.find((r) => r.key === 'developer')!.id] })
  if (!added.ok) throw new Error('could not add the agent')
  agent = { actor: { id: added.value.userId }, projectId, slug, tokenId: randomUUID(), memberId: added.value.memberId }
}, 60_000)

afterAll(async () => {
  await pool?.end()
  await admin?.end()
  await box?.drop()
}, 60_000)

async function newCard(title: string): Promise<number> {
  const c = await createCard(db, owner, slug, { title, type: 'feature', priority: 'medium', problem: 'p', technicalApproach: 't', testPlan: 'x', qaPlan: 'q', releaseNotes: 'r' })
  if (!c.ok) throw new Error('could not create a card')
  return c.value.number
}

/**
 * Wraps a database handle so that the FIRST statement that reads `table` runs, and then `hook` runs (a write committed by another
 * connection) before the statement after it. A builder is a thenable: the hook is chained onto its `then`.
 */
function hooked<T extends object>(target: T, table: unknown, hook: () => Promise<void>): T {
  let fired = false
  const wrap = (obj: object, reads: boolean): object =>
    new Proxy(obj, {
      get(t, prop) {
        if (prop === 'then' && reads && !fired) {
          const then = Reflect.get(t, 'then', t) as (this: object, a: (rows: unknown) => unknown) => Promise<unknown>
          return (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) => {
            fired = true
            return then
              .call(t, async (rows: unknown) => {
                await hook()
                return rows
              })
              .then(resolve, reject)
          }
        }
        const value = Reflect.get(t, prop, t) as unknown
        if (typeof value !== 'function') return value
        return (...args: unknown[]) => {
          const result = (value as (...a: unknown[]) => unknown).apply(t, args)
          if (result === null || typeof result !== 'object') return result
          return wrap(result, reads || (prop === 'from' && args[0] === table))
        }
      },
    })
  return wrap(target, false) as T
}

describe('a card read is one snapshot', () => {
  it('a criterion committed between the criteria rows and their count shows in neither: criteriaCount agrees with the criteria, and it answers 200', async () => {
    const number = await newCard('No criteria yet')
    const write = async () => {
      await admin`
        with c as (update public.cards set last_criterion_number = last_criterion_number + 1 where project_id = ${projectId}::uuid and number = ${number} returning id, last_criterion_number as last)
        insert into public.card_acceptance_criteria (card_id, number, text, position) select c.id, c.last, 'Added meanwhile', c.last from c`
    }
    const read = await inReadTransaction(db as unknown as Db, (tx) => getCardOp(hooked(tx, cardAcceptanceCriteria, write) as unknown as Db, agent, { number }))
    if (!read.ok) throw new Error('refused')
    expect(read.value.card.criteria).toEqual([])
    expect(read.value.card.criteriaCount).toBe(0)
    expect(read.value.card.criteriaNext).toBeNull()
    // The write did commit: the next read sees it, whole.
    const after = await inReadTransaction(db as unknown as Db, (tx) => getCardOp(tx as unknown as Db, agent, { number }))
    expect(after.ok && [after.value.card.criteria.length, after.value.card.criteriaCount]).toEqual([1, 1])
  })

  it('under READ COMMITTED the same hook shows a count the criteria do not have (the test has teeth)', async () => {
    const number = await newCard('No criteria yet either')
    const write = async () => {
      await admin`
        with c as (update public.cards set last_criterion_number = last_criterion_number + 1 where project_id = ${projectId}::uuid and number = ${number} returning id, last_criterion_number as last)
        insert into public.card_acceptance_criteria (card_id, number, text, position) select c.id, c.last, 'Added meanwhile', c.last from c`
    }
    let pair: [number, number] | null = null
    await db.transaction(async (tx) => {
      const read = await getCardOp(hooked(tx, cardAcceptanceCriteria, write) as unknown as Db, agent, { number })
      if (read.ok) pair = [read.value.card.criteria.length, read.value.card.criteriaCount]
    })
    expect(pair).toEqual([0, 1])
  })
})

describe('a card list is one snapshot', () => {
  it('a card moved to an archived stage between the candidate scan and the full rows is listed whole in its first stage', async () => {
    const number = await newCard('Moves meanwhile')
    const [archivedStage] = await admin<{ id: string }[]>`
      insert into public.project_stages (project_id, key, name, position, archived_at) values (${projectId}::uuid, 'gone-snap', 'Gone', 99, now()) returning id`
    const [first] = await admin<{ key: string }[]>`select s.key from public.cards c join public.project_stages s on s.id = c.stage_id where c.project_id = ${projectId}::uuid and c.number = ${number}`
    const write = async () => {
      await admin`update public.cards set stage_id = ${archivedStage!.id}::uuid where project_id = ${projectId}::uuid and number = ${number}`
    }
    const read = await inReadTransaction(db as unknown as Db, (tx) => listCardsOp(hooked(tx, cards, write) as unknown as Db, agent, { limit: 100 }))
    if (!read.ok) throw new Error('refused')
    const listed = read.value.cards.find((c) => c.number === number)
    expect(listed?.stage.key).toBe(first!.key)
    expect(read.value.cards.map((c) => c.number)).toContain(number)
  })

  it('under READ COMMITTED the same move drops the card from a page its scan had counted (the test has teeth)', async () => {
    const number = await newCard('Moves meanwhile too')
    const [archivedStage] = await admin<{ id: string }[]>`select id from public.project_stages where project_id = ${projectId}::uuid and key = 'gone-snap'`
    const write = async () => {
      await admin`update public.cards set stage_id = ${archivedStage!.id}::uuid where project_id = ${projectId}::uuid and number = ${number}`
    }
    let listed: number[] = []
    await db.transaction(async (tx) => {
      const read = await listCardsOp(hooked(tx, cards, write) as unknown as Db, agent, { limit: 100 })
      if (read.ok) listed = read.value.cards.map((c) => c.number)
    })
    expect(listed).not.toContain(number)
  })
})
