import { and, eq, sql as dsql } from 'drizzle-orm'
import { afterAll, describe, expect, it } from 'vitest'
import * as schema from '@/lib/db/schema'
import { approveCard, archiveCard, editCard, sendBackCard, unarchiveCard } from '@/lib/cards/data'
import { disableUser, enableUser, setMemberRoles } from '@/lib/members/data'
import { countInbox, dismissNotification, listInbox } from '@/lib/notifications/data'
import { answerQuestion, askQuestion, pickOption, postComment, removeEntryText, withdrawDecision, withdrawQuestion } from '@/lib/threads/data'
import { decide } from './decisions-support'
import { sql } from './helpers'
import { HANDOFF, api, nworld, notes, open, tokens, type NWorld } from './notifications-support'
import { O, cardRow, entriesOf, inRollback, type Tx } from './threads-support'
import { COMPLETE, ask, mk, mv } from './workflow-support'

// What closes a notification, and how (task A8a; specs/features/threads.md, "Notifications"): the state of the thing it is about, or the member's
// dismiss. Writing something else on the card closes nothing. Items that are hidden (an archived card, a role the member lost, an
// archived role) are not closed. Every test runs in a transaction that is rolled back.

afterAll(async () => {
  await sql.end()
})

const rowsOf = async (tx: Tx, w: NWorld) => (await notes(tx, w)).map((r) => `${r.who}:${r.cause}:${r.closed}`)
const inbox = async (tx: Tx, w: NWorld, who: { id: string }) => {
  const r = await listInbox(tx, who, w.slug, { limit: 100 })
  if (!r.ok) throw new Error('inbox')
  return r.value
}

describe('a question', () => {
  it('answered by an addressee closes it for the answerer (acted) and for the other holders (obsolete)', async () => {
    await inRollback(async (tx) => {
      const w = await nworld(tx)
      const t = await tokens(tx, w, [w.dev])
      const q = await ask(tx, w, w.card, { toRoleId: w.roles.developer })
      expect(await rowsOf(tx, w)).toEqual(['dev:question:null', 'dev2:question:null'])
      expect((await api.answer(tx, t[w.dev.id]!, w.card, q, { body: 'Yes' })).status).toBe(201)
      expect(await rowsOf(tx, w)).toEqual(['dev:question:acted', 'dev2:question:obsolete', 'owner:answer:null'])
    })
  })

  it('answered by the owner (browser) is obsolete for every recipient', async () => {
    await inRollback(async (tx) => {
      const w = await nworld(tx)
      const q = await ask(tx, w, w.card, { toRoleId: w.roles.developer })
      expect((await answerQuestion(tx, O(w), w.slug, w.card, { question: q, body: 'I know' })).ok).toBe(true)
      expect(await rowsOf(tx, w)).toEqual(['dev:question:obsolete', 'dev2:question:obsolete'])
    })
  })

  it('withdrawn closes it, obsolete for everybody', async () => {
    await inRollback(async (tx) => {
      const w = await nworld(tx)
      const q = await ask(tx, w, w.card, { toRoleId: w.roles.developer })
      expect((await withdrawQuestion(tx, O(w), w.slug, w.card, q)).ok).toBe(true)
      expect(await rowsOf(tx, w)).toEqual(['dev:question:obsolete', 'dev2:question:obsolete'])
    })
  })

  it('removing the text of an open question closes it, and removing the text of a comment closes what it tagged', async () => {
    await inRollback(async (tx) => {
      const w = await nworld(tx)
      const q = await ask(tx, w, w.card, { toUserId: w.dev.id })
      expect((await postComment(tx, O(w), w.slug, w.card, { body: `see @${w.dev2.handle}` })).ok).toBe(true)
      expect(await open(tx, w, w.card)).toEqual(['dev2:tag', 'dev:question'])
      expect((await removeEntryText(tx, O(w), w.slug, w.card, q)).ok).toBe(true)
      expect(await open(tx, w, w.card)).toEqual(['dev2:tag'])
      expect((await removeEntryText(tx, O(w), w.slug, w.card, q + 1)).ok).toBe(true)
      expect(await rowsOf(tx, w)).toEqual(['dev:question:obsolete', 'dev2:tag:obsolete'])
    })
  })

  it('removing the text of a handoff closes its item, and of a Decision closes its tags', async () => {
    await inRollback(async (tx) => {
      const w = await nworld(tx)
      const n = await mk(tx, w, 'backlog')
      // The owner moves it to Refining with a summary: Product is told (entry 2), and removing the summary's text closes the item.
      expect(await mv(tx, w, n, { to: 'refining', note: 'Please refine' })).toMatchObject({ ok: true })
      expect(await open(tx, w, n)).toEqual(['grok:handoff'])
      const handoff = (await entriesOf(tx, w, n)).filter((e) => e.kind === 'handoff').at(-1)!.number
      expect((await removeEntryText(tx, O(w), w.slug, n, handoff)).ok).toBe(true)
      expect(await open(tx, w, n)).toEqual([])
      const d = await decide(tx, w, w.card, { context: `pick @${w.dev.handle}` })
      expect(await open(tx, w, w.card)).toEqual(['dev:tag'])
      expect((await removeEntryText(tx, O(w), w.slug, w.card, d)).ok).toBe(true)
      expect(await open(tx, w, w.card)).toEqual([])
    })
  })
})

