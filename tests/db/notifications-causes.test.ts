import { and, eq, sql as dsql } from 'drizzle-orm'
import { afterAll, describe, expect, it } from 'vitest'
import * as schema from '@/lib/db/schema'
import { approveCard, archiveCard, createCard, moveCard, sendBackCard } from '@/lib/cards/data'
import { answerQuestion, askQuestion, openDecision, pickOption, postComment, withdrawDecision, withdrawQuestion } from '@/lib/threads/data'
import { json, logCount } from './agent-api-support'
import { decide, decisionInput, grantRole } from './decisions-support'
import { notify } from '@/lib/notifications/notify'
import { sql } from './helpers'
import { HANDOFF, api, countNotes, nworld, notes, open, told, tokens, type NWorld } from './notifications-support'
import { O, cardRow, entriesOf, inRollback, tagsOf, type Tx } from './threads-support'
import { ask, mk, mv, put } from './workflow-support'

// The five causes of a notification, each through the browser's data function (as the owner) and through the REST route (as an
// agent), the people who never receive one, and the refusals that leave none (task A8a). Every test runs in a transaction that is
// rolled back. Tokens are throwaway values made by the code under test and never printed.

afterAll(async () => {
  await sql.end()
})

const handleOf = async (tx: Tx, id: string) => (await tx.select({ h: schema.users.handle }).from(schema.users).where(eq(schema.users.id, id)))[0]!.h
const versionOf = async (tx: Tx, w: NWorld, n: number) => (await cardRow(tx, w, n)).version

describe('question', () => {
  it('browser: a question to a member tells that member, via no role', async () => {
    await inRollback(async (tx) => {
      const w = await nworld(tx)
      const entry = await ask(tx, w, w.card, { toUserId: w.dev.id })
      expect(await notes(tx, w, { card: w.card })).toEqual([{ who: 'dev', cause: 'question', card: w.card, entry, via: null, closed: null }])
    })
  })

  it('browser: a question to a role tells every enabled holder, via that role, and never a disabled one', async () => {
    await inRollback(async (tx) => {
      const w = await nworld(tx)
      const entry = await ask(tx, w, w.card, { toRoleId: w.roles.developer })
      expect(await notes(tx, w, { card: w.card })).toEqual([
        { who: 'dev', cause: 'question', card: w.card, entry, via: 'developer', closed: null },
        { who: 'dev2', cause: 'question', card: w.card, entry, via: 'developer', closed: null },
      ])
    })
  })

  it('API: an agent asking a role tells its holders but not itself, and one asking a member tells that member', async () => {
    await inRollback(async (tx) => {
      const w = await nworld(tx)
      const t = await tokens(tx, w, [w.dev, w.grok])
      const res = await api.question(tx, t[w.dev.id]!, w.card, { body: 'Who reviews?', to: { role: 'developer' } })
      expect(res.status).toBe(201)
      // dev holds Developer and is the author: only dev2 hears of it.
      expect(await open(tx, w, w.card)).toEqual(['dev2:question'])
      const res2 = await api.question(tx, t[w.grok.id]!, w.card, { body: 'And you?', to: { user: w.dev.handle } })
      expect(res2.status).toBe(201)
      expect(await open(tx, w, w.card)).toEqual(['dev2:question', 'dev:question'])
    })
  })

  it('a question addressed to the owner by an agent gives the owner an item; one to the Approver role does too', async () => {
    await inRollback(async (tx) => {
      const w = await nworld(tx)
      const t = await tokens(tx, w, [w.dev])
      const owner = await handleOf(tx, w.owner)
      expect((await api.question(tx, t[w.dev.id]!, w.card, { body: 'Can you look?', to: { user: owner } })).status).toBe(201)
      expect((await api.question(tx, t[w.dev.id]!, w.card, { body: 'Approve this?', to: { role: 'approver' } })).status).toBe(201)
      const rows = await notes(tx, w, { card: w.card })
      expect(rows.map((r) => `${r.who}:${r.cause}:${r.via}`)).toEqual(['owner:question:null', 'owner:question:approver'])
    })
  })
})

