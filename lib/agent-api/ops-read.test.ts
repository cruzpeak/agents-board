import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentContext } from '@/lib/agent-auth/authenticate'
import type { CardDetail, ListedCard } from '@/lib/cards/data'
import type { Db } from '@/lib/db/types'
import type { ThreadEntry } from '@/lib/threads/data'

// The read operations with a fake data layer (task A8d): each passes the agent's actor and slug and nothing else of the caller's,
// calls the data function with the right bounds, and applies the budget it was given (the default is REST's; A10 may pass smaller).

const data = vi.hoisted(() => ({
  listCards: vi.fn(),
  getCard: vi.fn(),
  listCriteria: vi.fn(),
  loadThread: vi.fn(),
  entriesSince: vi.fn(),
  openHolds: vi.fn(),
  listInbox: vi.fn(),
}))
vi.mock('@/lib/cards/data', async (original) => ({
  ...(await original<typeof import('@/lib/cards/data')>()),
  listCards: data.listCards,
  getCard: data.getCard,
  listCriteria: data.listCriteria,
}))
vi.mock('@/lib/threads/data', async (original) => ({
  ...(await original<typeof import('@/lib/threads/data')>()),
  loadThread: data.loadThread,
  entriesSince: data.entriesSince,
  openHolds: data.openHolds,
}))
vi.mock('@/lib/notifications/data', async (original) => ({
  ...(await original<typeof import('@/lib/notifications/data')>()),
  listInbox: data.listInbox,
}))

const { getCardOp, inboxOp, listCardsOp, listCriteriaOp, listEntriesOp } = await import('./ops')
const { REST_READ_BUDGET } = await import('./read-limits')

const db = {} as Db
const agent: AgentContext = {
  actor: { id: '11111111-1111-4111-8111-111111111111' },
  projectId: '22222222-2222-4222-8222-222222222222',
  slug: 'shop',
  tokenId: '33333333-3333-4333-8333-333333333333',
  memberId: '44444444-4444-4444-8444-444444444444',
}
const bytes = (v: unknown) => Buffer.byteLength(JSON.stringify(v))
const at = new Date('2026-12-12T10:00:00.000Z')
const person = { id: 'x', displayName: 'P', handle: 'p', kind: 'human' as const }
const text = (n: number) => 'x'.repeat(n)

const listed = (n: number): ListedCard => ({
  number: n, title: text(1000), type: 'bug', priority: null, blocked: false, blockedReason: null, touchesUi: false, securityRelevant: false, version: 1,
  updatedAt: at, criteriaCount: 0, readyDone: 0, readyTotal: 7, waitingOn: null, openQuestions: 0, openDecisions: 0, blockingOpen: [], stage: { key: 'a', name: 'A' },
})
const entry = (n: number): ThreadEntry => ({
  id: 'x', number: n, kind: 'comment', at, author: person, body: text(1000), removed: null, addressee: null, blocking: false, closed: null,
  decision: null, answersNumber: null, handoff: null, event: null, tags: { users: [], roles: [] },
})
const card = (criteria: { number: number; text: string; position: number }[], count: number): CardDetail => ({
  number: 3, title: 't', type: 'feature', priority: 'high', problem: 'p', technicalApproach: '', testPlan: '', qaPlan: '', releaseNotes: '', designNotes: '',
  touchesUi: false, securityRelevant: false, stage: { key: 'a', name: 'A' }, position: 1, blockedReason: null, blockedAt: null, branch: null, prUrl: null,
  stagingUrl: null, commitSha: null, version: 1, approvedByUserId: null, approvedAt: null, approvedVersion: null, archivedAt: null, createdAt: at, updatedAt: at,
  createdBy: person, criteria, criteriaCount: count, checklist: [], history: [], stages: [], waitingOn: null, openBlocking: [],
})

beforeEach(() => {
  for (const f of Object.values(data)) f.mockReset()
})

describe('listCardsOp', () => {
  it('passes the actor and the slug of the agent and the parsed input, and applies the budget it was given', async () => {
    data.listCards.mockResolvedValue({ ok: true, value: { stages: [], cards: Array.from({ length: 20 }, (_, i) => listed(i + 1)), nextAfter: null } })
    const r = await listCardsOp(db, agent, { stage: 'a', waiting: 'me', after: 7, limit: 20 })
    expect(data.listCards).toHaveBeenCalledWith(db, agent.actor, 'shop', { stage: 'a', waitingOnMe: true, afterNumber: 7, limit: 20 })
    expect(r.ok && r.value.cards).toHaveLength(20)
    const small = await listCardsOp(db, agent, { limit: 20 }, { ...REST_READ_BUDGET, pageBytes: 4_096 })
    if (!small.ok) throw new Error('refused')
    expect(small.value.cards.length).toBeLessThan(20)
    expect(small.value.cards.length).toBeGreaterThan(0)
    expect(bytes(small.value)).toBeLessThanOrEqual(4_096)
    expect(small.value.next).not.toBeNull()
  })

  it('passes a refusal on', async () => {
    data.listCards.mockResolvedValue({ ok: false, reason: 'not-found' })
    expect(await listCardsOp(db, agent, { limit: 1 })).toEqual({ ok: false, refusal: { ok: false, reason: 'not-found' } })
  })
})

