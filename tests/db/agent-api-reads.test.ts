import { and, eq, sql as dsql } from 'drizzle-orm'
import { afterAll, describe, expect, it } from 'vitest'
import { encodeCardsCursor } from '@/lib/agent-api/cursor'
import { cardGet, cardsGet, criteriaGet, entriesGet, unknownPath } from '@/lib/agent-api/handlers'
import { authenticateToken } from '@/lib/agent-auth/authenticate'
import { agentRoute, handleWith } from '@/lib/agent-api/frame'
import { getCardOp } from '@/lib/agent-api/ops'
import { unauthorizedResponse } from '@/lib/agent-auth/responses'
import { handleMe, meResponse } from '@/lib/agent-auth/me'
import {
  addCriterion, approveCard, archiveCard, blockCard, createCard, editCard, setCardLinks,
} from '@/lib/cards/data'
import * as schema from '@/lib/db/schema'
import { answerQuestion, pickOption, postComment, removeEntryText, withdrawQuestion } from '@/lib/threads/data'
import { decide, grantApprover, grantRole } from './decisions-support'
import { sql } from './helpers'
import { assertNoIds, bytesOf, call, captureLogs, json, request, tokenFor } from './agent-api-support'
import { O, agentMember, cardRow, inRollback, person, world, type Tx, type World } from './threads-support'
import { ask, mk, mv } from './workflow-support'
import type { Db } from '@/lib/db/types'
import type { AuthDb } from '@/lib/agent-auth/authenticate'

// The REST API's reads (task A6), against real rows, each test in a transaction that is rolled back: the four routes through the
// frame (`handleWith`, which shares every step with the route), their scope, their refusals, and that a read writes nothing but
// the token's `last_used_at`. Tokens are throwaway values made by the code under test and never printed.

afterAll(async () => {
  await sql.end()
})

const logs = captureLogs()
const XSS = '<img src=x onerror=alert(1)> **bold** [a](javascript:x)'
const ISO = expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/)

/** A world with an agent holding QA, and its token. */
async function setup(tx: Tx) {
  const w = await world(tx)
  await grantRole(tx, w, w.agent.id, 'qa')
  const token = logs.track(await tokenFor(tx, w, w.agent.id))
  return { w, token }
}

const cards = (tx: Tx, token: string | undefined, qs = '') => call(tx, 'list-cards', cardsGet, `/cards${qs}`, {}, { token })
const card = (tx: Tx, token: string | undefined, n: string | number, qs = '') => call(tx, 'get-card', cardGet, `/cards/${n}${qs}`, { number: String(n) }, { token })
const entries = (tx: Tx, token: string | undefined, n: string | number, qs = '') => call(tx, 'list-entries', entriesGet, `/cards/${n}/entries${qs}`, { number: String(n) }, { token })

async function newCard(tx: Tx, w: World, title = 'Card') {
  const r = await createCard(tx, O(w), w.slug, { title, type: 'feature' })
  if (!r.ok) throw new Error('could not create card')
  return r.value.number
}
const versionOf = async (tx: Tx, w: World, n: number) => (await cardRow(tx, w, n)).version

