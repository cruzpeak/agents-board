import { eq, sql as dsql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/postgres-js'
import { afterAll, describe, expect, it } from 'vitest'
import * as schema from '@/lib/db/schema'
import { archiveCard, getCard, listBoard } from '@/lib/cards/data'
import { openSummaries } from '@/lib/cards/open-items'
import type { WaitingOn } from '@/lib/cards/workflow'
import { answerQuestion, pickOption, removeEntryText, withdrawQuestion } from '@/lib/threads/data'
import { sql } from './helpers'
import { decide } from './decisions-support'
import { O, cardRow, inRollback, world, type Tx, type World } from './threads-support'
import { ask, mk, stageId } from './workflow-support'

// "Waiting on" (SPEC section 6): the addressee of the card's OLDEST open question, else the acting role of its stage, else
// null; an archived card waits on nobody. Read through the board and through the card page, which must agree. Data only:
// nothing renders it yet.

afterAll(async () => {
  await sql.end()
})

type Seen = { waiting: WaitingOn | null; openQuestions: number; openDecisions: number; blockingOpen: number[]; openBlocking: { number: number; kind: string }[]; cardWaiting: WaitingOn | null }

/** What the board and the card page say about a card (the board has no archived cards). */
async function seen(tx: Tx, w: World, n: number): Promise<Seen & { boardWaiting: WaitingOn | null }> {
  const card = await getCard(tx, O(w), w.slug, n)
  if (!card.ok) throw new Error('could not read the card')
  const board = await listBoard(tx, O(w), w.slug)
  if (!board.ok) throw new Error('could not read the board')
  const onBoard = board.value.flatMap((s) => s.cards).find((c) => c.number === n)
  return {
    waiting: card.value.waitingOn,
    cardWaiting: card.value.waitingOn,
    boardWaiting: onBoard ? onBoard.waitingOn : null,
    openQuestions: onBoard?.openQuestions ?? -1,
    openDecisions: onBoard?.openDecisions ?? -1,
    blockingOpen: onBoard?.blockingOpen ?? [],
    openBlocking: card.value.openBlocking,
  }
}

const roleTarget = (w: World, key: string, name: string) => ({ kind: 'role' as const, id: w.roles[key]!, key, name, inactive: false })
const stageRole = (w: World, key: string, name: string): WaitingOn => ({ because: 'stage', kind: null, entry: null, target: roleTarget(w, key, name) })

async function userTarget(tx: Tx, id: string) {
  const [u] = await tx.select().from(schema.users).where(eq(schema.users.id, id))
  return { kind: 'user' as const, id, displayName: u!.displayName, handle: u!.handle, userKind: u!.kind, inactive: u!.disabledAt !== null }
}

describe('waiting on the acting role of the stage when nothing is open', () => {
  const CASES: [string, string, string][] = [
    ['backlog', 'product', 'Product'],
    ['refining', 'product', 'Product'],
    ['awaiting-approval', 'approver', 'Approver'],
    ['ready', 'developer', 'Developer'],
    ['in-development', 'developer', 'Developer'],
    ['qa-on-pre', 'qa', 'QA'],
  ]
  for (const [stage, key, name] of CASES) {
    it(`${stage}: the ${name} role, on the board and on the card page`, async () => {
      await inRollback(async (tx) => {
        const w = await world(tx)
        const n = await mk(tx, w, stage)
        const s = await seen(tx, w, n)
        expect(s.boardWaiting).toEqual(stageRole(w, key, name))
        expect(s.cardWaiting).toEqual(stageRole(w, key, name))
        expect([s.openQuestions, s.blockingOpen, s.openBlocking]).toEqual([0, [], []])
      })
    })
  }

  for (const stage of ['in-review', 'done']) {
    it(`${stage}: nobody (the stage has no acting role)`, async () => {
      await inRollback(async (tx) => {
        const w = await world(tx)
        const n = await mk(tx, w, stage)
        const s = await seen(tx, w, n)
        expect(s.boardWaiting).toBeNull()
        expect(s.cardWaiting).toBeNull()
      })
    })
  }

  it('a stage whose acting role was set to null: nobody', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const n = await mk(tx, w, 'backlog')
      await tx.update(schema.projectStages).set({ actingRoleId: null }).where(eq(schema.projectStages.id, await stageId(tx, w, 'backlog')))
      const s = await seen(tx, w, n)
      expect(s.boardWaiting).toBeNull()
      expect(s.cardWaiting).toBeNull()
    })
  })
})