describe('the people who never receive one', () => {
  it('the author of the cause: a self-addressed question, a self-tag, an answer to one\'s own question', async () => {
    await inRollback(async (tx) => {
      const w = await nworld(tx)
      const t = await tokens(tx, w, [w.dev])
      expect((await api.question(tx, t[w.dev.id]!, w.card, { body: 'Note to self', to: { user: w.dev.handle } })).status).toBe(201)
      expect((await api.comment(tx, t[w.dev.id]!, w.card, { body: `Remember @${w.dev.handle}` })).status).toBe(201)
      expect(await countNotes(tx, w)).toBe(0)
      // The owner asks himself and tags himself in the browser.
      const owner = await handleOf(tx, w.owner)
      await ask(tx, w, w.card, { toUserId: w.owner })
      expect((await postComment(tx, O(w), w.slug, w.card, { body: `me @${owner}` })).ok).toBe(true)
      expect(await countNotes(tx, w)).toBe(0)
      // An answer to one's own question: the owner asks the agent and the owner answers it himself.
      const q = await ask(tx, w, w.card, { toUserId: w.dev.id })
      expect(await open(tx, w, w.card)).toEqual(['dev:question'])
      expect((await answerQuestion(tx, O(w), w.slug, w.card, { question: q, body: 'Never mind' })).ok).toBe(true)
      expect(await open(tx, w, w.card)).toEqual([])
      expect(await told(tx, w, w.card)).toEqual(['dev:question'])
    })
  })

  it('a move by the only holder of the target role', async () => {
    await inRollback(async (tx) => {
      const w = await nworld(tx)
      const t = await tokens(tx, w, [w.grok])
      const n = await mk(tx, w, 'backlog')
      // The creation told grok (Product), who moves the card to Refining, which Product acts in: nobody else holds Product.
      expect(await open(tx, w, n)).toEqual(['grok:handoff'])
      const res = await api.move(tx, t[w.grok.id]!, n, { from: 'backlog', to: 'refining', ...HANDOFF })
      expect(res.status, JSON.stringify(await json(res))).toBe(200)
      expect(await open(tx, w, n)).toEqual([])
      expect((await notes(tx, w, { card: n })).map((r) => `${r.who}:${r.entry}:${r.closed}`)).toEqual(['grok:1:acted'])
    })
  })

  it('a disabled holder, for a role, and a disabled member tagged by handle: the tag is stored and nobody is told', async () => {
    await inRollback(async (tx) => {
      const w = await nworld(tx)
      expect((await postComment(tx, O(w), w.slug, w.card, { body: `hey @${w.devOff.handle} and @${w.gone.handle}` })).ok).toBe(true)
      const [e] = (await entriesOf(tx, w)).filter((x) => x.kind === 'comment')
      expect(await tagsOf(tx, e!.id)).toHaveLength(2)
      expect(await countNotes(tx, w)).toBe(0)
    })
  })

  it('a member of another project, tagged by handle, is never told (and no tag is stored)', async () => {
    await inRollback(async (tx) => {
      const w = await nworld(tx)
      expect((await postComment(tx, O(w), w.slug, w.card, { body: `hey @${w.elsewhere.handle}` })).ok).toBe(true)
      const [e] = (await entriesOf(tx, w)).filter((x) => x.kind === 'comment')
      expect(await tagsOf(tx, e!.id)).toHaveLength(0)
      expect(await countNotes(tx, w)).toBe(0)
    })
  })
})

describe('a role of another project', () => {
  it('reaches nobody, even a member of both projects that holds that role there', async () => {
    await inRollback(async (tx) => {
      const w = await nworld(tx)
      // dev belongs to BOTH projects and holds Developer in each; the other project's role id is named for a card of this one.
      await tx.insert(schema.projectMembers).values({ projectId: w.other.id, userId: w.dev.id })
      const [member] = await tx.select().from(schema.projectMembers).where(and(eq(schema.projectMembers.projectId, w.other.id), eq(schema.projectMembers.userId, w.dev.id)))
      await tx.insert(schema.projectMemberRoles).values({ projectId: w.other.id, memberId: member!.id, roleId: w.other.roles.developer! })
      const card = await cardRow(tx, w)
      const [entry] = (await entriesOf(tx, w)).slice(0, 1)
      const told = await notify(tx, {
        projectId: w.id,
        cardId: card.id,
        entryId: entry!.id,
        actorId: w.owner,
        targets: [{ cause: 'tag', roleId: w.other.roles.developer! }],
      })
      expect(told).toEqual({ userIds: [] })
      expect(await countNotes(tx, w)).toBe(0)
    })
  })
})

describe('Approver: people only', () => {
  it('a question to the Approver role, a move into Awaiting approval and an @approver tag tell the owner and not the agent that holds Approver', async () => {
    await inRollback(async (tx) => {
      const w = await nworld(tx)
      const t = await tokens(tx, w, [w.dev])
      const n = await mk(tx, w, 'refining')
      expect((await api.question(tx, t[w.dev.id]!, n, { body: 'Approve?', to: { role: 'approver' } })).status).toBe(201)
      expect((await api.comment(tx, t[w.dev.id]!, n, { body: 'cc @approver' })).status).toBe(201)
      const moved = await api.move(tx, t[w.dev.id]!, n, { from: 'refining', to: 'awaiting-approval', ...HANDOFF })
      expect(moved.status, JSON.stringify(await json(moved))).toBe(200)
      expect(await open(tx, w, n)).toEqual(['owner:handoff', 'owner:question', 'owner:tag'])
      expect((await notes(tx, w, { card: n })).filter((r) => r.closed === null).every((r) => r.via === 'approver')).toBe(true)
    })
  })

  it('an agent holding Approver is told when addressed or tagged by its handle', async () => {
    await inRollback(async (tx) => {
      const w = await nworld(tx)
      const t = await tokens(tx, w, [w.dev])
      expect((await api.question(tx, t[w.dev.id]!, w.card, { body: 'You there?', to: { user: w.apr.handle } })).status).toBe(201)
      expect((await api.comment(tx, t[w.dev.id]!, w.card, { body: `fyi @${w.apr.handle}` })).status).toBe(201)
      const rows = await notes(tx, w, { card: w.card })
      expect(rows.map((r) => `${r.who}:${r.cause}:${r.via}`)).toEqual(['apr:question:null', 'apr:tag:null'])
    })
  })
})

