import { and, eq, sql as dsql } from 'drizzle-orm'
import { afterAll, describe, expect, it } from 'vitest'
import { authenticateToken } from '@/lib/agent-auth/authenticate'
import { createAgentToken, listAgentTokens, revokeAgentToken } from '@/lib/agent-tokens/data'
import {
  addCriterion,
  approveCard,
  archiveCard,
  blockCard,
  createCard,
  editCard,
  editCriterion,
  getCard,
  listBoard,
  removeCriterion,
  sendBackCard,
  setCardLinks,
  unarchiveCard,
  unblockCard,
} from '@/lib/cards/data'
import * as schema from '@/lib/db/schema'
import { addAgent, addExistingUser, disableUser, enableUser, listAddableUsers, listMembers, setMemberRoles } from '@/lib/members/data'
import { createProject, renameProject } from '@/lib/projects/data'
import {
  answerQuestion,
  askQuestion,
  canAnswerQuestion,
  canWithdrawQuestion,
  loadThread,
  openDecision,
  pickOption,
  postComment,
  removeEntryText,
  withdrawDecision,
  withdrawQuestion,
} from '@/lib/threads/data'
import { addBot, board, mint } from './agent-tokens-support'
import { decide, decisionInput, grantApprover, grantRole } from './decisions-support'
import { sql, uniq } from './helpers'
import { O, agentMember, cardRow, counts, inRollback, world, type Tx, type World } from './threads-support'
import { ask as askOwner, mk, mv, state } from './workflow-support'

afterAll(async () => {
  await sql.end()
})

// The matrix of task A5 (decisions 33 and 34): an agent that is a member of a project writes cards, and only that. Every agent is
// a real `users` row with a real membership; nothing is replaced. Every refusal is followed by a check that nothing was written.

const NIL = '00000000-0000-4000-8000-000000000000'
const FIELDS = { note: 'Moved it on', verified: 'Unit tests pass', notVerified: 'Not run on staging', nextStep: 'QA to check the form' }

type Who = 'owner' | 'agent' | 'reader' | 'gone' | 'elsewhere' | 'removed' | 'stranger'
type Ctx = { w: World; removed: string; actor: (who: Who) => { id: string } }

async function setup(tx: Tx): Promise<Ctx> {
  const w = await world(tx)
  const removed = await agentMember(tx, w.id, `removed-${uniq()}`)
  await tx.execute(dsql`delete from public.project_members where project_id = ${w.id} and user_id = ${removed}`)
  const ids: Record<Who, string> = { owner: w.owner, agent: w.agent.id, reader: w.reader, gone: w.gone.id, elsewhere: w.elsewhere.id, removed, stranger: w.stranger }
  return { w, removed, actor: (who) => ({ id: ids[who] }) }
}

const allAudit = (tx: Tx, w: World) => tx.select().from(schema.auditLog).where(eq(schema.auditLog.projectId, w.id))
const NOT_FOUND = { ok: false, reason: 'not-found' }
const FORBIDDEN = { ok: false, reason: 'forbidden' }

type Call = (tx: Tx, a: { id: string }, w: World, n: number, v: number) => Promise<unknown>
const cardCalls: Record<string, { call: Call; pre?: (tx: Tx, w: World, n: number) => Promise<void> }> = {
  createCard: { call: (tx, a, w) => createCard(tx, a, w.slug, { title: 'new', type: 'bug' }) },
  editCard: { call: (tx, a, w, n, v) => editCard(tx, a, w.slug, n, v, { title: 'edited', type: 'bug' }) },
  setCardLinks: { call: (tx, a, w, n, v) => setCardLinks(tx, a, w.slug, n, v, { branch: 'feat/x' }) },
  addCriterion: { call: (tx, a, w, n, v) => addCriterion(tx, a, w.slug, n, v, { text: 'another' }) },
  editCriterion: { call: (tx, a, w, n, v) => editCriterion(tx, a, w.slug, n, v, 1, { text: 'changed' }) },
  removeCriterion: { call: (tx, a, w, n, v) => removeCriterion(tx, a, w.slug, n, v, 1) },
  blockCard: { call: (tx, a, w, n) => blockCard(tx, a, w.slug, n, { reason: 'waiting' }) },
  unblockCard: {
    call: (tx, a, w, n) => unblockCard(tx, a, w.slug, n),
    pre: async (tx, w, n) => void (await blockCard(tx, O(w), w.slug, n, { reason: 'x' })),
  },
  moveCard: { call: (tx, a, w, n) => mv(tx, w, n, { to: 'refining', ...FIELDS }, a) },
}