describe('waiting on the addressee of the oldest open question', () => {
  it('a person, and an agent', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const n = await mk(tx, w, 'backlog')
      const q1 = await ask(tx, w, n, { toUserId: w.reader })
      let s = await seen(tx, w, n)
      const person = { because: 'question', kind: 'question', entry: q1, target: await userTarget(tx, w.reader) }
      expect(person.target.userKind).toBe('human')
      expect(s.boardWaiting).toEqual(person)
      expect(s.cardWaiting).toEqual(person)
      await withdrawQuestion(tx, O(w), w.slug, n, q1)
      const q2 = await ask(tx, w, n, { toUserId: w.agent.id })
      s = await seen(tx, w, n)
      const agent = { because: 'question', kind: 'question', entry: q2, target: await userTarget(tx, w.agent.id) }
      expect(agent.target.userKind).toBe('agent')
      expect(s.boardWaiting).toEqual(agent)
      expect(s.cardWaiting).toEqual(agent)
    })
  })

  it('a role (not the stage role)', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const n = await mk(tx, w, 'backlog')
      const q = await ask(tx, w, n, { toRoleId: w.roles.qa })
      const expected = { because: 'question', kind: 'question', entry: q, target: roleTarget(w, 'qa', 'QA') }
      const s = await seen(tx, w, n)
      expect(s.boardWaiting).toEqual(expected)
      expect(s.cardWaiting).toEqual(expected)
    })
  })

  it('a question that is not blocking counts, and is counted as open', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const n = await mk(tx, w, 'backlog')
      const q = await ask(tx, w, n, { toRoleId: w.roles.developer, blocking: false })
      const s = await seen(tx, w, n)
      expect(s.boardWaiting).toMatchObject({ because: 'question', kind: 'question', entry: q, target: { key: 'developer' } })
      expect(s.cardWaiting).toEqual(s.boardWaiting)
      expect([s.openQuestions, s.blockingOpen, s.openBlocking]).toEqual([1, [], []])
    })
  })

  const CLOSERS = {
    answered: (tx: Tx, w: World, n: number, q: number) => answerQuestion(tx, O(w), w.slug, n, { question: q, body: 'Yes' }),
    withdrawn: (tx: Tx, w: World, n: number, q: number) => withdrawQuestion(tx, O(w), w.slug, n, q),
    'text removed': (tx: Tx, w: World, n: number, q: number) => removeEntryText(tx, O(w), w.slug, n, q),
  }
  for (const [how, close] of Object.entries(CLOSERS)) {
    it(`two open questions: the older one; when it is ${how}, the next; when both are closed, the stage role`, async () => {
      await inRollback(async (tx) => {
        const w = await world(tx)
        const n = await mk(tx, w, 'refining')
        const older = await ask(tx, w, n, { toRoleId: w.roles.qa, blocking: true })
        const newer = await ask(tx, w, n, { toUserId: w.reader })
        let s = await seen(tx, w, n)
        expect(s.boardWaiting).toEqual({ because: 'question', kind: 'question', entry: older, target: roleTarget(w, 'qa', 'QA') })
        expect(s.cardWaiting).toEqual(s.boardWaiting)
        expect([s.openQuestions, s.blockingOpen]).toEqual([2, [older]])
        expect(s.openBlocking).toEqual([{ number: older, kind: 'question' }])

        expect((await close(tx, w, n, older)).ok).toBe(true)
        s = await seen(tx, w, n)
        expect(s.boardWaiting).toEqual({ because: 'question', kind: 'question', entry: newer, target: await userTarget(tx, w.reader) })
        expect(s.cardWaiting).toEqual(s.boardWaiting)
        expect([s.openQuestions, s.blockingOpen, s.openBlocking]).toEqual([1, [], []])

        expect((await close(tx, w, n, newer)).ok).toBe(true)
        s = await seen(tx, w, n)
        expect(s.boardWaiting).toEqual(stageRole(w, 'product', 'Product'))
        expect(s.cardWaiting).toEqual(s.boardWaiting)
        expect([s.openQuestions, s.blockingOpen, s.openBlocking]).toEqual([0, [], []])
      })
    })
  }

  it('the oldest is by entry number, not by the order the questions were answered', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const n = await mk(tx, w, 'backlog')
      const first = await ask(tx, w, n, { toUserId: w.reader })
      await ask(tx, w, n, { toRoleId: w.roles.qa })
      expect((await seen(tx, w, n)).cardWaiting).toMatchObject({ entry: first })
    })
  })

  it('a question on another card does not count', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const a = await mk(tx, w, 'backlog')
      const b = await mk(tx, w, 'backlog')
      await ask(tx, w, b, { toUserId: w.reader, blocking: true })
      const s = await seen(tx, w, a)
      expect(s.boardWaiting).toEqual(stageRole(w, 'product', 'Product'))
      expect([s.openQuestions, s.blockingOpen]).toEqual([0, []])
    })
  })
})