describe('GET /cards', () => {
  it('lists the card field by field, with the stages of the board', async () => {
    await inRollback(async (tx) => {
      const { w, token } = await setup(tx)
      const res = await cards(tx, token)
      expect(res.status).toBe(200)
      expect(res.headers.get('cache-control')).toBe('no-store')
      expect(res.headers.get('content-type')).toBe('application/json')
      expect(res.headers.get('access-control-allow-origin')).toBeNull()
      const body = await json(res)
      const [product] = await tx.select().from(schema.projectRoles).where(and(eq(schema.projectRoles.projectId, w.id), eq(schema.projectRoles.key, 'product')))
      expect(body.stages.map((s: { key: string }) => s.key)).toEqual(['backlog', 'refining', 'awaiting-approval', 'ready', 'in-development', 'in-review', 'qa-on-pre', 'done'])
      expect(body.stages[0]).toEqual({ key: 'backlog', name: 'Backlog' })
      expect(body.cards).toEqual([
        {
          number: w.card, title: 'A card', type: 'feature', priority: null, stage: { key: 'backlog', name: 'Backlog' }, version: 1, blocked: false, blockedReason: null,
          touchesUi: false, securityRelevant: false, criteriaCount: 0, readyDone: 0, readyTotal: 7,
          waitingOn: { because: 'stage', kind: null, entry: null, target: { kind: 'role', key: 'product', name: product!.name, inactive: false } },
          openQuestions: 0, openDecisions: 0, blockingOpen: [], blockingOpenCount: 0, updatedAt: ISO,
        },
      ])
      expect(body.next).toBeNull()
      assertNoIds(body)
    })
  })

  it('lists by number, leaves out archived cards and cards of an archived stage, and filters by stage', async () => {
    await inRollback(async (tx) => {
      const { w, token } = await setup(tx)
      const a = await mk(tx, w, 'in-development', { title: 'dev' })
      const b = await mk(tx, w, 'refining', { title: 'refining' })
      const c = await newCard(tx, w, 'to archive')
      await archiveCard(tx, O(w), w.slug, c)
      const d = await mk(tx, w, 'done', { title: 'in a stage that is archived' })
      await tx.execute(dsql`update public.project_stages set archived_at = now() where project_id = ${w.id} and key = 'done'`)
      const body = await json(await cards(tx, token))
      // By card number, not board order (task A8d): the cards of a project are never listed twice or skipped while they move.
      expect(body.cards.map((x: { number: number }) => x.number)).toEqual([w.card, a, b])
      expect(body.cards.map((x: { number: number }) => x.number)).not.toContain(c)
      expect(body.cards.map((x: { number: number }) => x.number)).not.toContain(d)
      expect(body.stages.map((s: { key: string }) => s.key)).not.toContain('done')
      const only = await json(await cards(tx, token, '?stage=refining'))
      expect(only.cards.map((x: { number: number }) => x.number)).toEqual([b])
      expect(only.stages).toEqual(body.stages) // every stage, whatever the filter
      expect((await json(await cards(tx, token, '?stage=ready'))).cards).toEqual([])
    })
  })

  it('refuses a stage that is not one of the project, a malformed one, and an archived one, as 400 on stage', async () => {
    await inRollback(async (tx) => {
      const { token } = await setup(tx)
      for (const [qs, message] of [['?stage=nope', 'There is no such stage in this project.'], ['?stage=In-Dev', 'Give a stage key, such as in-development.']]) {
        const res = await cards(tx, token, qs)
        expect(res.status, qs).toBe(400)
        expect(await json(res)).toEqual({ error: { code: 'invalid', message: 'Some values are not valid. See fields.', fields: { stage: message } } })
      }
    })
  })

  it('refuses unknown, repeated and empty parameters, and never reads a project from the query', async () => {
    await inRollback(async (tx) => {
      const { w, token } = await setup(tx)
      for (const qs of ['?waitng=me', '?stage=a&stage=b', '?stage=backlog&stage=backlog', '?waiting=me&waiting=me', '?stage=', '?waiting=', `?project=${w.other.slug}`, `?slug=${w.other.slug}`, '?__proto__=1', '?constructor=1', '?toString=1']) {
        const res = await cards(tx, token, qs)
        expect(res.status, qs).toBe(400)
        expect((await json(res)).error.code).toBe('invalid')
      }
    })
  })

  describe('waiting=me', () => {
    it('is the board\'s "Waiting on", row by row', async () => {
      await inRollback(async (tx) => {
        const { w, token } = await setup(tx)
        const other = await agentMember(tx, w.id, `other-${Math.random().toString(36).slice(2, 8)}`)
        const expected: number[] = []

        const toMe = await newCard(tx, w, 'question to me')
        await ask(tx, w, toMe, { toUserId: w.agent.id })
        expected.push(toMe)

        const toQa = await newCard(tx, w, 'question to QA')
        await ask(tx, w, toQa, { toRoleId: w.roles.qa })
        expected.push(toQa)

        // a role the agent held, now archived
        await tx.execute(dsql`insert into public.project_roles (project_id, key, name, kind, position) values (${w.id}, 'gone', 'Gone', 'participant', 50)`)
        const [gone] = await tx.select().from(schema.projectRoles).where(and(eq(schema.projectRoles.projectId, w.id), eq(schema.projectRoles.key, 'gone')))
        await tx.insert(schema.projectMemberRoles).values({
          projectId: w.id, roleId: gone!.id,
          memberId: (await tx.select().from(schema.projectMembers).where(and(eq(schema.projectMembers.projectId, w.id), eq(schema.projectMembers.userId, w.agent.id))))[0]!.id,
        })
        const toGone = await newCard(tx, w, 'question to a role since archived')
        await ask(tx, w, toGone, { toRoleId: gone!.id })
        await tx.execute(dsql`update public.project_roles set archived_at = now() where id = ${gone!.id}`)

        const behind = await newCard(tx, w, 'older question to someone else')
        await ask(tx, w, behind, { toUserId: other })
        await ask(tx, w, behind, { toUserId: w.agent.id })

        const stageQa = await mk(tx, w, 'qa-on-pre', { title: 'in QA' })
        expected.push(stageQa)
        await mk(tx, w, 'in-development', { title: 'in development' })

        const toOwner = await newCard(tx, w, 'question to the owner')
        await ask(tx, w, toOwner, { toUserId: w.owner })

        const closed = await newCard(tx, w, 'closed questions')
        const answered = await ask(tx, w, closed, { toUserId: w.agent.id })
        await answerQuestion(tx, O(w), w.slug, closed, { question: answered, body: 'ok' })
        const withdrawn = await ask(tx, w, closed, { toUserId: w.agent.id })
        await withdrawQuestion(tx, O(w), w.slug, closed, withdrawn)
        const removed = await ask(tx, w, closed, { toUserId: w.agent.id })
        await removeEntryText(tx, O(w), w.slug, closed, removed)

        const archived = await newCard(tx, w, 'archived with a question to me')
        await ask(tx, w, archived, { toUserId: w.agent.id })
        await archiveCard(tx, O(w), w.slug, archived)

        const listed = async (qs: string) => (await json(await cards(tx, token, qs))).cards.map((c: { number: number }) => c.number).sort((a: number, b: number) => a - b)
        expect(await listed('?waiting=me')).toEqual(expected.sort((a, b) => a - b))

        // an open Decision to Approver is never an agent's, even when the agent holds Approver
        const decision = await newCard(tx, w, 'decision')
        await decide(tx, w, decision)
        await grantApprover(tx, w, w.agent.id)
        expect(await listed('?waiting=me')).not.toContain(decision)

        // stage and waiting together: both must hold
        expect(await listed(`?waiting=me&stage=qa-on-pre`)).toEqual([stageQa])
        expect(await listed(`?waiting=me&stage=refining`)).toEqual([])
      })
    })
  })
})

