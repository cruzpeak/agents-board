import { describe, expect, it } from 'vitest'
import type { BoardCard, CardDetail } from '@/lib/cards/data'
import type { InboxItem } from '@/lib/notifications/data'
import type { Hold, ThreadEntry, ThreadPerson, ThreadRole } from '@/lib/threads/data'
import { decodeCardsCursor, decodeCriteriaCursor } from './cursor'
import { boardCardOut, cardDetailOut, cardListOut, criteriaPageOut, entriesOut, entryOut, holdOut, inboxItemOut, threadOut, waitingOut } from './shape'

/** A budget no fixture comes near: the cuts have their own tests below. */
const BIG = 10_000_000

const uuid = (n: number) => `${String(n).padStart(8, '0')}-aaaa-4bbb-8ccc-${String(n).padStart(12, '0')}`
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i

const person = (n: number, kind: 'human' | 'agent' = 'human'): ThreadPerson => ({ id: uuid(n), displayName: `P${n}`, handle: `p${n}`, kind })
const role = (n: number): ThreadRole => ({ id: uuid(100 + n), key: `r${n}`, name: `Role ${n}` })
const at = new Date('2026-12-11T10:00:00.000Z')

const base = (n: number, kind: ThreadEntry['kind'], over: Partial<ThreadEntry> = {}): ThreadEntry => ({
  id: uuid(200 + n), number: n, kind, at, author: person(1), body: null, removed: null, addressee: null, blocking: false, closed: null,
  decision: null, answersNumber: null, handoff: null, event: null, tags: { users: [], roles: [] }, ...over,
})
const XSS = '<img src=x onerror=alert(1)> **bold** [a](javascript:x)'

const entries: ThreadEntry[] = [
  base(1, 'comment', { body: XSS, tags: { users: [person(2, 'agent')], roles: [role(1)] } }),
  base(2, 'question', { body: 'q', addressee: { kind: 'user', user: person(3) }, blocking: true, closed: { at, by: person(4), how: 'answered', answerNumber: 3, optionPosition: null } }),
  base(3, 'answer', { body: 'a', answersNumber: 2 }),
  base(4, 'question', { body: 'to role', addressee: { kind: 'role', role: role(2) } }),
  base(5, 'decision', { body: 'ctx', addressee: { kind: 'role', role: role(3) }, decision: { options: [{ position: 1, label: 'A', tradeOff: 'x', recommended: true }, { position: 2, label: 'B', tradeOff: 'y', recommended: false }] } }),
  base(6, 'decision', { body: 'ctx', closed: { at, by: person(5), how: 'picked', answerNumber: null, optionPosition: 2 }, decision: { options: [{ position: 1, label: 'A', tradeOff: 'x', recommended: false }] } }),
  base(7, 'handoff', { handoff: { kind: 'move', fromStage: { key: 'a', name: 'A' }, toStage: { key: 'b', name: 'B' }, fromRole: role(4), toRole: role(5), note: XSS, verified: 'v', notVerified: 'n', changesMade: 'c', nextStep: 's', cardVersion: 4 } }),
  base(8, 'event', { body: 'waiting', event: { type: 'blocked', version: null } }),
  base(9, 'comment', { removed: { at, by: person(6) } }),
  base(10, 'handoff', { removed: { at, by: person(6) }, handoff: { kind: 'create', fromStage: null, toStage: { key: 'b', name: 'B' }, fromRole: null, toRole: null, note: null, verified: null, notVerified: null, changesMade: null, nextStep: null, cardVersion: 1 } }),
  base(11, 'decision', { removed: { at, by: person(6) }, closed: { at, by: person(6), how: 'withdrawn', answerNumber: null, optionPosition: null }, decision: { options: [{ position: 1, label: null, tradeOff: null, recommended: true }] } }),
]

const board: BoardCard & { stage: { key: string; name: string }; updatedAt: Date } = {
  number: 3, title: 't', type: 'bug', priority: null, blocked: false, blockedReason: null, touchesUi: false, securityRelevant: true, version: 2, updatedAt: at,
  criteriaCount: 1, readyDone: 1, readyTotal: 7, openQuestions: 1, openDecisions: 0, blockingOpen: [2], stage: { key: 'a', name: 'A' },
  waitingOn: { because: 'question', kind: 'question', entry: 2, target: { kind: 'user', id: uuid(9), displayName: 'G', handle: 'g', userKind: 'agent', inactive: false } },
}