describe('a handoff', () => {
  it('is closed by any stage change of the card: acted for the member who made it, obsolete for the others', async () => {
    await inRollback(async (tx) => {
      const w = await nworld(tx)
      const t = await tokens(tx, w, [w.dev, w.grok])
      const n = await mk(tx, w, 'refining')
      // Ready: both Developer holders get an item (an approval by the owner)
      await put2(tx, w, n, 'awaiting-approval')
      const v = (await cardRow(tx, w, n)).version
      expect((await approveCard(tx, O(w), w.slug, n, v)).ok).toBe(true)
      expect(await open(tx, w, n)).toEqual(['dev2:handoff', 'dev:handoff'])
      // dev moves Ready -> In development: its own item is acted, dev2's is obsolete; both are told again (a new entry)
      const res = await api.move(tx, t[w.dev.id]!, n, { from: 'ready', to: 'in-development', ...HANDOFF })
      expect(res.status).toBe(200)
      const rows = await notes(tx, w, { card: n })
      expect(rows.filter((r) => r.closed !== null && r.cause === 'handoff' && r.via === 'developer').map((r) => `${r.who}:${r.closed}`)).toEqual(['dev:acted', 'dev2:obsolete'])
      expect(await open(tx, w, n)).toEqual(['dev2:handoff'])
    })
  })

  it('an edit that returns the card to Refining is a stage change too', async () => {
    await inRollback(async (tx) => {
      const w = await nworld(tx)
      const n = await mk(tx, w, 'refining')
      await put2(tx, w, n, 'awaiting-approval')
      const v0 = (await cardRow(tx, w, n)).version
      expect((await approveCard(tx, O(w), w.slug, n, v0)).ok).toBe(true)
      expect(await open(tx, w, n)).toEqual(['dev2:handoff', 'dev:handoff'])
      const v = (await cardRow(tx, w, n)).version
      const edited = await editCard(tx, O(w), w.slug, n, v, { ...COMPLETE, title: 'Renamed', confirmReturn: 'on' })
      expect(edited).toMatchObject({ ok: true, value: { returned: true } })
      expect(await open(tx, w, n)).toEqual(['grok:handoff'])
    })
  })

  it('send back closes the approver\'s item and tells Product', async () => {
    await inRollback(async (tx) => {
      const w = await nworld(tx)
      const t = await tokens(tx, w, [w.dev])
      const n = await mk(tx, w, 'refining')
      expect((await api.move(tx, t[w.dev.id]!, n, { from: 'refining', to: 'awaiting-approval', ...HANDOFF })).status).toBe(200)
      expect(await open(tx, w, n)).toEqual(['owner:handoff'])
      const v = (await cardRow(tx, w, n)).version
      expect((await sendBackCard(tx, O(w), w.slug, n, v, { reason: 'No' })).ok).toBe(true)
      expect((await notes(tx, w, { card: n })).filter((r) => r.cause === 'handoff' && r.who === 'owner').map((r) => r.closed)).toEqual(['acted'])
      expect(await open(tx, w, n)).toEqual(['grok:handoff'])
    })
  })
})