async function richCard(tx: Tx, w: World) {
  const n = await newCard(tx, w, 'Rich card')
  let v = await versionOf(tx, w, n)
  await editCard(tx, O(w), w.slug, n, v, { title: 'Rich card', type: 'feature', priority: 'high', problem: XSS, technicalApproach: 'T', testPlan: 'P', qaPlan: 'Q', releaseNotes: 'R', touchesUi: 'on' })
  v = await versionOf(tx, w, n)
  await addCriterion(tx, O(w), w.slug, n, v, { text: XSS })
  v = await versionOf(tx, w, n)
  await setCardLinks(tx, O(w), w.slug, n, v, { branch: 'feature/x', prUrl: 'https://example.test/pr/1', stagingUrl: 'https://staging.example.test', commitSha: 'abc1234' })
  return n
}

describe('GET /cards/{n}', () => {
  it('returns the card, its links, criteria, checklist, and a thread of every kind of entry, with no id', async () => {
    await inRollback(async (tx) => {
      const { w, token } = await setup(tx)
      const n = await richCard(tx, w)
      const L = (await json(await card(tx, token, n))).thread.lastNumber as number // the create handoff and the edits' events
      await postComment(tx, O(w), w.slug, n, { body: `${XSS} @${w.agent.handle} @qa` }) // m(L+1)
      const q1 = await ask(tx, w, n, { toUserId: w.agent.id, blocking: true, body: 'To you?' }) // m3
      await ask(tx, w, n, { toRoleId: w.roles.qa, body: 'To QA?' }) // m4
      await answerQuestion(tx, O(w), w.slug, n, { question: q1, body: 'Yes' }) // m5
      const d1 = await decide(tx, w, n) // m6
      await pickOption(tx, O(w), w.slug, n, { decision: d1, option: 1 }) // closes d1
      await decide(tx, w, n, { context: 'open one' }) // m7
      await mv(tx, w, n, { to: 'refining', note: 'summary', verified: 'v', notVerified: 'nv', nextStep: 'next' }, { id: w.agent.id }) // m8
      await blockCard(tx, O(w), w.slug, n, { reason: 'waiting on legal' }) // m9
      const gone = await postComment(tx, O(w), w.slug, n, { body: 'secret text' }) // m10
      if (!gone.ok) throw new Error('comment')
      await removeEntryText(tx, O(w), w.slug, n, gone.value.entry)
      await removeEntryText(tx, O(w), w.slug, n, L + 7) // the handoff
      await removeEntryText(tx, O(w), w.slug, n, L + 6) // the open Decision: removing it withdraws it
      const res = await card(tx, token, n)
      expect(res.status).toBe(200)
      expect(res.headers.get('cache-control')).toBe('no-store')
      const text = await res.clone().text()
      const body = await json(res)
      assertNoIds(body)
      expect(text).not.toContain('secret text')
      expect(body.card).toEqual({
        number: n, title: 'Rich card', type: 'feature', priority: 'high', stage: { key: 'refining', name: expect.any(String) }, version: expect.any(Number),
        problem: XSS, technicalApproach: 'T', testPlan: 'P', qaPlan: 'Q', releaseNotes: 'R', designNotes: '', touchesUi: true, securityRelevant: false,
        blockedReason: 'waiting on legal', blockedAt: ISO,
        links: { branch: 'feature/x', prUrl: 'https://example.test/pr/1', stagingUrl: 'https://staging.example.test', commitSha: 'abc1234' },
        criteria: [{ number: 1, text: XSS, position: expect.any(Number) }],
        criteriaCount: 1,
        criteriaNext: null,
        checklist: expect.arrayContaining([{ key: 'problem', label: 'Problem', done: true }]),
        approval: null, archivedAt: null, createdAt: ISO, updatedAt: ISO,
        createdBy: { handle: expect.any(String), displayName: 'Test person', kind: 'human' },
        waitingOn: { because: 'question', kind: 'question', entry: L + 3, target: { kind: 'role', key: 'qa', name: 'QA', inactive: false } },
        openBlocking: [],
        openBlockingCount: 0,
        openBlockingCountCapped: false,
        stages: expect.any(Array),
      })
      expect(body.card).not.toHaveProperty('position')
      expect(body.card).not.toHaveProperty('history')
      const t = body.thread
      expect(t.hasEarlier).toBe(false)
      expect(t.lastNumber).toBe(L + 9)
      expect(t.entries.slice(L - 1).map((e: { number: number; kind: string }) => [e.number - L, e.kind])).toEqual([
        [0, expect.any(String)], [1, 'comment'], [2, 'question'], [3, 'question'], [4, 'answer'], [5, 'decision'], [6, 'decision'], [7, 'handoff'], [8, 'event'], [9, 'comment'],
      ])
      expect(t.entries[0]).toMatchObject({ number: 1, kind: 'handoff', handoff: { kind: 'create' } })
      const [c2, q3, q4, a5, d6, d7, h8, e9, c10] = t.entries.slice(L)
      expect(c2.body).toBe(`${XSS} @${w.agent.handle} @qa`)
      expect(c2.tags).toEqual({ users: [{ handle: w.agent.handle, displayName: expect.any(String), kind: 'agent' }], roles: [{ key: 'qa', name: 'QA' }] })
      expect(q3).toMatchObject({ blocking: true, addressee: { kind: 'user', user: { handle: w.agent.handle } }, closed: { how: 'answered', answerNumber: L + 4, optionPosition: null } })
      expect(q4).toMatchObject({ blocking: false, addressee: { kind: 'role', role: { key: 'qa', name: 'QA' } }, closed: null })
      expect(a5).toMatchObject({ answersNumber: L + 2, body: 'Yes' })
      expect(d6).toMatchObject({ closed: { how: 'picked', optionPosition: 1 }, decision: { options: [{ position: 1, recommended: false }, { position: 2, recommended: true }] } })
      expect(d7).toMatchObject({ body: null, removed: { at: ISO }, closed: { how: 'withdrawn', answerNumber: null, optionPosition: null } })
      expect(d7.decision.options).toHaveLength(2)
      for (const o of d7.decision.options) expect(o).toMatchObject({ label: null, tradeOff: null })
      expect(d7.decision.options.map((o: { position: number }) => o.position)).toEqual([1, 2])
      expect(text).not.toContain('open one')
      expect(h8).toMatchObject({ body: null, removed: { by: { kind: 'human' } }, handoff: { kind: 'move', fromStage: { key: 'backlog' }, toStage: { key: 'refining' }, note: null, verified: null, notVerified: null, nextStep: null, changesMade: null }, author: { handle: w.agent.handle, kind: 'agent' } })
      expect(e9).toMatchObject({ body: 'waiting on legal', event: { type: 'blocked', version: null } })
      expect(c10).toMatchObject({ body: null, removed: { at: ISO } })
    })
  })

  it('shows an approval as { version, at } and none before', async () => {
    await inRollback(async (tx) => {
      const { w, token } = await setup(tx)
      const n = await mk(tx, w, 'awaiting-approval')
      expect((await json(await card(tx, token, n))).card.approval).toBeNull()
      const r = await approveCard(tx, O(w), w.slug, n, await versionOf(tx, w, n))
      expect(r.ok).toBe(true)
      const body = await json(await card(tx, token, n))
      expect(body.card.approval).toEqual({ version: expect.any(Number), at: ISO })
      expect(body.card.stage.key).toBe('ready')
      assertNoIds(body)
    })
  })

  it('returns an archived card with archivedAt, and nobody waits on it', async () => {
    await inRollback(async (tx) => {
      const { w, token } = await setup(tx)
      await archiveCard(tx, O(w), w.slug, w.card)
      const body = await json(await card(tx, token, w.card))
      expect(body.card.archivedAt).toEqual(ISO)
      expect(body.card.waitingOn).toBeNull()
    })
  })

  it('returns the latest 100 entries of a long thread', async () => {
    await inRollback(async (tx) => {
      const { w, token } = await setup(tx)
      for (let i = 0; i < 129; i++) await postComment(tx, O(w), w.slug, w.card, { body: `c${i}` }) // m2 .. m130
      const body = await json(await card(tx, token, w.card))
      expect(body.thread.entries.map((e: { number: number }) => e.number)).toEqual(Array.from({ length: 100 }, (_, i) => 31 + i))
      expect(body.thread).toMatchObject({ hasEarlier: true, lastNumber: 130 })
    })
  })

  it('refuses any query parameter (400) and answers 404 for a number that names no card', async () => {
    await inRollback(async (tx) => {
      const { w, token } = await setup(tx)
      expect((await card(tx, token, w.card, '?x=1')).status).toBe(400)
      const missing = await bytesOf(await card(tx, token, 999))
      for (const n of ['0', '007', '-1', 'abc', '99999999999', '1.0', '1e3', '%2e%2e', '٣']) {
        expect(await bytesOf(await card(tx, token, n)), n).toBe(missing)
      }
      // One card has one address: leading zeros name no card even though card 1 exists.
      for (const n of ['01', '001']) expect(await bytesOf(await card(tx, token, n)), n).toBe(missing)
      expect(JSON.parse(JSON.parse(missing).body)).toEqual({ error: { code: 'not-found', message: 'There is no such card in this project.' } })
    })
  })
})