describe('handoff', () => {
  it('creating a card is a handoff into Backlog: the Product holders are told (browser)', async () => {
    await inRollback(async (tx) => {
      const w = await nworld(tx)
      const made = await createCard(tx, O(w), w.slug, { title: 'New', type: 'feature' })
      if (!made.ok) throw new Error('create')
      expect(await notes(tx, w, { card: made.value.number })).toEqual([
        { who: 'grok', cause: 'handoff', card: made.value.number, entry: made.value.entry, via: 'product', closed: null },
      ])
    })
  })

  it('creating a card through the API tells the Product holders too, but not the creator', async () => {
    await inRollback(async (tx) => {
      const w = await nworld(tx)
      await grantRole(tx, w, w.dev.id, 'product')
      const t = await tokens(tx, w, [w.dev])
      const { cardsPost } = await import('@/lib/agent-api/handlers')
      const { write } = await import('./agent-api-support')
      const res = await write(tx, 'create-card', cardsPost, '/cards', {}, { token: t[w.dev.id]!, key: `k-${Math.random()}`, body: { title: 'From an agent', type: 'feature' } })
      expect(res.status, JSON.stringify(await json(res))).toBe(201)
      expect(await open(tx, w, 2)).toEqual(['grok:handoff'])
    })
  })

  it('every kind of stage change tells the acting role of the stage it entered', async () => {
    await inRollback(async (tx) => {
      const w = await nworld(tx)
      const t = await tokens(tx, w, [w.grok])
      const n = await mk(tx, w, 'refining')
      // an agent moves it into Awaiting approval: the Approver role, so the owner (a person) and not the agent that holds the role
      const asked = await api.move(tx, t[w.grok.id]!, n, { from: 'refining', to: 'awaiting-approval', ...HANDOFF })
      expect(asked.status, JSON.stringify(await json(asked))).toBe(200)
      expect(await open(tx, w, n)).toEqual(['owner:handoff'])
      // the owner approves, which is his own act: Ready is the Developer role's
      const v = await versionOf(tx, w, n)
      expect((await approveCard(tx, O(w), w.slug, n, v)).ok).toBe(true)
      expect((await notes(tx, w, { card: n })).map((r) => `${r.who}:${r.via}:${r.closed}`).sort()).toEqual(['dev2:developer:null', 'dev:developer:null', 'grok:product:acted', 'owner:approver:acted'])
      // Ready to In development: both Developer holders again (closed and reopened)
      await mv(tx, w, n, { to: 'in-development' })
      expect(await open(tx, w, n)).toEqual(['dev2:handoff', 'dev:handoff'])
      // into In review: nobody acts there, and the previous items close
      await mv(tx, w, n, { to: 'in-review' })
      expect(await open(tx, w, n)).toEqual([])
      // to QA: grok (QA)
      await mv(tx, w, n, { to: 'qa-on-pre' })
      expect(await open(tx, w, n)).toEqual(['grok:handoff'])
      // sending back from Awaiting approval is a stage change too: Refining is the Product role's
      await put(tx, w, n, 'awaiting-approval')
      const again = await versionOf(tx, w, n)
      const back = await sendBackCard(tx, O(w), w.slug, n, again, { reason: 'Not good' })
      expect(back.ok, JSON.stringify(back)).toBe(true)
      expect(await open(tx, w, n)).toEqual(['grok:handoff'])
      // into Done: nobody
      await put(tx, w, n, 'in-review')
      await mv(tx, w, n, { to: 'done' })
      expect(await open(tx, w, n)).toEqual([])
    })
  })

  it('a stage whose acting role is archived tells nobody', async () => {
    await inRollback(async (tx) => {
      const w = await nworld(tx)
      const n = await mk(tx, w, 'awaiting-approval')
      await tx.execute(dsql`update public.project_roles set archived_at = now() where id = ${w.roles.developer}`)
      const before = await told(tx, w, n)
      const v = await versionOf(tx, w, n)
      expect((await approveCard(tx, O(w), w.slug, n, v)).ok).toBe(true)
      // The creation's item (Product) closed with the move; nothing new: the Developer role is archived.
      expect(await told(tx, w, n)).toEqual(before)
      expect(await open(tx, w, n)).toEqual([])
    })
  })

  it('creation is told apart from a move by the handoff entry\'s stage change kind, so one switch (NOTIFY_ON_CREATE) can turn it off', async () => {
    await inRollback(async (tx) => {
      const w = await nworld(tx)
      const made = await createCard(tx, O(w), w.slug, { title: 'New', type: 'feature' })
      if (!made.ok) throw new Error('create')
      const [change] = await tx.execute<{ kind: string; to_role_id: string }>(dsql`
        select kind, to_role_id from public.card_stage_changes c join public.cards k on k.id = c.card_id
        where k.project_id = ${w.id} and k.number = ${made.value.number}`)
      expect(change).toMatchObject({ kind: 'create', to_role_id: w.roles.product })
    })
  })
})