describe('card writes (1 to 8 and 11)', () => {
  it.each(Object.entries(cardCalls))('%s: the owner and an enabled agent member write; the audit actor is the agent', async (name, { call, pre }) => {
    for (const who of ['owner', 'agent'] as const) {
      await inRollback(async (tx) => {
        const c = await setup(tx)
        const n = await mk(tx, c.w, 'backlog')
        await pre?.(tx, c.w, n)
        const ver = (await cardRow(tx, c.w, n)).version
        const before = new Set((await allAudit(tx, c.w)).map((r) => r.id))
        const r = await call(tx, c.actor(who), c.w, n, ver)
        expect(r, `${name} by ${who}`).toMatchObject({ ok: true })
        const fresh = (await allAudit(tx, c.w)).filter((r) => !before.has(r.id))
        expect(fresh.length).toBeGreaterThan(0)
        expect(fresh.every((r) => r.actorUserId === c.actor(who).id)).toBe(true)
      })
    }
  })

  it.each(Object.entries(cardCalls))('%s: the others are refused and nothing is written', async (_name, { call, pre }) => {
    await inRollback(async (tx) => {
      const c = await setup(tx)
      const n = await mk(tx, c.w, 'backlog')
      await pre?.(tx, c.w, n)
      const ver = (await cardRow(tx, c.w, n)).version
      const snapshot = async () => ({ card: await cardRow(tx, c.w, n), counts: await counts(tx, c.w, n), audit: (await allAudit(tx, c.w)).length })
      const before = await snapshot()
      expect(await call(tx, c.actor('reader'), c.w, n, ver)).toEqual(FORBIDDEN)
      for (const who of ['gone', 'elsewhere', 'removed', 'stranger'] as const) expect(await call(tx, c.actor(who), c.w, n, ver), who).toEqual(NOT_FOUND)
      expect(await call(tx, { id: NIL }, c.w, n, ver)).toEqual(NOT_FOUND)
      expect(await call(tx, { id: 'not-a-uuid' }, c.w, n, ver)).toEqual(NOT_FOUND)
      // An agent that is disabled meanwhile, and then the project archived.
      await tx.execute(dsql`update public.users set disabled_at = now() where id = ${c.w.agent.id}`)
      expect(await call(tx, c.actor('agent'), c.w, n, ver)).toEqual(NOT_FOUND)
      await tx.execute(dsql`update public.users set disabled_at = null where id = ${c.w.agent.id}`)
      await tx.execute(dsql`update public.projects set archived_at = now() where id = ${c.w.id}`)
      expect(await call(tx, c.actor('agent'), c.w, n, ver)).toEqual(NOT_FOUND)
      expect(await call(tx, c.actor('owner'), c.w, n, ver)).toEqual(NOT_FOUND)
      expect(await snapshot()).toEqual(before)
    })
  })

  it('a move by an agent without the handoff is refused; to Done with a handoff it is allowed (decision 33)', async () => {
    await inRollback(async (tx) => {
      const c = await setup(tx)
      const n = await mk(tx, c.w, 'qa-on-pre')
      const agent = c.actor('agent')
      expect(await mv(tx, c.w, n, { to: 'done' }, agent)).toMatchObject({ ok: false, reason: 'handoff-incomplete' })
      expect(await mv(tx, c.w, n, { to: 'done', ...FIELDS }, agent)).toMatchObject({ ok: true })
    })
  })
})