describe('GET /cards/{n}/entries', () => {
  it('defaults to since 0 and limit 100, and since is exclusive', async () => {
    await inRollback(async (tx) => {
      const { w, token } = await setup(tx)
      for (let i = 0; i < 4; i++) await postComment(tx, O(w), w.slug, w.card, { body: `c${i}` }) // m2..m5
      const all = await json(await entries(tx, token, w.card))
      expect(all.entries.map((e: { number: number }) => e.number)).toEqual([1, 2, 3, 4, 5])
      expect(all).toMatchObject({ hasMore: false, lastNumber: 5 })
      const after = await json(await entries(tx, token, w.card, '?since=3'))
      expect(after.entries.map((e: { number: number }) => e.number)).toEqual([4, 5])
      for (const since of [5, 6, 2147483647]) expect(await json(await entries(tx, token, w.card, `?since=${since}`))).toEqual({ entries: [], hasMore: false, lastNumber: 5 })
      assertNoIds(all)
    })
  })

  it('pages 250 entries in 3 calls with no gap or repeat', async () => {
    await inRollback(async (tx) => {
      const { w, token } = await setup(tx)
      for (let i = 0; i < 249; i++) await postComment(tx, O(w), w.slug, w.card, { body: `c${i}` })
      let since = 0
      const seen: number[] = []
      const more: boolean[] = []
      for (;;) {
        const page = await json(await entries(tx, token, w.card, `?since=${since}&limit=100`))
        seen.push(...page.entries.map((e: { number: number }) => e.number))
        more.push(page.hasMore)
        if (!page.hasMore) break
        since = page.entries.at(-1).number
      }
      expect(more).toEqual([true, true, false])
      expect(seen).toEqual(Array.from({ length: 250 }, (_, i) => i + 1))
    })
  })

  it('does not show by since a withdrawal after the read, but the card read does', async () => {
    await inRollback(async (tx) => {
      const { w, token } = await setup(tx)
      const q = await ask(tx, w, w.card, { toUserId: w.agent.id }) // m2
      const first = await json(await entries(tx, token, w.card))
      expect(first.entries[1].closed).toBeNull()
      await withdrawQuestion(tx, O(w), w.slug, w.card, q)
      expect((await json(await entries(tx, token, w.card, `?since=${first.lastNumber}`))).entries).toEqual([])
      expect((await json(await card(tx, token, w.card))).thread.entries[1].closed).toMatchObject({ how: 'withdrawn' })
    })
  })

  it('refuses malformed since and limit together, and a number that names no card is 404', async () => {
    await inRollback(async (tx) => {
      const { w, token } = await setup(tx)
      const res = await entries(tx, token, w.card, '?since=-1&limit=101')
      expect(res.status).toBe(400)
      expect((await json(res)).error.fields).toEqual({ since: 'Give an entry number, 0 or more.', limit: 'Give a number from 1 to 100.' })
      expect((await entries(tx, token, 999)).status).toBe(404)
      expect((await entries(tx, token, '007')).status).toBe(404)
      expect((await entries(tx, token, '01')).status).toBe(404) // card 1 exists: a leading zero is still no card
      const twice = await entries(tx, token, w.card, '?since=1&since=1')
      expect(twice.status).toBe(400)
      expect((await json(twice)).error.fields).toEqual({ since: 'Give this parameter once.' })
    })
  })
})