describe('a withdrawn item (task A8e)', () => {
  /** dev asks grok a question on card `n`; the owner withdraws it. Returns the entry number. */
  const withdrawnQuestion = async (tx: Tx, w: NWorld, n: number, body = 'Soon withdrawn') => {
    const q = await askQuestion(tx, { id: w.dev.id }, w.slug, n, { body, toUserId: w.grok.id })
    if (!q.ok) throw new Error('ask')
    expect((await withdrawQuestion(tx, O(w), w.slug, n, q.value.entry)).ok).toBe(true)
    return q.value.entry
  }
  const devRows = async (tx: Tx, w: NWorld) => (await notes(tx, w)).filter((r) => r.who === 'dev').map((r) => `${r.cause}:${r.closed}`)

  it('survives a comment, a move of the card, a new question and an answer elsewhere, and closes only by dismiss (once)', async () => {
    await inRollback(async (tx) => {
      const w = await nworld(tx)
      const n = await mk(tx, w, 'backlog')
      const q = await withdrawnQuestion(tx, w, n)
      expect(await devRows(tx, w)).toEqual(['withdrawn:null'])
      expect((await postComment(tx, O(w), w.slug, n, { body: 'a comment' })).ok).toBe(true)
      expect(await mv(tx, w, n, { to: 'refining', note: 'Please refine' })).toMatchObject({ ok: true })
      expect(await open(tx, w, n)).toEqual(['dev:withdrawn', 'grok:handoff'])
      expect((await mv(tx, w, n, { to: 'awaiting-approval', note: 'Please approve' })).ok).toBe(true)
      const other = await ask(tx, w, n, { toUserId: w.reader })
      expect((await answerQuestion(tx, O(w), w.slug, n, { question: other, body: 'ok' })).ok).toBe(true)
      expect(await devRows(tx, w)).toEqual(['withdrawn:null'])
      const first = await dismissNotification(tx, { id: w.dev.id }, w.slug, n, q)
      expect(first).toEqual({ ok: true, value: { card: n, entry: q, changed: true, closedHow: 'dismissed' } })
      expect(await dismissNotification(tx, { id: w.dev.id }, w.slug, n, q)).toEqual({ ok: true, value: { card: n, entry: q, changed: false, closedHow: 'dismissed' } })
      expect(await devRows(tx, w)).toEqual(['withdrawn:dismissed'])
    })
  })

  it('removing the text of the withdrawn question keeps the open withdrawn item open (decision 55); a dismissed one stays dismissed', async () => {
    await inRollback(async (tx) => {
      const w = await nworld(tx)
      const q1 = await withdrawnQuestion(tx, w, w.card, 'First')
      const q2 = await withdrawnQuestion(tx, w, w.card, 'Second')
      expect(await dismissNotification(tx, { id: w.dev.id }, w.slug, w.card, q2)).toMatchObject({ ok: true, value: { changed: true } })
      expect((await removeEntryText(tx, O(w), w.slug, w.card, q1)).ok).toBe(true)
      expect((await removeEntryText(tx, O(w), w.slug, w.card, q2)).ok).toBe(true)
      // Decision 55: removing the text never closes a `withdrawn` item; before, the open one closed as obsolete.
      expect((await notes(tx, w)).filter((r) => r.who === 'dev').map((r) => `${r.entry}:${r.closed}`)).toEqual([`${q1}:null`, `${q2}:dismissed`])
    })
  })

  it('removing the text of an agent\'s open question and open Decision tells the asker: one open withdrawn item each, no role; every other item is obsolete (decision 55)', async () => {
    await inRollback(async (tx) => {
      const w = await nworld(tx)
      const q = await askQuestion(tx, { id: w.dev.id }, w.slug, w.card, { body: 'Open', toUserId: w.grok.id })
      if (!q.ok) throw new Error('ask')
      const d = await decide(tx, w, w.card, { context: `deciding @${w.grok.handle}` }, { id: w.dev.id })
      expect((await removeEntryText(tx, O(w), w.slug, w.card, q.value.entry)).ok).toBe(true)
      expect((await removeEntryText(tx, O(w), w.slug, w.card, d)).ok).toBe(true)
      expect((await notes(tx, w)).map((r) => `${r.who}:${r.entry === d ? 'decision' : 'question'}:${r.cause}:${r.via}:${r.closed}`)).toEqual([
        'dev:question:withdrawn:null:null',
        'grok:question:question:null:obsolete',
        'dev:decision:withdrawn:null:null',
        'grok:decision:tag:null:obsolete',
      ])
    })
  })

  it('the owner removing the text of his own open question and Decision tells nobody', async () => {
    await inRollback(async (tx) => {
      const w = await nworld(tx)
      const q = await ask(tx, w, w.card, { toUserId: w.grok.id })
      const d = await decide(tx, w, w.card)
      expect((await removeEntryText(tx, O(w), w.slug, w.card, q)).ok).toBe(true)
      expect((await removeEntryText(tx, O(w), w.slug, w.card, d)).ok).toBe(true)
      expect((await notes(tx, w)).filter((r) => r.cause === 'withdrawn')).toEqual([])
    })
  })

  it('removing the text of an answered question, a picked Decision, a Decision withdrawn earlier, a comment and a handoff writes no withdrawn row (decision 55)', async () => {
    await inRollback(async (tx) => {
      const w = await nworld(tx)
      const count = async () => (await notes(tx, w)).filter((r) => r.cause === 'withdrawn').length
      const answered = await askQuestion(tx, { id: w.dev.id }, w.slug, w.card, { body: 'Answered', toUserId: w.owner })
      if (!answered.ok) throw new Error('ask')
      expect((await answerQuestion(tx, O(w), w.slug, w.card, { question: answered.value.entry, body: 'Yes' })).ok).toBe(true)
      const picked = await decide(tx, w, w.card, {}, { id: w.dev.id })
      expect((await pickOption(tx, O(w), w.slug, w.card, { decision: picked, option: 1 })).ok).toBe(true)
      const early = await decide(tx, w, w.card, {}, { id: w.dev.id })
      expect((await withdrawDecision(tx, O(w), w.slug, w.card, early)).ok).toBe(true)
      // The comment and the handoff are written by the AGENT, and the owner removes them: a wrong `tell` would reach the agent.
      const t = await tokens(tx, w, [w.dev])
      expect((await api.comment(tx, t[w.dev.id]!, w.card, { body: 'A comment' })).status).toBe(201)
      const comment = (await entriesOf(tx, w, w.card)).filter((e) => e.kind === 'comment' && e.authorUserId === w.dev.id).at(-1)!.number
      const n = await mk(tx, w, 'refining')
      expect((await api.move(tx, t[w.dev.id]!, n, { from: 'refining', to: 'awaiting-approval', ...HANDOFF })).status).toBe(200)
      const handoff = (await entriesOf(tx, w, n)).filter((e) => e.kind === 'handoff' && e.authorUserId === w.dev.id).at(-1)!.number
      // The withdrawn Decision wrote its own row; count before and after each removal. (The "withdrawn earlier" case cannot fail by
      // itself: a wrong second `withdrawn` row for (asker, entry) is swallowed by the unique key. The four others can.)
      const before = await count()
      expect(before).toBe(1)
      for (const [card, entry] of [
        [w.card, answered.value.entry],
        [w.card, picked],
        [w.card, early],
        [w.card, comment],
        [n, handoff],
      ] as const) {
        expect((await removeEntryText(tx, O(w), w.slug, card, entry)).ok, `entry ${entry}`).toBe(true)
        expect(await count(), `entry ${entry}`).toBe(before)
      }
    })
  })

  it('a disabled asker is not told, and is not told after it is enabled again (no backfill)', async () => {
    await inRollback(async (tx) => {
      const w = await nworld(tx)
      const q = await askQuestion(tx, { id: w.dev.id }, w.slug, w.card, { body: 'Open', toUserId: w.grok.id })
      if (!q.ok) throw new Error('ask')
      expect(await disableUser(tx, O(w), w.dev.id)).toEqual({ ok: true, value: { changed: true } })
      expect((await removeEntryText(tx, O(w), w.slug, w.card, q.value.entry)).ok).toBe(true)
      expect((await notes(tx, w)).filter((r) => r.cause === 'withdrawn')).toEqual([])
      expect(await enableUser(tx, O(w), w.dev.id)).toEqual({ ok: true, value: { changed: true } })
      expect((await notes(tx, w)).filter((r) => r.cause === 'withdrawn')).toEqual([])
      expect((await inbox(tx, w, w.dev)).items).toEqual([])
    })
  })

  it('on an archived card the item is written and hidden (not listed, not counted, dismiss is not-found) and shows when the card is restored (decision 55)', async () => {
    await inRollback(async (tx) => {
      const w = await nworld(tx)
      const q = await askQuestion(tx, { id: w.dev.id }, w.slug, w.card, { body: 'Open', toUserId: w.grok.id })
      if (!q.ok) throw new Error('ask')
      expect((await archiveCard(tx, O(w), w.slug, w.card)).ok).toBe(true)
      expect((await removeEntryText(tx, O(w), w.slug, w.card, q.value.entry)).ok).toBe(true)
      expect((await notes(tx, w)).filter((r) => r.who === 'dev').map((r) => `${r.cause}:${r.closed}`)).toEqual(['withdrawn:null'])
      expect(await inbox(tx, w, w.dev)).toMatchObject({ openCount: 0, items: [] })
      expect(await countInbox(tx, w.dev.id, w.id)).toEqual({ count: 0, capped: false })
      expect(await dismissNotification(tx, { id: w.dev.id }, w.slug, w.card, q.value.entry)).toEqual({ ok: false, reason: 'not-found' })
      expect((await unarchiveCard(tx, O(w), w.slug, w.card)).ok).toBe(true)
      expect(await inbox(tx, w, w.dev)).toMatchObject({
        openCount: 1,
        items: [{ cause: 'withdrawn', entry: { number: q.value.entry }, withdrawnBy: { id: w.owner } }],
      })
    })
  })
})