describe('archive and restore (9, 10): the owner only', () => {
  it('refuses an agent and a reader, on a live and on an archived card, before the card is even looked up', async () => {
    await inRollback(async (tx) => {
      const c = await setup(tx)
      const n = await mk(tx, c.w, 'backlog')
      const live = await counts(tx, c.w, n)
      const audits = (await allAudit(tx, c.w)).length
      for (const who of ['agent', 'reader'] as const) {
        expect(await archiveCard(tx, c.actor(who), c.w.slug, n)).toEqual(FORBIDDEN)
        expect(await archiveCard(tx, c.actor(who), c.w.slug, 9999)).toEqual(FORBIDDEN)
        expect(await unarchiveCard(tx, c.actor(who), c.w.slug, n)).toEqual(FORBIDDEN)
      }
      expect(await counts(tx, c.w, n)).toEqual(live)
      expect((await cardRow(tx, c.w, n)).archivedAt).toBeNull()
      expect((await allAudit(tx, c.w)).length).toBe(audits)
      expect(await archiveCard(tx, c.actor('owner'), c.w.slug, n)).toMatchObject({ ok: true, value: { changed: true } })
      const archived = await counts(tx, c.w, n)
      for (const who of ['agent', 'reader'] as const) expect(await unarchiveCard(tx, c.actor(who), c.w.slug, n)).toEqual(FORBIDDEN)
      expect(await counts(tx, c.w, n)).toEqual(archived)
      expect((await cardRow(tx, c.w, n)).archivedAt).not.toBeNull()
      expect(await unarchiveCard(tx, c.actor('owner'), c.w.slug, n)).toMatchObject({ ok: true, value: { changed: true } })
    })
  })

  it('answers not-found to an agent that cannot see the project', async () => {
    await inRollback(async (tx) => {
      const c = await setup(tx)
      for (const who of ['gone', 'elsewhere', 'removed'] as const) {
        expect(await archiveCard(tx, c.actor(who), c.w.slug, c.w.card), who).toEqual(NOT_FOUND)
        expect(await unarchiveCard(tx, c.actor(who), c.w.slug, c.w.card), who).toEqual(NOT_FOUND)
      }
    })
  })
})

describe('approve and send back (12, 13)', () => {
  it('an agent holding the Approver role is refused; a person holding it who is not the owner is forbidden', async () => {
    await inRollback(async (tx) => {
      const c = await setup(tx)
      await grantApprover(tx, c.w, c.w.agent.id)
      await grantApprover(tx, c.w, c.w.reader)
      const n = await mk(tx, c.w, 'awaiting-approval')
      const ver = (await cardRow(tx, c.w, n)).version
      const before = { card: await cardRow(tx, c.w, n), audit: (await allAudit(tx, c.w)).length }
      expect(await approveCard(tx, c.actor('agent'), c.w.slug, n, ver)).toEqual({ ok: false, reason: 'not-approver' })
      expect(await sendBackCard(tx, c.actor('agent'), c.w.slug, n, ver, { reason: 'no' })).toEqual({ ok: false, reason: 'not-approver' })
      expect(await approveCard(tx, c.actor('reader'), c.w.slug, n, ver)).toEqual(FORBIDDEN)
      expect(await sendBackCard(tx, c.actor('reader'), c.w.slug, n, ver, { reason: 'no' })).toEqual(FORBIDDEN)
      expect({ card: await cardRow(tx, c.w, n), audit: (await allAudit(tx, c.w)).length }).toEqual(before)
    })
  })
})