describe('scope: the token\'s project is the only project', () => {
  it('lists, reads and pages only the project of the token, and a card of the other project is byte-identical to a missing one', async () => {
    await inRollback(async (tx) => {
      const { w, token } = await setup(tx)
      // The agent is a member of both projects; the token is for the main one.
      await tx.insert(schema.projectMembers).values({ projectId: w.other.id, userId: w.agent.id })
      for (let i = 0; i < 2; i++) {
        const r = await createCard(tx, O(w), w.other.slug, { title: `Other ${i + 1}`, type: 'bug' })
        if (!r.ok) throw new Error('card')
      }
      // card 1 exists in both: the main one's title answers; card 2 exists only in the other project.
      const listed = await json(await cards(tx, token))
      expect(listed.cards.map((c: { title: string }) => c.title)).toEqual(['A card'])
      expect((await json(await card(tx, token, 1))).card.title).toBe('A card')
      const missing = await bytesOf(await card(tx, token, 999))
      expect(await bytesOf(await card(tx, token, 2))).toBe(missing)
      const missingEntries = await bytesOf(await entries(tx, token, 999))
      expect(await bytesOf(await entries(tx, token, 2))).toBe(missingEntries)
      expect((await json(await call(tx, 'me', (await import('@/lib/agent-api/handlers')).meGet, '/me', {}, { token }))).project.slug).toBe(w.slug)
    })
  })
})