describe('getCardOp', () => {
  it('reads at most 100 criteria and 100 entries, passes the actor and the slug, and applies the two budgets it was given', async () => {
    const criteria = Array.from({ length: 100 }, (_, i) => ({ number: i + 1, text: text(1000), position: i + 1 }))
    data.getCard.mockResolvedValue({ ok: true, value: card(criteria, 150), canManage: true, canApprove: true })
    data.loadThread.mockResolvedValue({ ok: true, value: { entries: Array.from({ length: 100 }, (_, i) => entry(i + 1)), hasEarlier: false, lastNumber: 100, archived: false } })
    data.openHolds.mockResolvedValue({ ok: true, value: { items: [], count: 0, countCapped: false } })
    const whole = await getCardOp(db, agent, { number: 3 })
    expect(data.getCard).toHaveBeenCalledWith(db, agent.actor, 'shop', 3, { criteriaLimit: 100 })
    expect(data.loadThread).toHaveBeenCalledWith(db, agent.actor, 'shop', 3, { limit: 100 })
    expect(data.openHolds).toHaveBeenCalledWith(db, agent.actor, 'shop', 3, { limit: 20 })
    if (!whole.ok) throw new Error('refused')
    // The default criteria budget (64 KB) keeps the first that fit: 1,000-byte criteria, so about 60 of the 100 read.
    expect(whole.value.card.criteria.length).toBeGreaterThan(50)
    expect(whole.value.card.criteria.length).toBeLessThan(100)
    expect(bytes(whole.value.card.criteria)).toBeLessThanOrEqual(65_536)
    expect(whole.value.card.criteriaCount).toBe(150)
    expect(whole.value.thread.entries.length).toBeGreaterThan(50)
    const small = await getCardOp(db, agent, { number: 3 }, { ...REST_READ_BUDGET, cardCriteriaBytes: 8_000, cardThreadBytes: 8_000 })
    if (!small.ok) throw new Error('refused')
    expect(small.value.card.criteria.length).toBeLessThan(10)
    expect(bytes(small.value.card.criteria)).toBeLessThanOrEqual(8_000)
    expect(small.value.card.criteriaNext).not.toBeNull()
    expect(bytes(small.value.thread)).toBeLessThanOrEqual(8_000)
    expect(small.value.thread.hasEarlier).toBe(true)
    expect(small.value.card.problem).toBe('p')
  })

  it('stops at the first refusal and reads nothing after it', async () => {
    data.getCard.mockResolvedValue({ ok: false, reason: 'not-found' })
    expect((await getCardOp(db, agent, { number: 3 })).ok).toBe(false)
    expect(data.loadThread).not.toHaveBeenCalled()
    expect(data.openHolds).not.toHaveBeenCalled()
  })
})

describe('listCriteriaOp', () => {
  it('passes the cursor and the limit, and applies the page budget', async () => {
    const rows = Array.from({ length: 30 }, (_, i) => ({ number: i + 1, text: text(1000), position: i + 1 }))
    data.listCriteria.mockResolvedValue({ ok: true, value: { criteria: rows, count: 30, hasMore: false } })
    const small = await listCriteriaOp(db, agent, { number: 3, after: { position: 2, number: 2 }, limit: 30 }, { ...REST_READ_BUDGET, pageBytes: 4_096 })
    expect(data.listCriteria).toHaveBeenCalledWith(db, agent.actor, 'shop', 3, { after: { position: 2, number: 2 }, limit: 30 })
    if (!small.ok) throw new Error('refused')
    expect(small.value.criteria.length).toBeLessThan(30)
    expect(bytes(small.value)).toBeLessThanOrEqual(4_096)
    expect(small.value.next).not.toBeNull()
    expect(small.value.criteriaCount).toBe(30)
  })
})

describe('listEntriesOp', () => {
  it('passes since and limit, and applies the page budget with at least one entry', async () => {
    data.entriesSince.mockResolvedValue({ ok: true, value: { entries: Array.from({ length: 30 }, (_, i) => entry(i + 1)), hasMore: false, lastNumber: 30 } })
    const small = await listEntriesOp(db, agent, { number: 3, since: 0, limit: 30 }, { ...REST_READ_BUDGET, pageBytes: 4_096 })
    expect(data.entriesSince).toHaveBeenCalledWith(db, agent.actor, 'shop', 3, 0, { limit: 30 })
    if (!small.ok) throw new Error('refused')
    expect(small.value.entries.length).toBeLessThan(30)
    expect(small.value.hasMore).toBe(true)
    expect(bytes(small.value)).toBeLessThanOrEqual(4_096)
    const one = await listEntriesOp(db, agent, { number: 3, since: 0, limit: 30 }, { ...REST_READ_BUDGET, pageBytes: 10 })
    expect(one.ok && one.value.entries.map((e) => e.number)).toEqual([1])
  })
})

describe('inboxOp', () => {
  it('passes the cursor and the limit, and takes its byte budget from the one it was given', async () => {
    const item = (n: number) => ({
      cause: 'question' as const, card: { number: n, title: text(1000), stage: { key: 'a', name: 'A' } },
      entry: { number: n, kind: 'question' as const, at, author: person, blocking: false }, via: null, at,
      cursor: { at: '2026-12-12T10:00:00.000000Z', card: n, entry: n }, youCan: null,
    })
    data.listInbox.mockResolvedValue({ ok: true, value: { items: Array.from({ length: 20 }, (_, i) => item(i + 1)), hasMore: false, openCount: 20, openCountCapped: false } })
    const small = await inboxOp(db, agent, { limit: 20 }, { ...REST_READ_BUDGET, pageBytes: 4_096 })
    expect(data.listInbox).toHaveBeenCalledWith(db, agent.actor, 'shop', { after: undefined, limit: 20 })
    if (!small.ok) throw new Error('refused')
    expect(small.value.items.length).toBeLessThan(20)
    expect(bytes(small.value)).toBeLessThanOrEqual(4_096)
    const whole = await inboxOp(db, agent, { limit: 20 })
    expect(whole.ok && whole.value.items).toHaveLength(20)
  })
})