describe('thread writes (14, 15, 18)', () => {
  const calls: Record<string, (tx: Tx, a: { id: string }, w: World) => Promise<unknown>> = {
    postComment: (tx, a, w) => postComment(tx, a, w.slug, w.card, { body: 'hello' }),
    askQuestion: (tx, a, w) => askQuestion(tx, a, w.slug, w.card, { body: 'Is it?', toRoleId: w.roles.qa }),
    openDecision: (tx, a, w) => openDecision(tx, a, w.slug, w.card, decisionInput()),
  }
  it.each(Object.entries(calls))('%s: an agent writes (audit actor is the agent); the others are refused and write nothing', async (_name, call) => {
    await inRollback(async (tx) => {
      const c = await setup(tx)
      const before = await counts(tx, c.w)
      expect(await call(tx, c.actor('reader'), c.w)).toEqual(FORBIDDEN)
      for (const who of ['gone', 'elsewhere', 'removed', 'stranger'] as const) expect(await call(tx, c.actor(who), c.w), who).toEqual(NOT_FOUND)
      expect(await counts(tx, c.w)).toEqual(before)
      const auditBefore = new Set((await allAudit(tx, c.w)).map((r) => r.id))
      expect(await call(tx, c.actor('agent'), c.w)).toMatchObject({ ok: true })
      const fresh = (await allAudit(tx, c.w)).filter((r) => !auditBefore.has(r.id))
      expect(fresh.length).toBe(1)
      expect(fresh[0]!.actorUserId).toBe(c.w.agent.id)
      await archiveCard(tx, c.actor('owner'), c.w.slug, c.w.card)
      expect(await call(tx, c.actor('agent'), c.w)).toEqual({ ok: false, reason: 'archived' })
    })
  })
})