/** Puts a card in a stage without the code under test (no handoff written). */
async function put2(tx: Tx, w: NWorld, n: number, key: string) {
  const { put } = await import('./workflow-support')
  await put(tx, w, n, key)
}

describe('writing something else on the card closes nothing', () => {
  it('a comment, a question, an answer and a Decision leave the tag, answer and picked items open', async () => {
    await inRollback(async (tx) => {
      const w = await nworld(tx)
      const t = await tokens(tx, w, [w.dev])
      // a tag, an answer to the agent's question, a picked Decision of the agent: three items for dev (and one for the owner)
      expect((await postComment(tx, O(w), w.slug, w.card, { body: `tagged @${w.dev.handle}` })).ok).toBe(true)
      const q = await askQuestion(tx, { id: w.dev.id }, w.slug, w.card, { body: 'Question', toUserId: w.owner })
      if (!q.ok) throw new Error('ask')
      expect((await answerQuestion(tx, O(w), w.slug, w.card, { question: q.value.entry, body: 'Answer' })).ok).toBe(true)
      const d = await decide(tx, w, w.card, {}, { id: w.dev.id })
      expect((await pickOption(tx, O(w), w.slug, w.card, { decision: d, option: 1 })).ok).toBe(true)
      const before = (await open(tx, w, w.card)).filter((x) => x.startsWith('dev:'))
      expect(before).toEqual(['dev:answer', 'dev:decision_picked', 'dev:tag'])
      // now the agent and the owner write every kind of thing on the card
      expect((await api.comment(tx, t[w.dev.id]!, w.card, { body: 'a reply' })).status).toBe(201)
      expect((await postComment(tx, O(w), w.slug, w.card, { body: 'another' })).ok).toBe(true)
      await ask(tx, w, w.card, { toUserId: w.reader })
      await decide(tx, w, w.card)
      expect((await open(tx, w, w.card)).filter((x) => x.startsWith('dev:'))).toEqual(before)
    })
  })
})