const detail: CardDetail = {
  number: 3, title: 't', type: 'feature', priority: 'high', problem: XSS, technicalApproach: '', testPlan: '', qaPlan: '', releaseNotes: '', designNotes: '',
  touchesUi: true, securityRelevant: false, stage: { key: 'a', name: 'A' }, position: 4, blockedReason: 'r', blockedAt: at, branch: 'b', prUrl: null, stagingUrl: null,
  commitSha: null, version: 4, approvedByUserId: uuid(50), approvedAt: at, approvedVersion: 3, archivedAt: null, createdAt: at, updatedAt: at,
  createdBy: { id: uuid(51), displayName: 'C', handle: 'c', kind: 'agent' }, criteria: [{ number: 1, text: XSS, position: 1 }],
  criteriaCount: 1,
  checklist: [{ key: 'problem', label: 'Problem', done: true }],
  history: [{ kind: 'create', fromStage: null, fromStageKey: null, toStage: 'A', actor: 'x', actorKind: 'human', note: null, cardVersion: 1, at }],
  stages: [{ key: 'a', name: 'A' }], waitingOn: { because: 'stage', kind: null, entry: null, target: { kind: 'role', id: uuid(60), key: 'qa', name: 'QA', inactive: false } },
  openBlocking: [{ number: 2, kind: 'question' }],
}

const inboxItem = (): InboxItem => ({
  cause: 'question',
  card: { number: 12, title: 'Add a contact section', stage: { key: 'refining', name: 'Refining' } },
  entry: { number: 41, kind: 'question', at, author: person(1), blocking: true },
  via: { key: 'r1', name: 'Role 1' },
  at,
  cursor: { at: '2026-12-11T10:00:00.000000Z', card: 12, entry: 41 },
  youCan: { answer: true, withdraw: false },
  withdrawnBy: null,
})

const holds: { items: Hold[]; count: number; countCapped: boolean } = {
  count: 2,
  countCapped: false,
  items: [
    { number: 2, kind: 'question', askedBy: person(1, 'agent'), askedByDisabled: false, askedByOwner: false, addressee: { kind: 'role', role: role(1), archived: false }, youCan: { answer: true, withdraw: false } },
    { number: 5, kind: 'decision', askedBy: person(2), askedByDisabled: false, askedByOwner: false, addressee: { kind: 'role', role: role(3), archived: false }, youCan: { pick: false, withdraw: true } },
  ],
}

function keysDeep(v: unknown, out: string[] = []): string[] {
  if (Array.isArray(v)) v.forEach((x) => keysDeep(x, out))
  else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) {
      out.push(k)
      keysDeep(x, out)
    }
  return out
}
const noIds = (v: unknown) => {
  expect(JSON.stringify(v)).not.toMatch(UUID_RE)
  expect(keysDeep(v).filter((k) => k === 'id' || /Id$/.test(k))).toEqual([])
}