describe('waiting on a Decision, and on someone who cannot answer', () => {
  it('the oldest open item is a Decision: its kind and the Approver role, on the board and on the card page', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const n = await mk(tx, w, 'refining')
      const d = await decide(tx, w, n)
      const s = await seen(tx, w, n)
      const expected = { because: 'question', kind: 'decision', entry: d, target: roleTarget(w, 'approver', 'Approver') }
      expect(s.boardWaiting).toEqual(expected)
      expect(s.cardWaiting).toEqual(expected)
      expect([s.openQuestions, s.openDecisions, s.blockingOpen, s.openBlocking]).toEqual([0, 1, [], []])
      // A question asked after it does not take its place; a pick lets the question show.
      const q = await ask(tx, w, n, { toRoleId: w.roles.qa })
      expect((await seen(tx, w, n)).cardWaiting).toMatchObject({ kind: 'decision', entry: d })
      expect((await pickOption(tx, O(w), w.slug, n, { decision: d, option: 1 })).ok).toBe(true)
      expect((await seen(tx, w, n)).cardWaiting).toMatchObject({ kind: 'question', entry: q })
    })
  })

  it('the board counts questions and Decisions apart, and together', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const n = await mk(tx, w, 'refining')
      const other = await mk(tx, w, 'refining')
      await ask(tx, w, n)
      await ask(tx, w, n, { blocking: true })
      await decide(tx, w, n)
      await decide(tx, w, n, { blocking: true })
      await decide(tx, w, n)
      await decide(tx, w, other)
      const card = await cardRow(tx, w, n)
      const scope = await openSummaries(tx, { cardId: card.id })
      expect(scope.get(card.id)).toMatchObject({ count: 5, questions: 2, decisions: 3 })
      const project = await openSummaries(tx, { projectId: w.id })
      expect(project.get(card.id)).toMatchObject({ count: 5, questions: 2, decisions: 3 })
      expect(project.get((await cardRow(tx, w, other)).id)).toMatchObject({ count: 1, questions: 0, decisions: 1 })
      expect(project.get(card.id)!.blocking).toEqual([{ number: expect.any(Number), kind: 'question' }, { number: expect.any(Number), kind: 'decision' }])
    })
  })

  it('the stage role as a fallback is marked inactive when it is archived, on the board and on the card page', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const n = await mk(tx, w, 'refining')
      expect((await seen(tx, w, n)).cardWaiting).toMatchObject({ because: 'stage', target: { key: 'product', inactive: false } })
      await tx.execute(dsql`update public.project_roles set archived_at = now() where id = ${w.roles.product}`)
      const s = await seen(tx, w, n)
      expect(s.cardWaiting).toMatchObject({ because: 'stage', kind: null, target: { kind: 'role', key: 'product', inactive: true } })
      expect(s.boardWaiting).toEqual(s.cardWaiting)
    })
  })

  it('a disabled user stays named and is marked inactive; so does an archived role', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const n = await mk(tx, w, 'refining')
      const q = await ask(tx, w, n, { toUserId: w.reader })
      await tx.update(schema.users).set({ disabledAt: new Date() }).where(eq(schema.users.id, w.reader))
      let s = await seen(tx, w, n)
      expect(s.cardWaiting).toMatchObject({ kind: 'question', entry: q, target: { kind: 'user', id: w.reader, inactive: true } })
      expect(s.boardWaiting).toEqual(s.cardWaiting)
      await tx.update(schema.users).set({ disabledAt: null }).where(eq(schema.users.id, w.reader))
      expect((await seen(tx, w, n)).cardWaiting).toMatchObject({ target: { inactive: false } })

      const d = await mk(tx, w, 'refining')
      const entry = await decide(tx, w, d)
      await tx.update(schema.projectRoles).set({ archivedAt: new Date() }).where(eq(schema.projectRoles.id, w.roles.approver!))
      s = await seen(tx, w, d)
      expect(s.cardWaiting).toMatchObject({ kind: 'decision', entry, target: { kind: 'role', key: 'approver', inactive: true } })
      expect(s.boardWaiting).toEqual(s.cardWaiting)
    })
  })
})