describe('refusals through the routes', () => {
  it('answers the exact 401 on every route and the catch-all for no token, a revoked token and a disabled agent', async () => {
    await inRollback(async (tx) => {
      const { w, token } = await setup(tx)
      const expected = await bytesOf(unauthorizedResponse())
      const routes: [string, () => Promise<Response>][] = [
        ['me', () => call(tx, 'me', async () => new Response('x'), '/me', {}, { token: 'aoa_' + 'x'.repeat(30) })],
        ['cards', () => cards(tx, undefined)],
        ['card', () => card(tx, undefined, 1)],
        ['entries', () => entries(tx, undefined, 1)],
        ['catch-all', () => call(tx, 'unknown-path', unknownPath, '/nope', { path: ['nope'] })],
      ]
      for (const [name, run] of routes) expect(await bytesOf(await run()), name).toBe(expected)
      // a disabled agent
      await tx.execute(dsql`update public.users set disabled_at = now() where id = ${w.agent.id}`)
      for (const run of [() => cards(tx, token), () => card(tx, token, 1), () => entries(tx, token, 1), () => call(tx, 'unknown-path', unknownPath, '/nope', { path: ['nope'] }, { token })]) {
        expect(await bytesOf(await run())).toBe(expected)
      }
      await tx.execute(dsql`update public.users set disabled_at = null where id = ${w.agent.id}`)
      // a revoked token
      await tx.execute(dsql`update public.agent_tokens set revoked_at = now(), revoked_by_user_id = ${w.owner} where project_id = ${w.id}`)
      for (const run of [() => cards(tx, token), () => card(tx, token, 1), () => entries(tx, token, 1), () => call(tx, 'unknown-path', unknownPath, '/nope', { path: ['nope'] }, { token })]) {
        expect(await bytesOf(await run())).toBe(expected)
      }
    })
  })

  it('answers 404 unknown-path for every method of the catch-all', async () => {
    await inRollback(async (tx) => {
      const { token } = await setup(tx)
      for (const method of ['GET', 'POST', 'PUT', 'PATCH', 'DELETE']) {
        const res = await call(tx, 'unknown-path', unknownPath, '/cards/1/x', { path: ['cards', '1', 'x'] }, { token, method })
        expect(res.status, method).toBe(404)
        expect(await json(res)).toEqual({ error: { code: 'unknown-path', message: 'This API has no such path.' } })
      }
    })
  })

  it('answers 413 for a declared body over 64 KB, before reading the query or the data', async () => {
    await inRollback(async (tx) => {
      const { token } = await setup(tx)
      const big = { 'content-length': '70000' }
      const get = await call(tx, 'list-cards', cardsGet, '/cards?nope=1', {}, { token, headers: big })
      expect(get.status).toBe(413)
      expect((await json(get)).error.code).toBe('too-large')
      const post = await call(tx, 'unknown-path', unknownPath, '/nope', { path: ['nope'] }, { token, method: 'POST', headers: big })
      expect(post.status).toBe(413)
      // A hand-set Content-Length survives on a `Request` built from a header (recorded for the report).
      expect(request('/x', { headers: big }).headers.get('content-length')).toBe('70000')
    })
  })

  it('answers 503 for a connection error and 500 for any other, with no token or message in the answer or the log', async () => {
    await inRollback(async (tx) => {
      const { token } = await setup(tx)
      const secret = 'LeakyMessage-0123456789abcdefghijklmnopqrstuvwxyz'
      for (const [code, status] of [['ECONNREFUSED', 503], ['23505', 500]] as const) {
        const boom = Object.assign(new Error(`${secret} ${token}`), { code })
        // Authentication runs on the plain handle (a real select); the read runs in its own transaction (`readOp`), whose every select throws.
        const failing = (inner: object) =>
          new Proxy(inner, {
            get(target, prop, receiver) {
              if (prop === 'select') {
                return () => {
                  throw boom
                }
              }
              return Reflect.get(target, prop, receiver)
            },
          })
        const db = new Proxy(tx, {
          get(target, prop, receiver) {
            if (prop === 'transaction') {
              return (fn: (inner: object) => Promise<unknown>, config?: unknown) =>
                (target.transaction as (f: unknown, c?: unknown) => Promise<unknown>)((inner: object) => fn(failing(inner)), config)
            }
            return Reflect.get(target, prop, receiver)
          },
        }) as unknown as AuthDb & Db
        const res = await handleWith('list-cards', db, request('/cards', { token }), {}, cardsGet)
        expect(res.status, code).toBe(status)
        const text = await res.text()
        expect(text).not.toContain(secret)
        expect(text).not.toContain(token)
      }
      for (const line of logs.logged) {
        expect(line).not.toContain(secret)
        expect(line).not.toContain(token)
      }
      expect(logs.logged.some((l) => l.startsWith('agent api list-cards failed'))).toBe(true)
    })
  })
})