describe('dismissing', () => {
  it('closes an item of each cause as dismissed, and does not close the question', async () => {
    await inRollback(async (tx) => {
      const w = await nworld(tx)
      // dev is told: a question (by handle), a tag, an answer, a picked Decision, and a handoff
      const q = await ask(tx, w, w.card, { toUserId: w.dev.id })
      await postComment(tx, O(w), w.slug, w.card, { body: `tag @${w.dev.handle}` })
      const aq = await askQuestion(tx, { id: w.dev.id }, w.slug, w.card, { body: 'Mine', toUserId: w.owner })
      if (!aq.ok) throw new Error('ask')
      await answerQuestion(tx, O(w), w.slug, w.card, { question: aq.value.entry, body: 'ok' })
      const d = await decide(tx, w, w.card, {}, { id: w.dev.id })
      await pickOption(tx, O(w), w.slug, w.card, { decision: d, option: 1 })
      const n = await mk(tx, w, 'awaiting-approval')
      await approveCard(tx, O(w), w.slug, n, (await cardRow(tx, w, n)).version)
      // and a withdrawn one: the owner withdraws a question dev asked (task A8e)
      const wq = await askQuestion(tx, { id: w.dev.id }, w.slug, w.card, { body: 'Withdrawn soon', toUserId: w.grok.id })
      if (!wq.ok) throw new Error('ask')
      expect((await withdrawQuestion(tx, O(w), w.slug, w.card, wq.value.entry)).ok).toBe(true)
      const mine = (await notes(tx, w)).filter((r) => r.who === 'dev')
      expect(mine.map((r) => r.cause).sort()).toEqual(['answer', 'decision_picked', 'handoff', 'question', 'tag', 'withdrawn'])
      for (const r of mine) {
        const res = await dismissNotification(tx, { id: w.dev.id }, w.slug, r.card, r.entry)
        expect(res).toEqual({ ok: true, value: { card: r.card, entry: r.entry, changed: true, closedHow: 'dismissed' } })
      }
      expect((await notes(tx, w)).filter((r) => r.who === 'dev').every((r) => r.closed === 'dismissed')).toBe(true)
      // The question itself is still open: only the item was dismissed.
      const [qe] = await tx.select().from(schema.cardEntries).where(and(eq(schema.cardEntries.cardId, (await cardRow(tx, w)).id), eq(schema.cardEntries.number, q)))
      expect(qe!.closedAt).toBeNull()
    })
  })

  it('a dismissed item cannot be closed again, by the database', async () => {
    await inRollback(async (tx) => {
      const w = await nworld(tx)
      const q = await ask(tx, w, w.card, { toUserId: w.dev.id })
      await dismissNotification(tx, { id: w.dev.id }, w.slug, w.card, q)
      for (const statement of [dsql`set closed_how = 'acted'`, dsql`set closed_at = null, closed_how = null`, dsql`set closed_at = now() + interval '1 day'`]) {
        let failure: { code?: string; message?: string } | undefined
        try {
          await tx.transaction(async (sp) => {
            await sp.execute(dsql`update public.notifications ${statement} where project_id = ${w.id}`)
          })
        } catch (e) {
          failure = (e as { cause?: { code?: string; message?: string } }).cause
        }
        expect(failure?.code).toBe('23001')
        expect(failure?.message).toBe('notifications closing fields are set once')
      }
    })
  })
})