describe('tag', () => {
  it('tags a member by handle and every holder of a role, each once, and not the author', async () => {
    await inRollback(async (tx) => {
      const w = await nworld(tx)
      const t = await tokens(tx, w, [w.dev])
      const res = await api.comment(tx, t[w.dev.id]!, w.card, { body: `@${w.grok.handle} @developer @qa` })
      expect(res.status).toBe(201)
      const rows = await notes(tx, w, { card: w.card })
      // grok by handle and via qa: the name wins; dev2 via developer; dev is the author and does not hear of it
      expect(rows.map((r) => `${r.who}:${r.cause}:${r.via}`)).toEqual(['dev2:tag:developer', 'grok:tag:null'])
    })
  })

  it('a tag of an archived role stores nothing and tells nobody', async () => {
    await inRollback(async (tx) => {
      const w = await nworld(tx)
      await tx.execute(dsql`update public.project_roles set archived_at = now() where id = ${w.roles.developer}`)
      expect((await postComment(tx, O(w), w.slug, w.card, { body: '@developer' })).ok).toBe(true)
      const [e] = (await entriesOf(tx, w)).filter((x) => x.kind === 'comment')
      expect(await tagsOf(tx, e!.id)).toHaveLength(0)
      expect(await countNotes(tx, w)).toBe(0)
    })
  })

  it('an answer, a question and a Decision that tag someone tell them too', async () => {
    await inRollback(async (tx) => {
      const w = await nworld(tx)
      const q = await ask(tx, w, w.card, { toUserId: w.reader })
      expect((await askQuestion(tx, O(w), w.slug, w.card, { body: `see @${w.dev.handle}`, toUserId: w.reader })).ok).toBe(true)
      expect((await answerQuestion(tx, O(w), w.slug, w.card, { question: q, body: `ok @${w.dev2.handle}` })).ok).toBe(true)
      const d = await openDecision(tx, O(w), w.slug, w.card, decisionInput({ context: `choose @${w.grok.handle}` }))
      expect(d.ok).toBe(true)
      await tx.execute(dsql`set constraints all immediate`)
      expect(await told(tx, w, w.card)).toEqual(['dev2:tag', 'dev:tag', 'grok:tag', 'reader:question', 'reader:question'])
    })
  })
})

describe('answer and decision_picked', () => {
  it('browser: the asker is told of the answer, once, even when the answer tags the asker', async () => {
    await inRollback(async (tx) => {
      const w = await nworld(tx)
      const q = (await askQuestion(tx, { id: w.dev.id }, w.slug, w.card, { body: 'Is it ready?', toUserId: w.owner }))
      if (!q.ok) throw new Error('ask')
      const owner = await handleOf(tx, w.owner)
      // The asker is an agent here and asked the owner; the owner answers and tags the agent.
      expect((await answerQuestion(tx, O(w), w.slug, w.card, { question: q.value.entry, body: `Yes @${w.dev.handle}` })).ok).toBe(true)
      const rows = await notes(tx, w, { card: w.card })
      expect(rows.map((r) => `${r.who}:${r.cause}:${r.entry}:${r.closed}`)).toEqual([`owner:question:${q.value.entry}:acted`, `dev:answer:${q.value.entry + 1}:null`])
      expect(owner).toBeTruthy()
    })
  })

  it('API: an answer by an agent tells the owner who asked, and the owner gets his own items', async () => {
    await inRollback(async (tx) => {
      const w = await nworld(tx)
      const t = await tokens(tx, w, [w.dev])
      const q = await ask(tx, w, w.card, { toUserId: w.dev.id })
      const res = await api.answer(tx, t[w.dev.id]!, w.card, q, { body: 'Done.' })
      expect(res.status).toBe(201)
      expect((await notes(tx, w, { card: w.card })).map((r) => `${r.who}:${r.cause}:${r.closed}`)).toEqual(['dev:question:acted', 'owner:answer:null'])
    })
  })

  it('a Decision by an agent tells the people it tags; picking it tells the agent that asked', async () => {
    await inRollback(async (tx) => {
      const w = await nworld(tx)
      const d = await decide(tx, w, w.card, { context: `pick @${w.grok.handle}` }, { id: w.dev.id })
      expect(await open(tx, w, w.card)).toEqual(['grok:tag'])
      const picked = await pickOption(tx, O(w), w.slug, w.card, { decision: d, option: 2 })
      expect(picked.ok).toBe(true)
      expect(await open(tx, w, w.card)).toEqual(['dev:decision_picked', 'grok:tag'])
      const rows = await notes(tx, w, { card: w.card })
      expect(rows.find((r) => r.who === 'dev')).toMatchObject({ cause: 'decision_picked', entry: d, via: null })
    })
  })

  it('the owner picking his own Decision tells nobody', async () => {
    await inRollback(async (tx) => {
      const w = await nworld(tx)
      const d = await decide(tx, w, w.card)
      expect((await pickOption(tx, O(w), w.slug, w.card, { decision: d, option: 1 })).ok).toBe(true)
      expect(await countNotes(tx, w)).toBe(0)
    })
  })
})