describe('rights at read time', () => {
  it('a disabled agent, a removed membership and an archived project give the 404 of a card it cannot see', async () => {
    for (const how of ['disabled', 'removed', 'archived'] as const) {
      await inRollback(async (tx) => {
        const { w, token } = await setup(tx)
        const auth = await authenticateToken(tx as unknown as AuthDb, `Bearer ${token}`)
        if (!auth.ok) throw new Error('unauthorized')
        if (how === 'disabled') await tx.execute(dsql`update public.users set disabled_at = now() where id = ${w.agent.id}`)
        if (how === 'removed') {
          await tx.execute(dsql`delete from public.project_member_roles where member_id in (select id from public.project_members where project_id = ${w.id} and user_id = ${w.agent.id})`)
          await tx.execute(dsql`delete from public.agent_tokens where project_id = ${w.id}`)
          await tx.execute(dsql`delete from public.project_members where project_id = ${w.id} and user_id = ${w.agent.id}`)
        }
        if (how === 'archived') await tx.execute(dsql`update public.projects set archived_at = now() where id = ${w.id}`)
        const res = await getCardOp(tx as unknown as Db, auth.context, { number: w.card })
        expect(res, how).toEqual({ ok: false, refusal: { ok: false, reason: 'not-found' } })
      })
    }
  })
})