describe('shape', () => {
  it('leaves no id anywhere, for every kind of entry, a card and a board card', () => {
    for (const e of entries) noIds(entryOut(e))
    noIds(cardDetailOut(detail, holds, BIG))
    noIds(boardCardOut(board))
    noIds(threadOut({ entries, hasEarlier: true, lastNumber: 11 }, BIG))
    noIds(entriesOut({ entries, hasMore: false, lastNumber: 11 }, BIG))
    noIds(cardListOut({ stages: [{ key: 'a', name: 'A' }], cards: [board], nextAfter: null }, BIG))
    noIds(criteriaPageOut({ criteria: [{ number: 1, text: 'x', position: 1 }], count: 1, hasMore: false }, BIG))
  })

  it('does not carry a field the data layer adds later', () => {
    const extra = { ...entries[0]!, secret: 'zzz', userId: uuid(1) } as ThreadEntry
    expect(JSON.stringify(entryOut(extra))).not.toContain('zzz')
    expect(JSON.stringify(cardDetailOut({ ...detail, secret: 'zzz' } as CardDetail, holds, BIG))).not.toContain('zzz')
    const hold = { ...holds.items[0]!, secret: 'zzz', userId: uuid(1) } as Hold
    expect(JSON.stringify(holdOut(hold))).not.toContain('zzz')
    const item = { ...inboxItem(), secret: 'zzz' } as InboxItem
    expect(JSON.stringify(inboxItemOut(item))).not.toContain('zzz')
  })

  it('turns dates into ISO strings and returns Markdown and HTML byte for byte', () => {
    const out = entryOut(entries[0]!)
    expect(out.at).toBe('2026-12-11T10:00:00.000Z')
    expect(out.body).toBe(XSS)
    expect(entryOut(entries[6]!).handoff!.note).toBe(XSS)
    const card = cardDetailOut(detail, holds, BIG)
    expect(card.problem).toBe(XSS)
    expect(card.criteria[0]!.text).toBe(XSS)
    expect([card.blockedAt, card.createdAt, card.updatedAt, card.approval!.at]).toEqual(Array(4).fill('2026-12-11T10:00:00.000Z'))
  })

  it('shapes a card: links grouped, approval named by version and time, no position and no history', () => {
    const card = cardDetailOut(detail, holds, BIG)
    expect(card.links).toEqual({ branch: 'b', prUrl: null, stagingUrl: null, commitSha: null })
    expect(card.approval).toEqual({ version: 3, at: '2026-12-11T10:00:00.000Z' })
    expect(card.createdBy).toEqual({ handle: 'c', displayName: 'C', kind: 'agent' })
    expect(card).not.toHaveProperty('position')
    expect(card).not.toHaveProperty('history')
    expect(cardDetailOut({ ...detail, approvedAt: null }, holds, BIG).approval).toBeNull()
    expect(cardDetailOut({ ...detail, approvedVersion: null }, holds, BIG).approval).toBeNull()
  })

  it('shapes the holds of a card from the capped read, never from the card\'s own list, with the total', () => {
    const card = cardDetailOut(detail, holds, BIG)
    expect(card.openBlockingCount).toBe(2)
    expect(card.openBlocking).toEqual([
      { number: 2, kind: 'question', askedBy: { handle: 'p1', displayName: 'P1', kind: 'agent' }, addressee: { kind: 'role', role: { key: 'r1', name: 'Role 1' } }, youCan: { answer: true, withdraw: false } },
      { number: 5, kind: 'decision', askedBy: { handle: 'p2', displayName: 'P2', kind: 'human' }, addressee: { kind: 'role', role: { key: 'r3', name: 'Role 3' } }, youCan: { pick: false, withdraw: true } },
    ])
    // A card with none: an empty list and a zero, always present.
    const none = cardDetailOut({ ...detail, openBlocking: [] }, { items: [], count: 0, countCapped: false }, BIG)
    expect(none.openBlocking).toEqual([])
    expect(none.openBlockingCount).toBe(0)
    expect(none.openBlockingCountCapped).toBe(false)
    // The count is the data layer's (capped) total, not the length of the list shown, and the flag passes through.
    const many = cardDetailOut(detail, { items: holds.items, count: 1000, countCapped: true }, BIG)
    expect([many.openBlockingCount, many.openBlockingCountCapped]).toEqual([1000, true])
  })

  it('shapes an inbox item field by field: no id, no cursor, youCan null unless a question', () => {
    const q = inboxItemOut(inboxItem())
    expect(q).toEqual({
      cause: 'question',
      card: { number: 12, title: 'Add a contact section', stage: { key: 'refining', name: 'Refining' } },
      entry: { number: 41, kind: 'question', at: '2026-12-11T10:00:00.000Z', author: { handle: 'p1', displayName: 'P1', kind: 'human' }, blocking: true },
      via: { key: 'r1', name: 'Role 1' },
      at: '2026-12-11T10:00:00.000Z',
      youCan: { answer: true, withdraw: false },
      withdrawnBy: null,
    })
    noIds(q)
    expect(q).not.toHaveProperty('cursor')
    const tag = inboxItemOut({ ...inboxItem(), cause: 'tag', via: null, youCan: null })
    expect(tag.youCan).toBeNull()
    expect(tag.via).toBeNull()
    expect(tag.withdrawnBy).toBeNull()
  })

  it('shapes a withdrawn item: who withdrew it by handle, display name and kind only; no id, no role, no hint (task A8e)', () => {
    const w = inboxItemOut({ ...inboxItem(), cause: 'withdrawn', via: null, youCan: null, withdrawnBy: person(7) })
    expect(w.withdrawnBy).toEqual({ handle: 'p7', displayName: 'P7', kind: 'human' })
    expect(Object.keys(w.withdrawnBy!).sort()).toEqual(['displayName', 'handle', 'kind'])
    expect(w.youCan).toBeNull()
    expect(w.via).toBeNull()
    noIds(w)
  })

  it('shapes a board card as the brief says', () => {
    expect(boardCardOut(board)).toEqual({
      number: 3, title: 't', type: 'bug', priority: null, stage: { key: 'a', name: 'A' }, version: 2, blocked: false, blockedReason: null,
      touchesUi: false, securityRelevant: true, criteriaCount: 1, readyDone: 1, readyTotal: 7,
      waitingOn: { because: 'question', kind: 'question', entry: 2, target: { kind: 'user', handle: 'g', displayName: 'G', userKind: 'agent', inactive: false } },
      openQuestions: 1, openDecisions: 0, blockingOpen: [2], blockingOpenCount: 1, updatedAt: '2026-12-11T10:00:00.000Z',
    })
    expect(waitingOut(null)).toBeNull()
    expect(waitingOut(detail.waitingOn)!.target).toEqual({ kind: 'role', key: 'qa', name: 'QA', inactive: false })
  })

  it('keeps the removed shapes', () => {
    const [comment, handoff, decision] = [entryOut(entries[8]!), entryOut(entries[9]!), entryOut(entries[10]!)]
    expect(comment).toMatchObject({ body: null, removed: { at: '2026-12-11T10:00:00.000Z', by: { handle: 'p6' } } })
    expect(handoff.handoff).toMatchObject({ note: null, verified: null, notVerified: null, changesMade: null, nextStep: null, kind: 'create', cardVersion: 1 })
    expect(decision.decision!.options[0]).toEqual({ position: 1, label: null, tradeOff: null, recommended: true })
    expect(decision.closed).toMatchObject({ how: 'withdrawn', answerNumber: null, optionPosition: null })
  })

  it('shapes addressees, closings, tags and events', () => {
    expect(entryOut(entries[1]!).addressee).toEqual({ kind: 'user', user: { handle: 'p3', displayName: 'P3', kind: 'human' } })
    expect(entryOut(entries[3]!).addressee).toEqual({ kind: 'role', role: { key: 'r2', name: 'Role 2' } })
    expect(entryOut(entries[1]!).closed).toEqual({ at: '2026-12-11T10:00:00.000Z', by: { handle: 'p4', displayName: 'P4', kind: 'human' }, how: 'answered', answerNumber: 3, optionPosition: null })
    expect(entryOut(entries[0]!).tags).toEqual({ users: [{ handle: 'p2', displayName: 'P2', kind: 'agent' }], roles: [{ key: 'r1', name: 'Role 1' }] })
    expect(entryOut(entries[7]!).event).toEqual({ type: 'blocked', version: null })
    expect(entryOut(entries[2]!).answersNumber).toBe(2)
  })
})