describe('answering a question (16)', () => {
  const ask = async (tx: Tx, c: Ctx, to: { toUserId?: string; toRoleId?: string }, by: Who = 'owner') => {
    const r = await askQuestion(tx, c.actor(by), c.w.slug, c.w.card, { body: 'Question?', ...to })
    if (!r.ok) throw new Error(`could not ask: ${JSON.stringify(r)}`)
    return r.value.entry
  }
  const answer = (tx: Tx, c: Ctx, who: Who, q: number) => answerQuestion(tx, c.actor(who), c.w.slug, c.w.card, { question: q, body: 'An answer' })
  const refused = async (tx: Tx, c: Ctx, who: Who, q: number, expected: unknown = FORBIDDEN) => {
    const before = await counts(tx, c.w)
    expect(await answer(tx, c, who, q), who).toEqual(expected)
    expect(await counts(tx, c.w)).toEqual(before)
  }

  it('a role holder answers; one who does not hold the role, the owner (any), and the asker rules', async () => {
    await inRollback(async (tx) => {
      const c = await setup(tx)
      await grantRole(tx, c.w, c.w.agent.id, 'qa')
      const q = await ask(tx, c, { toRoleId: c.w.roles.qa })
      await refused(tx, c, 'reader', q)
      const before = new Set((await allAudit(tx, c.w)).map((r) => r.id))
      expect(await answer(tx, c, 'agent', q)).toMatchObject({ ok: true })
      expect((await allAudit(tx, c.w)).filter((r) => !before.has(r.id) && r.action === 'thread.answer')[0]).toMatchObject({ actorUserId: c.w.agent.id })
      const q2 = await ask(tx, c, { toRoleId: c.w.roles.developer })
      await refused(tx, c, 'agent', q2)
      expect(await answer(tx, c, 'owner', q2)).toMatchObject({ ok: true })
    })
  })

  it('a role that is archived no longer lets its holder answer; the owner still can', async () => {
    await inRollback(async (tx) => {
      const c = await setup(tx)
      await grantRole(tx, c.w, c.w.agent.id, 'qa')
      const q = await ask(tx, c, { toRoleId: c.w.roles.qa })
      await tx.execute(dsql`update public.project_roles set archived_at = now() where id = ${c.w.roles.qa}`)
      await refused(tx, c, 'agent', q)
      expect(await answer(tx, c, 'owner', q)).toMatchObject({ ok: true })
    })
  })

  it('a role of the OTHER project with the same key does not count', async () => {
    await inRollback(async (tx) => {
      const c = await setup(tx)
      const q = await ask(tx, c, { toRoleId: c.w.roles.qa })
      // The agent holds "qa" only in its own roles of another project (it is not a member there); give it the other project's role by SQL.
      await tx.execute(dsql`
        insert into public.project_members (project_id, user_id) values (${c.w.other.id}, ${c.w.agent.id})`)
      await tx.execute(dsql`
        insert into public.project_member_roles (member_id, role_id, project_id)
        select m.id, ${c.w.other.roles.qa!}::uuid, ${c.w.other.id}::uuid from public.project_members m where m.project_id = ${c.w.other.id} and m.user_id = ${c.w.agent.id}`)
      await refused(tx, c, 'agent', q)
    })
  })

  it('addressed to a user: only that user and the owner', async () => {
    await inRollback(async (tx) => {
      const c = await setup(tx)
      const other = await agentMember(tx, c.w.id, `other-${uniq()}`)
      const toAgent = await ask(tx, c, { toUserId: c.w.agent.id })
      await refused(tx, c, 'reader', toAgent)
      expect(await answerQuestion(tx, { id: other }, c.w.slug, c.w.card, { question: toAgent, body: 'x' })).toEqual(FORBIDDEN)
      expect(await answer(tx, c, 'agent', toAgent)).toMatchObject({ ok: true })
      // addressed to another agent
      const toOther = await ask(tx, c, { toUserId: other })
      await refused(tx, c, 'agent', toOther)
      // addressed to the owner
      const toOwner = await ask(tx, c, { toUserId: c.w.owner })
      await refused(tx, c, 'agent', toOwner)
      // addressed to the agent and asked by it
      const own = await ask(tx, c, { toUserId: c.w.agent.id }, 'agent')
      expect(await answer(tx, c, 'agent', own)).toMatchObject({ ok: true })
    })
  })

  it('an agent holding Approver cannot answer a blocking question addressed to the Approver role, so it cannot clear the owner’s hold', async () => {
    await inRollback(async (tx) => {
      const c = await setup(tx)
      await grantApprover(tx, c.w, c.w.agent.id)
      const n = await mk(tx, c.w, 'qa-on-pre')
      const agent = c.actor('agent')
      const q = await askOwner(tx, c.w, n, { blocking: true, toRoleId: c.w.roles.approver })
      expect(await mv(tx, c.w, n, { to: 'done', ...FIELDS }, agent)).toMatchObject({ ok: false, reason: 'blocking-open' })
      const before = await state(tx, c.w, n)
      const audits = (await allAudit(tx, c.w)).length
      expect(await answerQuestion(tx, agent, c.w.slug, n, { question: q, body: 'Clearing it' })).toEqual(FORBIDDEN)
      expect(await state(tx, c.w, n)).toEqual(before)
      expect((await allAudit(tx, c.w)).length).toBe(audits)
      expect(await mv(tx, c.w, n, { to: 'done', ...FIELDS }, agent)).toMatchObject({ ok: false, reason: 'blocking-open' })
      expect(await answerQuestion(tx, c.actor('owner'), c.w.slug, n, { question: q, body: 'Go ahead' })).toMatchObject({ ok: true })
      expect(await mv(tx, c.w, n, { to: 'done', ...FIELDS }, agent)).toMatchObject({ ok: true })
    })
  })

  it('an agent holding another role still answers a question addressed to that role', async () => {
    await inRollback(async (tx) => {
      const c = await setup(tx)
      await grantApprover(tx, c.w, c.w.agent.id)
      await grantRole(tx, c.w, c.w.agent.id, 'qa')
      const q = await ask(tx, c, { toRoleId: c.w.roles.qa })
      expect(await answer(tx, c, 'agent', q)).toMatchObject({ ok: true })
    })
  })

  it('addressed to a person who is not the owner: that person is forbidden (decision 11), the owner answers', async () => {
    await inRollback(async (tx) => {
      const c = await setup(tx)
      const q = await ask(tx, c, { toUserId: c.w.reader })
      await refused(tx, c, 'reader', q)
      await refused(tx, c, 'agent', q)
      expect(await answer(tx, c, 'owner', q)).toMatchObject({ ok: true })
    })
  })

  it('addressed to an agent that is disabled afterwards: it is not-found, the owner answers', async () => {
    await inRollback(async (tx) => {
      const c = await setup(tx)
      const q = await ask(tx, c, { toUserId: c.w.agent.id })
      await tx.execute(dsql`update public.users set disabled_at = now() where id = ${c.w.agent.id}`)
      await refused(tx, c, 'agent', q, NOT_FOUND)
      expect(await answer(tx, c, 'owner', q)).toMatchObject({ ok: true })
    })
  })

  it('a Decision is not a question, and the agent that is not in the project cannot answer', async () => {
    await inRollback(async (tx) => {
      const c = await setup(tx)
      const d = await decide(tx, c.w, c.w.card)
      await refused(tx, c, 'agent', d, { ok: false, reason: 'not-a-question' })
      const q = await ask(tx, c, { toRoleId: c.w.roles.qa })
      for (const who of ['elsewhere', 'removed', 'stranger'] as const) await refused(tx, c, who, q, NOT_FOUND)
    })
  })
})