describe('an archived card', () => {
  it('waits on nobody, even with an open question', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const n = await mk(tx, w, 'backlog')
      await ask(tx, w, n, { toUserId: w.reader, blocking: true })
      expect((await archiveCard(tx, O(w), w.slug, n)).ok).toBe(true)
      const card = await getCard(tx, O(w), w.slug, n)
      if (!card.ok) throw new Error('could not read the card')
      expect(card.value.archivedAt).not.toBeNull()
      expect(card.value.waitingOn).toBeNull()
      // The thread still says what is open: the card page shows the blocking questions of an archived card.
      expect(card.value.openBlocking).toHaveLength(1)
    })
  })
})

describe('the number of queries', () => {
  it('is the same for a card with no question as for many cards with many questions', async () => {
    const queries: string[] = []
    const counted = drizzle(sql, { schema, logger: { logQuery: (q) => void queries.push(q) } })
    class Rollback extends Error {}
    try {
      await counted.transaction(async (tx) => {
        const w = await world(tx as unknown as Tx)
        const run = async () => {
          queries.length = 0
          await listBoard(tx, O(w), w.slug)
          const board = queries.length
          queries.length = 0
          await getCard(tx, O(w), w.slug, w.card)
          return { board, card: queries.length }
        }
        const few = await run()
        for (let i = 0; i < 6; i++) {
          const n = await mk(tx as unknown as Tx, w, i % 2 ? 'refining' : 'ready')
          for (let j = 0; j < 4; j++) await ask(tx as unknown as Tx, w, n, { toUserId: j % 2 ? w.reader : w.agent.id, blocking: j === 0 })
        }
        for (let j = 0; j < 5; j++) await ask(tx as unknown as Tx, w, w.card, { toRoleId: w.roles.qa, blocking: j < 2 })
        expect(await run()).toEqual(few)
        // Board: stages, cards, the approver look, the open questions of the project. Card: the card, criteria, history, stages, the approver look, the open questions.
        expect(few).toEqual({ board: 5, card: 7 })
        throw new Rollback()
      })
    } catch (e) {
      if (!(e instanceof Rollback)) throw e
    }
  })
})