describe('deduplication', () => {
  it('a question to the Developer role that also tags @dev gives dev one question row, by name (no role), and dev2 one via Developer', async () => {
    await inRollback(async (tx) => {
      const w = await nworld(tx)
      const q = await askQuestion(tx, O(w), w.slug, w.card, { body: `Ready @${w.dev.handle}?`, toRoleId: w.roles.developer })
      if (!q.ok) throw new Error('ask')
      expect((await notes(tx, w, { card: w.card })).map((r) => `${r.who}:${r.cause}:${r.via}`)).toEqual(['dev:question:null', 'dev2:question:developer'])
    })
  })

  it('a handle tag with a role tag of two roles that one member holds is one row, via the lower position', async () => {
    await inRollback(async (tx) => {
      const w = await nworld(tx)
      await grantRole(tx, w, w.dev.id, 'qa')
      expect((await postComment(tx, O(w), w.slug, w.card, { body: '@qa @developer' })).ok).toBe(true)
      const rows = await notes(tx, w, { card: w.card })
      // roles by position: product 0, developer 1, qa 2. dev holds developer and qa: developer wins.
      expect(rows.find((r) => r.who === 'dev')).toMatchObject({ cause: 'tag', via: 'developer' })
      expect(rows.filter((r) => r.who === 'dev')).toHaveLength(1)
    })
  })
})

describe('a refused write leaves no notification', () => {
  it('a forward move refused because a blocking question is open', async () => {
    await inRollback(async (tx) => {
      const w = await nworld(tx)
      const n = await mk(tx, w, 'refining')
      await ask(tx, w, n, { blocking: true, toUserId: w.dev.id })
      const before = await notes(tx, w)
      const moved = await mv(tx, w, n, { to: 'awaiting-approval' })
      expect(moved).toMatchObject({ ok: false })
      expect(await notes(tx, w)).toEqual(before)
    })
  })

  it('an answer refused as forbidden, and an addressee that does not exist', async () => {
    await inRollback(async (tx) => {
      const w = await nworld(tx)
      const t = await tokens(tx, w, [w.dev2])
      const q = await ask(tx, w, w.card, { toUserId: w.dev.id })
      const before = await notes(tx, w)
      const res = await api.answer(tx, t[w.dev2.id]!, w.card, q, { body: 'Not mine' })
      expect(res.status).toBe(403)
      const bad = await api.question(tx, t[w.dev2.id]!, w.card, { body: 'Who?', to: { user: 'nobody-here' } })
      expect(bad.status).toBe(422)
      expect(await notes(tx, w)).toEqual(before)
    })
  })

  it('a withdrawn question tells nobody (the asker\'s own item closes as obsolete)', async () => {
    await inRollback(async (tx) => {
      const w = await nworld(tx)
      const q = await ask(tx, w, w.card, { toUserId: w.dev.id })
      expect((await withdrawQuestion(tx, O(w), w.slug, w.card, q)).ok).toBe(true)
      expect(await notes(tx, w, { card: w.card })).toEqual([{ who: 'dev', cause: 'question', card: w.card, entry: q, via: null, closed: 'obsolete' }])
    })
  })
})

describe('the REST twins', () => {
  it('a comment by an agent tags a member by handle and a holder of a role: the same rows as the browser', async () => {
    await inRollback(async (tx) => {
      const w = await nworld(tx)
      const t = await tokens(tx, w, [w.grok])
      const res = await api.comment(tx, t[w.grok.id]!, w.card, { body: `look @${w.dev.handle} and @qa` })
      expect(res.status).toBe(201)
      // grok holds QA and is the author: only dev, by name.
      expect((await notes(tx, w, { card: w.card })).map((r) => `${r.who}:${r.cause}:${r.via}`)).toEqual(['dev:tag:null'])
    })
  })

  it('a move by an agent tells the Developer holders but not the mover, and closes the previous handoff items', async () => {
    await inRollback(async (tx) => {
      const w = await nworld(tx)
      const t = await tokens(tx, w, [w.dev2])
      const n = await mk(tx, w, 'awaiting-approval')
      expect((await approveCard(tx, O(w), w.slug, n, (await cardRow(tx, w, n)).version)).ok).toBe(true)
      expect(await open(tx, w, n)).toEqual(['dev2:handoff', 'dev:handoff'])
      const res = await api.move(tx, t[w.dev2.id]!, n, { from: 'ready', to: 'in-development', ...HANDOFF })
      expect(res.status, JSON.stringify(await json(res))).toBe(200)
      expect(await open(tx, w, n)).toEqual(['dev:handoff'])
      expect((await notes(tx, w, { card: n })).filter((r) => r.who === 'dev2').map((r) => r.closed)).toEqual(['acted'])
    })
  })

  it('a refused API write leaves only its log row and no notification', async () => {
    await inRollback(async (tx) => {
      const w = await nworld(tx)
      const t = await tokens(tx, w, [w.dev2])
      const q = await ask(tx, w, w.card, { toUserId: w.dev.id })
      const before = await notes(tx, w)
      const logBefore = await logCount(tx, w)
      expect((await api.answer(tx, t[w.dev2.id]!, w.card, q, { body: `Not mine @${w.grok.handle}` })).status).toBe(403)
      expect((await api.question(tx, t[w.dev2.id]!, w.card, { body: `Who @${w.grok.handle}?`, to: { user: 'nobody-here' } })).status).toBe(422)
      expect(await notes(tx, w)).toEqual(before)
      expect(await logCount(tx, w)).toBe(logBefore + 2)
    })
  })
})