describe('withdrawing a question (17)', () => {
  it('an agent withdraws its own, not the owner’s; the owner withdraws either', async () => {
    await inRollback(async (tx) => {
      const c = await setup(tx)
      const mine = await askQuestion(tx, c.actor('agent'), c.w.slug, c.w.card, { body: 'Mine?', toRoleId: c.w.roles.qa })
      const theirs = await askQuestion(tx, c.actor('owner'), c.w.slug, c.w.card, { body: 'Yours?', toRoleId: c.w.roles.qa })
      if (!mine.ok || !theirs.ok) throw new Error('could not ask')
      const before = await counts(tx, c.w)
      expect(await withdrawQuestion(tx, c.actor('agent'), c.w.slug, c.w.card, theirs.value.entry)).toEqual(FORBIDDEN)
      expect(await withdrawQuestion(tx, c.actor('reader'), c.w.slug, c.w.card, mine.value.entry)).toEqual(FORBIDDEN)
      expect(await counts(tx, c.w)).toEqual(before)
      const audit = new Set((await allAudit(tx, c.w)).map((r) => r.id))
      expect(await withdrawQuestion(tx, c.actor('agent'), c.w.slug, c.w.card, mine.value.entry)).toMatchObject({ ok: true })
      expect((await allAudit(tx, c.w)).filter((r) => !audit.has(r.id))[0]).toMatchObject({ action: 'thread.withdraw', actorUserId: c.w.agent.id })
      expect(await withdrawQuestion(tx, c.actor('owner'), c.w.slug, c.w.card, theirs.value.entry)).toMatchObject({ ok: true })
    })
  })

  it('the owner withdraws an agent’s question', async () => {
    await inRollback(async (tx) => {
      const c = await setup(tx)
      const q = await askQuestion(tx, c.actor('agent'), c.w.slug, c.w.card, { body: 'Mine?', toRoleId: c.w.roles.qa })
      if (!q.ok) throw new Error('could not ask')
      expect(await withdrawQuestion(tx, c.actor('owner'), c.w.slug, c.w.card, q.value.entry)).toMatchObject({ ok: true })
    })
  })
})

describe('Decisions and removal (19, 20, 21)', () => {
  it('an agent holding Approver cannot pick; it withdraws its own Decision, not the owner’s; it cannot remove text', async () => {
    await inRollback(async (tx) => {
      const c = await setup(tx)
      await grantApprover(tx, c.w, c.w.agent.id)
      const owners = await decide(tx, c.w, c.w.card)
      const mine = await openDecision(tx, c.actor('agent'), c.w.slug, c.w.card, decisionInput())
      if (!mine.ok) throw new Error('could not open')
      const before = await counts(tx, c.w)
      expect(await pickOption(tx, c.actor('agent'), c.w.slug, c.w.card, { decision: owners, option: 1 })).toEqual({ ok: false, reason: 'not-approver' })
      expect(await withdrawDecision(tx, c.actor('agent'), c.w.slug, c.w.card, owners)).toEqual(FORBIDDEN)
      expect(await removeEntryText(tx, c.actor('agent'), c.w.slug, c.w.card, mine.value.entry)).toEqual(FORBIDDEN)
      expect(await counts(tx, c.w)).toEqual(before)
      expect(await withdrawDecision(tx, c.actor('agent'), c.w.slug, c.w.card, mine.value.entry)).toMatchObject({ ok: true })
    })
  })
})