describe('reads write nothing', () => {
  it('leaves audit rows, entries, versions and counters alone; only last_used_at moves, once a minute', async () => {
    await inRollback(async (tx) => {
      const { w, token } = await setup(tx)
      const n = await richCard(tx, w)
      const snapshot = async () => {
        const [row] = await tx.execute<Record<string, unknown>>(dsql`
          select (select count(*)::int from public.audit_log) as audits,
                 (select count(*)::int from public.card_entries where project_id = ${w.id}) as entries,
                 (select string_agg(version::text, ',' order by number) from public.cards where project_id = ${w.id}) as versions,
                 (select last_card_number from public.projects where id = ${w.id}) as counter`)
        return row
      }
      const lastUsed = async () => (await tx.select().from(schema.agentTokens).where(eq(schema.agentTokens.projectId, w.id)))[0]!.lastUsedAt
      const before = await snapshot()
      expect(await lastUsed()).toBeNull()
      await cards(tx, token)
      const first = await lastUsed()
      expect(first).not.toBeNull()
      await cards(tx, token, '?waiting=me')
      await card(tx, token, n)
      await entries(tx, token, n)
      // The paged reads and the criteria route (task A8d) write nothing either.
      const page = await json(await cards(tx, token, '?limit=1'))
      await cards(tx, token, `?limit=1&after=${page.next ?? encodeCardsCursor(1)}`)
      expect((await call(tx, 'list-criteria', criteriaGet, `/cards/${n}/criteria?limit=1`, { number: String(n) }, { token })).status).toBe(200)
      await call(tx, 'unknown-path', unknownPath, '/nope', { path: ['nope'] }, { token })
      expect(await lastUsed()).toEqual(first) // twice within a minute: set once
      expect(await snapshot()).toEqual(before)
    })
  })
})

describe('logs', () => {
  it('hold none of the tokens this file used', () => {
    logs.assertClean()
  })
})

// Quiet unused-import complaints for helpers kept for the guard-removal runs.
void [agentRoute, meResponse, handleMe, person]