describe('a hidden item does not hold the member\'s tag or handoff slot', () => {
  const memberOf = async (tx: Tx, w: NWorld, userId: string) =>
    (await tx.select({ id: schema.projectMembers.id }).from(schema.projectMembers).where(and(eq(schema.projectMembers.projectId, w.id), eq(schema.projectMembers.userId, userId))))[0]!.id
  const mine = async (tx: Tx, w: NWorld, who: string) => (await notes(tx, w, { card: w.card })).filter((r) => r.who === who && r.cause === 'tag')

  it('(a) a tag through a role the member lost: a later tag by handle opens a new visible item and the old one closes obsolete', async () => {
    await inRollback(async (tx) => {
      const w = await nworld(tx)
      expect((await postComment(tx, O(w), w.slug, w.card, { body: '@developer' })).ok).toBe(true)
      expect((await inbox(tx, w, w.dev)).openCount).toBe(1)
      expect((await setMemberRoles(tx, O(w), w.slug, await memberOf(tx, w, w.dev.id), [w.roles.qa!])).ok).toBe(true)
      expect((await inbox(tx, w, w.dev)).openCount).toBe(0)
      expect((await postComment(tx, O(w), w.slug, w.card, { body: `you @${w.dev.handle}` })).ok).toBe(true)
      expect((await mine(tx, w, 'dev')).map((r) => `${r.via}:${r.closed}`)).toEqual(['developer:obsolete', 'null:null'])
      const after = await inbox(tx, w, w.dev)
      expect(after.openCount).toBe(1)
      expect(after.items.map((i) => i.via)).toEqual([null])
    })
  })

  it('(b) the same when the role was archived', async () => {
    await inRollback(async (tx) => {
      const w = await nworld(tx)
      expect((await postComment(tx, O(w), w.slug, w.card, { body: '@developer' })).ok).toBe(true)
      await tx.execute(dsql`update public.project_roles set archived_at = now() where id = ${w.roles.developer}`)
      expect((await inbox(tx, w, w.dev2)).openCount).toBe(0)
      expect((await postComment(tx, O(w), w.slug, w.card, { body: `you @${w.dev2.handle}` })).ok).toBe(true)
      expect((await mine(tx, w, 'dev2')).map((r) => `${r.via}:${r.closed}`)).toEqual(['developer:obsolete', 'null:null'])
      expect((await inbox(tx, w, w.dev2)).openCount).toBe(1)
    })
  })

  it('(c) an item whose role is still held is not touched by a later tag of the member', async () => {
    await inRollback(async (tx) => {
      const w = await nworld(tx)
      expect((await postComment(tx, O(w), w.slug, w.card, { body: '@developer' })).ok).toBe(true)
      expect((await postComment(tx, O(w), w.slug, w.card, { body: `you @${w.dev.handle}` })).ok).toBe(true)
      // The first stays the member's one open tag item; the second adds nothing.
      expect((await mine(tx, w, 'dev')).map((r) => `${r.via}:${r.closed}`)).toEqual(['developer:null'])
    })
  })

  it('(d) a role given back before any new tag: the old item is visible again and nothing was closed', async () => {
    await inRollback(async (tx) => {
      const w = await nworld(tx)
      const member = await memberOf(tx, w, w.dev.id)
      expect((await postComment(tx, O(w), w.slug, w.card, { body: '@developer' })).ok).toBe(true)
      expect((await setMemberRoles(tx, O(w), w.slug, member, [w.roles.qa!])).ok).toBe(true)
      expect((await inbox(tx, w, w.dev)).openCount).toBe(0)
      expect((await setMemberRoles(tx, O(w), w.slug, member, [w.roles.developer!])).ok).toBe(true)
      expect((await inbox(tx, w, w.dev)).openCount).toBe(1)
      expect((await mine(tx, w, 'dev')).map((r) => r.closed)).toEqual([null])
    })
  })

  it('a handoff item cannot be swallowed: every stage change closes the card\'s handoff items first, hidden or not', async () => {
    await inRollback(async (tx) => {
      const w = await nworld(tx)
      const member = await memberOf(tx, w, w.dev.id)
      const n = await mk(tx, w, 'awaiting-approval')
      expect((await approveCard(tx, O(w), w.slug, n, (await cardRow(tx, w, n)).version)).ok).toBe(true)
      expect(await open(tx, w, n)).toEqual(['dev2:handoff', 'dev:handoff'])
      // dev loses Developer (its item hides) and gets it back
      expect((await setMemberRoles(tx, O(w), w.slug, member, [w.roles.qa!])).ok).toBe(true)
      expect((await inbox(tx, w, w.dev)).openCount).toBe(0)
      expect((await setMemberRoles(tx, O(w), w.slug, member, [w.roles.developer!])).ok).toBe(true)
      expect((await inbox(tx, w, w.dev)).openCount).toBe(1)
      // the next stage change into a Developer stage: a new visible item, the old one obsolete
      await mv(tx, w, n, { to: 'in-development' })
      const rows = (await notes(tx, w, { card: n })).filter((r) => r.who === 'dev' && r.cause === 'handoff')
      expect(rows.map((r) => r.closed)).toEqual(['obsolete', null])
      expect((await inbox(tx, w, w.dev)).openCount).toBe(1)
    })
  })

  it('listInbox gives a limit that is not a number the default page instead of failing', async () => {
    await inRollback(async (tx) => {
      const w = await nworld(tx)
      await ask(tx, w, w.card, { toUserId: w.dev.id })
      const r = await listInbox(tx, w.dev, w.slug, { limit: Number.NaN })
      expect(r).toMatchObject({ ok: true, value: { openCount: 1, hasMore: false } })
    })
  })
})