// Decision 49: the asker hears of a withdrawal by someone else. In practice only the owner withdraws an agent's question or
// Decision, so only agents receive it (task A8e). Specs: specs/features/threads.md, "Notifications".
describe('withdrawn (task A8e)', () => {
  const asDev = (w: NWorld) => ({ id: w.dev.id })
  /** `who` asks a question and returns its entry number. */
  const askAs = async (tx: Tx, w: NWorld, who: { id: string }, o: Record<string, unknown>, card = w.card) => {
    const r = await askQuestion(tx, who, w.slug, card, { body: 'Is this ready?', ...o })
    if (!r.ok) throw new Error(`could not ask: ${JSON.stringify(r)}`)
    return r.value.entry
  }
  const withdrawnRows = async (tx: Tx, w: NWorld) => (await notes(tx, w)).filter((r) => r.cause === 'withdrawn')
  const rowsOn = async (tx: Tx, w: NWorld, who: string, entry: number, card = w.card) =>
    (await notes(tx, w, { card })).filter((r) => r.who === who && r.entry === entry).map((r) => `${r.cause}:${r.closed}`)

  it('the owner withdrawing the question an agent asked of a member tells the agent, by name, and nobody else', async () => {
    await inRollback(async (tx) => {
      const w = await nworld(tx)
      const q = await askAs(tx, w, asDev(w), { toUserId: w.grok.id })
      expect((await withdrawQuestion(tx, O(w), w.slug, w.card, q)).ok).toBe(true)
      expect(await withdrawnRows(tx, w)).toEqual([{ who: 'dev', cause: 'withdrawn', card: w.card, entry: q, via: null, closed: null }])
      // The addressee's own item closed as before, and the owner got nothing.
      expect(await rowsOn(tx, w, 'grok', q)).toEqual(['question:obsolete'])
      expect((await notes(tx, w)).filter((r) => r.who === 'owner')).toEqual([])
    })
  })

  it('a question to a role: only the asker is told, not the holders of the role', async () => {
    await inRollback(async (tx) => {
      const w = await nworld(tx)
      const q = await askAs(tx, w, asDev(w), { toRoleId: w.roles.developer })
      expect(await open(tx, w, w.card)).toEqual(['dev2:question'])
      expect((await withdrawQuestion(tx, O(w), w.slug, w.card, q)).ok).toBe(true)
      expect((await withdrawnRows(tx, w)).map((r) => r.who)).toEqual(['dev'])
      expect(await open(tx, w, w.card)).toEqual(['dev:withdrawn'])
      expect(await rowsOn(tx, w, 'dev2', q)).toEqual(['question:obsolete'])
    })
  })

  it('the owner withdrawing an agent\'s Decision tells the agent; the approver and the owner get nothing', async () => {
    await inRollback(async (tx) => {
      const w = await nworld(tx)
      const d = await decide(tx, w, w.card, {}, asDev(w))
      expect(await notes(tx, w)).toEqual([])
      expect((await withdrawDecision(tx, O(w), w.slug, w.card, d)).ok).toBe(true)
      expect(await notes(tx, w)).toEqual([{ who: 'dev', cause: 'withdrawn', card: w.card, entry: d, via: null, closed: null }])
    })
  })

  it('self-withdrawal tells nobody: an agent withdrawing its own question and its own Decision', async () => {
    await inRollback(async (tx) => {
      const w = await nworld(tx)
      const q = await askAs(tx, w, asDev(w), { toUserId: w.grok.id })
      expect((await withdrawQuestion(tx, asDev(w), w.slug, w.card, q)).ok).toBe(true)
      const d = await decide(tx, w, w.card, {}, asDev(w))
      expect((await withdrawDecision(tx, asDev(w), w.slug, w.card, d)).ok).toBe(true)
      expect(await withdrawnRows(tx, w)).toEqual([])
      expect(await told(tx, w, w.card)).toEqual(['grok:question'])
    })
  })

  it('the owner withdrawing his own question and Decision tells nobody', async () => {
    await inRollback(async (tx) => {
      const w = await nworld(tx)
      const q = await ask(tx, w, w.card, { toUserId: w.dev.id })
      const d = await decide(tx, w, w.card)
      expect((await withdrawQuestion(tx, O(w), w.slug, w.card, q)).ok).toBe(true)
      expect((await withdrawDecision(tx, O(w), w.slug, w.card, d)).ok).toBe(true)
      expect(await withdrawnRows(tx, w)).toEqual([])
    })
  })

  it('a disabled asker is not told, and is not told when enabled again (no backfill)', async () => {
    await inRollback(async (tx) => {
      const w = await nworld(tx)
      const q = await askAs(tx, w, asDev(w), { toUserId: w.grok.id })
      const d = await decide(tx, w, w.card, {}, asDev(w))
      await tx.execute(dsql`update public.users set disabled_at = now() where id = ${w.dev.id}`)
      expect((await withdrawQuestion(tx, O(w), w.slug, w.card, q)).ok).toBe(true)
      expect((await withdrawDecision(tx, O(w), w.slug, w.card, d)).ok).toBe(true)
      expect(await withdrawnRows(tx, w)).toEqual([])
      await tx.execute(dsql`update public.users set disabled_at = null where id = ${w.dev.id}`)
      expect(await withdrawnRows(tx, w)).toEqual([])
    })
  })

  it('an asker that is no longer a member is not told, and the withdrawal still works', async () => {
    await inRollback(async (tx) => {
      const w = await nworld(tx)
      const q = await askAs(tx, w, asDev(w), { toUserId: w.grok.id })
      await tx.execute(dsql`
        delete from public.project_member_roles
        where member_id = (select id from public.project_members where project_id = ${w.id} and user_id = ${w.dev.id})`)
      await tx.execute(dsql`delete from public.project_members where project_id = ${w.id} and user_id = ${w.dev.id}`)
      expect((await withdrawQuestion(tx, O(w), w.slug, w.card, q)).ok).toBe(true)
      expect(await withdrawnRows(tx, w)).toEqual([])
    })
  })

  it('a refused withdrawal writes nothing: forbidden, a second one, an archived card, not a question, an answered question', async () => {
    await inRollback(async (tx) => {
      const w = await nworld(tx)
      // forbidden: another agent
      const q1 = await askAs(tx, w, asDev(w), { toUserId: w.grok.id })
      let before = await notes(tx, w)
      expect(await withdrawQuestion(tx, { id: w.grok.id }, w.slug, w.card, q1)).toEqual({ ok: false, reason: 'forbidden' })
      expect(await withdrawDecision(tx, { id: w.grok.id }, w.slug, w.card, q1)).toMatchObject({ ok: false })
      expect(await notes(tx, w)).toEqual(before)
      // a second withdrawal (the first one told dev)
      expect((await withdrawQuestion(tx, O(w), w.slug, w.card, q1)).ok).toBe(true)
      before = await notes(tx, w)
      expect(await withdrawnRows(tx, w)).toHaveLength(1)
      expect(await withdrawQuestion(tx, O(w), w.slug, w.card, q1)).toMatchObject({ ok: false, reason: 'already-closed' })
      expect(await notes(tx, w)).toEqual(before)
      // not a question: a comment's number
      await postComment(tx, O(w), w.slug, w.card, { body: 'just a comment' })
      const comment = (await entriesOf(tx, w)).filter((e) => e.kind === 'comment').at(-1)!.number
      expect(await withdrawQuestion(tx, O(w), w.slug, w.card, comment)).toMatchObject({ ok: false, reason: 'not-a-question' })
      // an answered question
      const q2 = await askAs(tx, w, asDev(w), { toUserId: w.owner })
      expect((await answerQuestion(tx, O(w), w.slug, w.card, { question: q2, body: 'ok' })).ok).toBe(true)
      before = await notes(tx, w)
      expect(await withdrawQuestion(tx, O(w), w.slug, w.card, q2)).toMatchObject({ ok: false, reason: 'already-closed' })
      expect(await notes(tx, w)).toEqual(before)
      // an archived card
      const q3 = await askAs(tx, w, asDev(w), { toUserId: w.grok.id })
      expect((await archiveCard(tx, O(w), w.slug, w.card)).ok).toBe(true)
      before = await notes(tx, w)
      expect(await withdrawQuestion(tx, O(w), w.slug, w.card, q3)).toMatchObject({ ok: false, reason: 'archived' })
      expect(await notes(tx, w)).toEqual(before)
    })
  })

  describe('the unique key (user, entry): every combination in which the asker could already hold a row on the entry', () => {
    it('(a) a question to a role the asker holds, tagging the asker by handle and by role: no row before, one withdrawn row after', async () => {
      await inRollback(async (tx) => {
        const w = await nworld(tx)
        const q = await askAs(tx, w, asDev(w), { body: `@${w.dev.handle} and @developer`, toRoleId: w.roles.developer })
        expect(await rowsOn(tx, w, 'dev', q)).toEqual([])
        expect((await withdrawQuestion(tx, O(w), w.slug, w.card, q)).ok).toBe(true)
        expect(await rowsOn(tx, w, 'dev', q)).toEqual(['withdrawn:null'])
      })
    })

    it('(b) a question the asker puts to itself: no row before, one withdrawn row after', async () => {
      await inRollback(async (tx) => {
        const w = await nworld(tx)
        const q = await askAs(tx, w, asDev(w), { toUserId: w.dev.id })
        expect(await rowsOn(tx, w, 'dev', q)).toEqual([])
        expect((await withdrawQuestion(tx, O(w), w.slug, w.card, q)).ok).toBe(true)
        expect(await rowsOn(tx, w, 'dev', q)).toEqual(['withdrawn:null'])
      })
    })

    it('(c) a Decision that tags its asker in its context: no row before, one withdrawn row after', async () => {
      await inRollback(async (tx) => {
        const w = await nworld(tx)
        const d = await decide(tx, w, w.card, { context: `deciding @${w.dev.handle}` }, asDev(w))
        expect(await rowsOn(tx, w, 'dev', d)).toEqual([])
        expect((await withdrawDecision(tx, O(w), w.slug, w.card, d)).ok).toBe(true)
        expect(await rowsOn(tx, w, 'dev', d)).toEqual(['withdrawn:null'])
      })
    })

    it('(d) the asker already holds an open tag, handoff and answer item on the same card: the withdrawn item is a fourth', async () => {
      await inRollback(async (tx) => {
        const w = await nworld(tx)
        const n = await mk(tx, w, 'awaiting-approval')
        expect((await approveCard(tx, O(w), w.slug, n, (await cardRow(tx, w, n)).version)).ok).toBe(true)
        expect((await postComment(tx, O(w), w.slug, n, { body: `see @${w.dev.handle}` })).ok).toBe(true)
        const mine = await askAs(tx, w, asDev(w), { toUserId: w.owner }, n)
        expect((await answerQuestion(tx, O(w), w.slug, n, { question: mine, body: 'ok' })).ok).toBe(true)
        const q = await askAs(tx, w, asDev(w), { toUserId: w.grok.id }, n)
        expect((await open(tx, w, n)).filter((x) => x.startsWith('dev:'))).toEqual(['dev:answer', 'dev:handoff', 'dev:tag'])
        expect((await withdrawQuestion(tx, O(w), w.slug, n, q)).ok).toBe(true)
        expect((await open(tx, w, n)).filter((x) => x.startsWith('dev:'))).toEqual(['dev:answer', 'dev:handoff', 'dev:tag', 'dev:withdrawn'])
        expect(await rowsOn(tx, w, 'dev', q, n)).toEqual(['withdrawn:null'])
      })
    })

    it('(e) another Decision of the asker was picked: decision_picked on that one and withdrawn on this one coexist', async () => {
      await inRollback(async (tx) => {
        const w = await nworld(tx)
        const picked = await decide(tx, w, w.card, {}, asDev(w))
        const other = await decide(tx, w, w.card, {}, asDev(w))
        expect((await pickOption(tx, O(w), w.slug, w.card, { decision: picked, option: 1 })).ok).toBe(true)
        expect((await withdrawDecision(tx, O(w), w.slug, w.card, other)).ok).toBe(true)
        expect(await rowsOn(tx, w, 'dev', picked)).toEqual(['decision_picked:null'])
        expect(await rowsOn(tx, w, 'dev', other)).toEqual(['withdrawn:null'])
      })
    })

    it('a pick, then a withdrawal, and a withdrawal, then a pick: the first one wins, the second is already-closed and writes nothing', async () => {
      await inRollback(async (tx) => {
        const w = await nworld(tx)
        const a = await decide(tx, w, w.card, {}, asDev(w))
        const b = await decide(tx, w, w.card, {}, asDev(w))
        expect((await pickOption(tx, O(w), w.slug, w.card, { decision: a, option: 1 })).ok).toBe(true)
        expect(await withdrawDecision(tx, O(w), w.slug, w.card, a)).toMatchObject({ ok: false, reason: 'already-closed' })
        expect(await rowsOn(tx, w, 'dev', a)).toEqual(['decision_picked:null'])
        expect((await withdrawDecision(tx, O(w), w.slug, w.card, b)).ok).toBe(true)
        expect(await pickOption(tx, O(w), w.slug, w.card, { decision: b, option: 1 })).toMatchObject({ ok: false, reason: 'already-closed' })
        expect(await rowsOn(tx, w, 'dev', b)).toEqual(['withdrawn:null'])
      })
    })
  })
})

describe('the cause is rolled back with everything else', () => {
  it('moveCard over a card from another stage leaves the notifications as they were when the write is refused as stale', async () => {
    await inRollback(async (tx) => {
      const w = await nworld(tx)
      const n = await mk(tx, w, 'backlog')
      const before = await notes(tx, w)
      const r = await moveCard(tx, O(w), w.slug, n, { from: 'ready', to: 'refining' })
      expect(r).toMatchObject({ ok: false })
      expect(await notes(tx, w)).toEqual(before)
    })
  })
})