describe('owner-only functions (22 to 30)', () => {
  it('an enabled agent member is forbidden from every one, and nothing is written', async () => {
    await inRollback(async (tx) => {
      const c = await setup(tx)
      const agent = c.actor('agent')
      const b = await board(tx)
      const bot = await addBot(tx, b)
      const tok = await mint(tx, b, bot.memberId)
      const [member] = await tx.select().from(schema.projectMembers).where(and(eq(schema.projectMembers.projectId, c.w.id), eq(schema.projectMembers.userId, agent.id)))
      const snap = async () => ({
        audits: (await tx.select().from(schema.auditLog)).length,
        roles: (await tx.select().from(schema.projectMemberRoles)).length,
        tokens: (await tx.select().from(schema.agentTokens)).length,
        users: (await tx.select().from(schema.users)).length,
        projects: (await tx.select().from(schema.projects)).map((p) => [p.id, p.name]).sort(),
        disabled: (await tx.select({ id: schema.users.id, d: schema.users.disabledAt }).from(schema.users)).filter((u) => u.d).length,
      })
      const before = await snap()
      const refusals = [
        await addAgent(tx, agent, c.w.slug, { displayName: 'X', handle: `x${uniq()}`, agentKind: 'grok', roleIds: [c.w.roles.developer] }),
        await addExistingUser(tx, agent, c.w.slug, c.w.stranger, [c.w.roles.developer]),
        await setMemberRoles(tx, agent, c.w.slug, member!.id, [c.w.roles.developer, c.w.roles.approver]),
        await disableUser(tx, agent, agent.id),
        await disableUser(tx, agent, c.w.elsewhere.id),
        await enableUser(tx, agent, c.w.gone.id),
        await createProject(tx, agent, { name: 'Mine', slug: `m${uniq()}`, description: '' }),
        await renameProject(tx, agent, c.w.slug, { name: 'Renamed' }),
        await createAgentToken(tx, agent, c.w.slug, member!.id, { label: 'self' }),
        await revokeAgentToken(tx, agent, c.w.slug, tok.tokenId),
        await listAgentTokens(tx, agent, c.w.slug),
        await listAddableUsers(tx, agent, c.w.slug),
      ]
      for (const r of refusals) expect(r).toEqual(FORBIDDEN)
      expect(await snap()).toEqual(before)
    })
  })
})

describe('reads tell the screens what the viewer may do', () => {
  it('canManage and canWrite follow the write right; canRemove and canPick stay with the owner holding Approver', async () => {
    await inRollback(async (tx) => {
      const c = await setup(tx)
      await grantApprover(tx, c.w, c.w.agent.id)
      const flags = async (who: Who) => {
        const b = await listBoard(tx, c.actor(who), c.w.slug)
        const k = await getCard(tx, c.actor(who), c.w.slug, c.w.card)
        const t = await loadThread(tx, c.actor(who), c.w.slug, c.w.card)
        if (!b.ok || !k.ok || !t.ok) throw new Error('could not read')
        return { board: b.canManage, card: k.canManage, approve: k.canApprove, thread: t }
      }
      expect(await flags('owner')).toMatchObject({ board: true, card: true })
      expect(await flags('agent')).toMatchObject({ board: true, card: true, approve: false })
      expect(await flags('reader')).toMatchObject({ board: false, card: false })
      expect((await flags('agent')).thread).toMatchObject({ canWrite: true, canRemove: false, canPick: false })
      expect((await flags('reader')).thread).toMatchObject({ canWrite: false, canRemove: false, canPick: false })
      expect((await flags('owner')).thread).toMatchObject({ canWrite: true, canRemove: true })
      const members = await listMembers(tx, c.actor('agent'), c.w.slug)
      expect(members).toMatchObject({ ok: true, canManage: false })
    })
  })
})