describe('the read bounds (task A8d)', () => {
  const bytes = (v: unknown) => Buffer.byteLength(JSON.stringify(v))
  const many = (n: number) => Array.from({ length: n }, (_, i) => i + 1)

  it('cuts blockingOpen of a list card at 20 and gives the total', () => {
    const out = boardCardOut({ ...board, blockingOpen: many(25) })
    expect(out.blockingOpen).toEqual(many(20))
    expect(out.blockingOpenCount).toBe(25)
    expect(boardCardOut({ ...board, blockingOpen: many(20) }).blockingOpen).toEqual(many(20))
    expect(boardCardOut({ ...board, blockingOpen: [] })).toMatchObject({ blockingOpen: [], blockingOpenCount: 0 })
    expect(boardCardOut(board).updatedAt).toBe('2026-12-11T10:00:00.000Z')
  })

  it('cuts the tags of an entry at 50 users and 50 roles and says so only when it cut', () => {
    const users = Array.from({ length: 60 }, (_, i) => person(300 + i))
    const roles = Array.from({ length: 51 }, (_, i) => role(300 + i))
    const cut = entryOut(base(1, 'comment', { tags: { users, roles } })).tags
    expect(cut.users).toHaveLength(50)
    expect(cut.roles).toHaveLength(50)
    expect(cut.truncated).toBe(true)
    const whole = entryOut(base(1, 'comment', { tags: { users: users.slice(0, 50), roles: roles.slice(0, 50) } })).tags
    expect(whole.users).toHaveLength(50)
    expect('truncated' in whole).toBe(false)
    const onlyRoles = entryOut(base(1, 'comment', { tags: { users: [], roles } })).tags
    expect(onlyRoles.truncated).toBe(true)
  })

  it('cuts the card list by bytes, keeps at least one card and names the last kept as next', () => {
    const cards = many(10).map((n) => ({ ...board, number: n, title: 'x'.repeat(1000) }))
    const whole = cardListOut({ stages: [], cards, nextAfter: null }, BIG)
    expect(whole.next).toBeNull()
    expect(whole.cards).toHaveLength(10)
    const budget = 4_000
    const cut = cardListOut({ stages: [], cards, nextAfter: null }, budget)
    expect(cut.cards.length).toBeGreaterThan(0)
    expect(cut.cards.length).toBeLessThan(10)
    expect(bytes(cut)).toBeLessThanOrEqual(budget)
    expect(decodeCardsCursor(cut.next)).toBe(cut.cards[cut.cards.length - 1]!.number)
    // Even a budget no card fits in keeps one, so a page always makes progress.
    const tiny = cardListOut({ stages: [], cards, nextAfter: null }, 10)
    expect(tiny.cards.map((c) => c.number)).toEqual([1])
    expect(decodeCardsCursor(tiny.next)).toBe(1)
    // The data layer's own cursor passes through when the page was not cut by bytes (the end of a scan that stopped early).
    expect(decodeCardsCursor(cardListOut({ stages: [], cards: [], nextAfter: 77 }, BIG).next)).toBe(77)
  })

  it('keeps the newest entries that fit in the thread part, in number order, and says there are earlier ones', () => {
    const list = many(10).map((n) => base(n, 'comment', { body: 'x'.repeat(1000) }))
    expect(threadOut({ entries: list, hasEarlier: false, lastNumber: 10 }, BIG).hasEarlier).toBe(false)
    const cut = threadOut({ entries: list, hasEarlier: false, lastNumber: 10 }, 4_000)
    expect(cut.entries.length).toBeGreaterThan(0)
    expect(cut.entries.length).toBeLessThan(10)
    expect(cut.entries[cut.entries.length - 1]!.number).toBe(10)
    expect(cut.entries.map((e) => e.number)).toEqual([...cut.entries.map((e) => e.number)].sort((a, b) => a - b))
    expect(cut.hasEarlier).toBe(true)
    expect(bytes(cut)).toBeLessThanOrEqual(4_000)
    // The card read may keep none when even the newest does not fit (no entry is cut).
    expect(threadOut({ entries: list, hasEarlier: false, lastNumber: 10 }, 100)).toMatchObject({ entries: [], hasEarlier: true })
  })

  it('cuts the entries answer by bytes with at least one entry, and says hasMore', () => {
    const list = many(10).map((n) => base(n, 'comment', { body: 'x'.repeat(1000) }))
    const cut = entriesOut({ entries: list, hasMore: false, lastNumber: 10 }, 4_000)
    expect(cut.hasMore).toBe(true)
    expect(cut.entries[0]!.number).toBe(1)
    expect(bytes(cut)).toBeLessThanOrEqual(4_000)
    const one = entriesOut({ entries: list, hasMore: false, lastNumber: 10 }, 10)
    expect(one.entries.map((e) => e.number)).toEqual([1])
    expect(one.hasMore).toBe(true)
    expect(entriesOut({ entries: [], hasMore: false, lastNumber: 0 }, 10)).toEqual({ entries: [], hasMore: false, lastNumber: 0 })
  })

  it('shows the first criteria of a card that fit, with the count and where to go on', () => {
    const criteria = many(10).map((n) => ({ number: n, text: 'y'.repeat(1000), position: n }))
    const cut = cardDetailOut({ ...detail, criteria, criteriaCount: 25 }, holds, 4_000)
    expect(cut.criteria.length).toBeGreaterThan(0)
    expect(cut.criteria.length).toBeLessThan(10)
    expect(cut.criteriaCount).toBe(25)
    const last = cut.criteria[cut.criteria.length - 1]!
    expect(decodeCriteriaCursor(cut.criteriaNext)).toEqual({ position: last.position, number: last.number })
    const whole = cardDetailOut({ ...detail, criteria, criteriaCount: 10 }, holds, BIG)
    expect(whole.criteria).toHaveLength(10)
    expect(whole.criteriaNext).toBeNull()
    // The card's own fields are whole whatever the criteria budget.
    expect(cut.problem).toBe(XSS)
    expect(cardDetailOut({ ...detail, criteria: [], criteriaCount: 0 }, holds, 10)).toMatchObject({ criteria: [], criteriaCount: 0, criteriaNext: null })
  })

  it('never goes one byte over its budget at the exact boundary (false is a byte longer than true)', () => {
    const list = many(5).map((k) => base(k, 'comment', { body: 'x'.repeat(100) }))
    const whole = entriesOut({ entries: list, hasMore: false, lastNumber: 5 }, BIG)
    const full = bytes(whole)
    expect(whole.entries).toHaveLength(5)
    // Exactly the size of the uncut answer: nothing is cut. One byte less: the last entry goes, and the answer fits.
    expect(entriesOut({ entries: list, hasMore: false, lastNumber: 5 }, full).entries).toHaveLength(5)
    const one = entriesOut({ entries: list, hasMore: false, lastNumber: 5 }, full - 1)
    expect(one.entries).toHaveLength(4)
    expect(bytes(one)).toBeLessThanOrEqual(full - 1)
    const thread = threadOut({ entries: list, hasEarlier: false, lastNumber: 5 }, BIG)
    const threadFull = bytes(thread)
    expect(threadOut({ entries: list, hasEarlier: false, lastNumber: 5 }, threadFull).entries).toHaveLength(5)
    const cutThread = threadOut({ entries: list, hasEarlier: false, lastNumber: 5 }, threadFull - 1)
    expect(cutThread.entries).toHaveLength(4)
    expect(bytes(cutThread)).toBeLessThanOrEqual(threadFull - 1)
    // The criteria part is measured as the array it is (its two brackets included).
    const criteria = many(4).map((k) => ({ number: k, text: 'y'.repeat(50), position: k }))
    const part = cardDetailOut({ ...detail, criteria, criteriaCount: 4 }, holds, BIG).criteria
    const exact = cardDetailOut({ ...detail, criteria, criteriaCount: 4 }, holds, bytes(part))
    expect(exact.criteria).toHaveLength(4)
    const cutPart = cardDetailOut({ ...detail, criteria, criteriaCount: 4 }, holds, bytes(part) - 1)
    expect(cutPart.criteria).toHaveLength(3)
    expect(bytes(cutPart.criteria)).toBeLessThanOrEqual(bytes(part) - 1)
  })

  it('does not throw for a card whose count is positive and whose criteria are empty (a shaping function takes odd input)', () => {
    const out = cardDetailOut({ ...detail, criteria: [], criteriaCount: 1 }, holds, BIG)
    expect(out.criteria).toEqual([])
    expect(out.criteriaCount).toBe(1)
    expect(out.criteriaNext).toBeNull()
  })

  it('pages the criteria with a cursor that names the last one kept', () => {
    const criteria = many(10).map((n) => ({ number: n, text: 'y'.repeat(1000), position: n }))
    const last = criteriaPageOut({ criteria, count: 10, hasMore: false }, BIG)
    expect(last.next).toBeNull()
    const more = criteriaPageOut({ criteria, count: 25, hasMore: true }, BIG)
    expect(decodeCriteriaCursor(more.next)).toEqual({ position: 10, number: 10 })
    const cut = criteriaPageOut({ criteria, count: 10, hasMore: false }, 4_000)
    expect(cut.criteria.length).toBeLessThan(10)
    expect(decodeCriteriaCursor(cut.next)).toEqual({ position: cut.criteria.length, number: cut.criteria.length })
    expect(bytes(cut)).toBeLessThanOrEqual(4_000)
  })
})