describe('hidden, not closed', () => {
  it('an item on an archived card is not listed or counted and comes back when the card is restored', async () => {
    await inRollback(async (tx) => {
      const w = await nworld(tx)
      await ask(tx, w, w.card, { toUserId: w.dev.id })
      expect(await inbox(tx, w, w.dev)).toMatchObject({ openCount: 1, items: [{ cause: 'question' }] })
      expect((await archiveCard(tx, O(w), w.slug, w.card)).ok).toBe(true)
      expect(await inbox(tx, w, w.dev)).toMatchObject({ openCount: 0, items: [] })
      expect((await notes(tx, w)).map((r) => r.closed)).toEqual([null])
      expect((await unarchiveCard(tx, O(w), w.slug, w.card)).ok).toBe(true)
      expect(await inbox(tx, w, w.dev)).toMatchObject({ openCount: 1 })
    })
  })

  it('an item through a role the member lost is hidden and comes back when the role is given back', async () => {
    await inRollback(async (tx) => {
      const w = await nworld(tx)
      await ask(tx, w, w.card, { toRoleId: w.roles.developer })
      expect((await inbox(tx, w, w.dev)).openCount).toBe(1)
      const [m] = await tx.select({ id: schema.projectMembers.id }).from(schema.projectMembers).where(and(eq(schema.projectMembers.projectId, w.id), eq(schema.projectMembers.userId, w.dev.id)))
      const lose = await setMemberRoles(tx, O(w), w.slug, m!.id, [w.roles.qa!])
      expect(lose.ok, JSON.stringify(lose)).toBe(true)
      expect(await inbox(tx, w, w.dev)).toMatchObject({ openCount: 0, items: [] })
      expect((await inbox(tx, w, w.dev2)).openCount).toBe(1)
      expect((await setMemberRoles(tx, O(w), w.slug, m!.id, [w.roles.developer!])).ok).toBe(true)
      expect((await inbox(tx, w, w.dev)).openCount).toBe(1)
    })
  })

  it('an archived role hides its items', async () => {
    await inRollback(async (tx) => {
      const w = await nworld(tx)
      await ask(tx, w, w.card, { toRoleId: w.roles.developer })
      await tx.execute(dsql`update public.project_roles set archived_at = now() where id = ${w.roles.developer}`)
      expect((await inbox(tx, w, w.dev)).openCount).toBe(0)
      await tx.execute(dsql`update public.project_roles set archived_at = null where id = ${w.roles.developer}`)
      expect((await inbox(tx, w, w.dev)).openCount).toBe(1)
    })
  })
})