describe('through a real token', () => {
  it('the context the token gives is accepted as an actor; after the token is revoked it is refused', async () => {
    await inRollback(async (tx) => {
      const b = await board(tx)
      const bot = await addBot(tx, b)
      const token = await mint(tx, b, bot.memberId)
      const auth = await authenticateToken(tx, `Bearer ${token.token.reveal()}`)
      expect(auth.ok).toBe(true)
      if (!auth.ok) return
      const { context } = auth
      const made = await createCard(tx, { id: b.owner }, b.slug, { title: 'A card', type: 'feature' })
      if (!made.ok) throw new Error('no card')
      expect(await postComment(tx, context.actor, context.slug, made.value.number, { body: 'from a token' })).toMatchObject({ ok: true })
      const rows = await tx.select().from(schema.auditLog).where(and(eq(schema.auditLog.projectId, b.id), eq(schema.auditLog.action, 'thread.comment')))
      expect(rows.map((r) => r.actorUserId)).toEqual([bot.userId])
      const revoked = await revokeAgentToken(tx, { id: b.owner }, b.slug, token.tokenId)
      expect(revoked.ok).toBe(true)
      expect(await authenticateToken(tx, `Bearer ${token.token.reveal()}`)).toEqual({ ok: false, reason: 'unauthorized' })
    })
  })
})

describe('the pure rules', () => {
  const me = (isOwner: boolean, kind: 'human' | 'agent' = 'human') => ({ id: 'me', isOwner, kind })
  it('canAnswerQuestion', () => {
    const to = { addressedUserId: null, addressedRoleId: null }
    expect(canAnswerQuestion(me(true), { addressedUserId: 'x', addressedRoleId: null }, false)).toBe(true)
    expect(canAnswerQuestion(me(false, 'agent'), { addressedUserId: 'me', addressedRoleId: null }, false)).toBe(true)
    expect(canAnswerQuestion(me(false, 'agent'), { addressedUserId: 'x', addressedRoleId: null }, true)).toBe(false)
    expect(canAnswerQuestion(me(false, 'agent'), { addressedUserId: null, addressedRoleId: 'r' }, true, 'qa')).toBe(true)
    expect(canAnswerQuestion(me(false, 'agent'), { addressedUserId: null, addressedRoleId: 'r' }, false, 'qa')).toBe(false)
    expect(canAnswerQuestion(me(false, 'agent'), to, true)).toBe(false)
    // The Approver role: an agent never answers, whatever it holds; the owner does; a person who holds it is unchanged.
    expect(canAnswerQuestion(me(false, 'agent'), { addressedUserId: null, addressedRoleId: 'r' }, true, 'approver')).toBe(false)
    expect(canAnswerQuestion(me(true), { addressedUserId: null, addressedRoleId: 'r' }, false, 'approver')).toBe(true)
    expect(canAnswerQuestion(me(false), { addressedUserId: null, addressedRoleId: 'r' }, true, 'approver')).toBe(true)
    // The agent addressed by user is not affected.
    expect(canAnswerQuestion(me(false, 'agent'), { addressedUserId: 'me', addressedRoleId: null }, false, 'approver')).toBe(true)
  })
  it('canWithdrawQuestion', () => {
    expect(canWithdrawQuestion(me(true), { authorUserId: 'x' })).toBe(true)
    expect(canWithdrawQuestion(me(false), { authorUserId: 'me' })).toBe(true)
    expect(canWithdrawQuestion(me(false), { authorUserId: 'x' })).toBe(false)
  })
})

