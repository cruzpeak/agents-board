import { describe, expect, it } from 'vitest'
import { CHECKLIST_LABELS, type ChecklistKey } from '@/lib/cards/checklist'
import type { CardDetail, ListedCard } from '@/lib/cards/data'
import { INBOX_BYTES_MAX } from '@/lib/notifications/limits'
import type { InboxItem } from '@/lib/notifications/data'
import type { Hold, ThreadEntry } from '@/lib/threads/data'
import { CURSOR_MAX_CHARS, decodeCardsCursor, decodeCriteriaCursor, decodeCursor } from './cursor'
import { STATUS, refusalOutcome, type ApiReason, type ApiRefusal, type Operation } from './errors'
import { ANSWER_MAX_BYTES, OPEN_LIST_MAX, TAGGED_MAX } from './limits'
import { cardOut, contentOut, entryOut as writeEntryOut, taggedOut } from './ops'
import { BLOCKING_LIST_MAX, CARD_CRITERIA_BYTES_MAX, CARD_THREAD_BYTES_MAX, ENTRY_TAGS_MAX, MCP_GET_CARD_BYTES, MCP_READ_BUDGET, READ_PAGE_BYTES_MAX, type ReadBudget } from './read-limits'
import type { CardOut } from './shape'
import { cardAnswer, cardBudgetFor, cardSentBytes, dataResult } from './mcp/results'
import { DATA_PREFACE } from './mcp/text'
import { boardCardOut, cardDetailOut, cardListOut, entriesOut, entryOut, holdOut, inboxOut, threadOut } from './shape'
import { fitAnswer } from './write-frame'

/** The size, in bytes of JSON, of the card's own fields at their largest (`specs/features/agents.md`, "Limits"): see the test that asserts it. */
const CARD_CORE_MAX_BYTES = 290_909

// Every stored answer stays small (specs/features/agents.md, "The call log"): `agent_api_writes_response_check` refuses over 16,384 bytes, and a
// refusal there after a successful write would roll the write back as a 500 on every retry. This builds the LARGEST answer each
// operation and each reason can carry, WITHOUT `fitAnswer`, and asserts it is within `ANSWER_MAX_BYTES`.

const bytes = (v: unknown) => Buffer.byteLength(JSON.stringify(v))

const OPERATIONS: Operation[] = [
  'create-card', 'post-comment', 'edit-card', 'set-links', 'add-criterion', 'edit-criterion', 'remove-criterion', 'move-card',
  'block-card', 'unblock-card', 'ask-question', 'answer-question', 'withdraw-question', 'ask-decision', 'withdraw-decision',
  'dismiss-notification',
]

const name100 = 'N'.repeat(100)
const key40 = 'k'.repeat(40)
const fieldNames = ['title', 'type', 'priority', 'problem', 'technicalApproach', 'testPlan', 'qaPlan', 'releaseNotes', 'designNotes', 'touchesUi', 'securityRelevant', 'branch', 'prUrl', 'stagingUrl', 'commitSha', 'text', 'reason', 'baseVersion', 'from', 'to', 'note', 'verified', 'notVerified', 'changesMade', 'nextStep', 'confirmReturn', 'body', 'idempotencyKey', 'option1', 'option1TradeOff', 'option2', 'option2TradeOff', 'option3', 'option3TradeOff', 'option4', 'option4TradeOff', 'context', 'recommended', 'to']

/** The largest refusal of each reason a data function can give, with the longest values its limits allow. */
const LARGEST: Partial<Record<ApiReason, ApiRefusal>> = {
  forbidden: { ok: false, reason: 'forbidden' },
  'not-found': { ok: false, reason: 'not-found' },
  archived: { ok: false, reason: 'archived' },
  'no-stage': { ok: false, reason: 'no-stage' },
  'not-approver': { ok: false, reason: 'not-approver' },
  'needs-confirmation': { ok: false, reason: 'needs-confirmation' },
  stale: { ok: false, reason: 'stale', currentVersion: 2147483647 },
  invalid: { ok: false, reason: 'invalid', fields: Object.fromEntries(fieldNames.map((f) => [f, 'm'.repeat(120)])) },
  'stage-changed': { ok: false, reason: 'stage-changed', from: key40, fromName: name100, current: key40, currentName: name100 },
  'refining-full': { ok: false, reason: 'refining-full', limit: 2147483647, count: 2147483647 },
  'not-ready': { ok: false, reason: 'not-ready', missing: Object.keys(CHECKLIST_LABELS) as ChecklistKey[] },
  'handoff-incomplete': { ok: false, reason: 'handoff-incomplete', missing: ['note', 'verified', 'notVerified', 'nextStep'] },
  'blocking-open': {
    ok: false,
    reason: 'blocking-open',
    open: Array.from({ length: 5000 }, (_, i) => ({ number: 2147483647 - i, kind: 'decision' as const })),
    action: 'approve',
  },
  'not-allowed': { ok: false, reason: 'not-allowed', from: key40, to: key40, fromName: name100, toName: name100, action: 'send_back' },
  'already-closed': { ok: false, reason: 'already-closed', what: 'decision', how: 'picked' },
  'already-removed': { ok: false, reason: 'already-removed' },
  'bad-addressee': { ok: false, reason: 'bad-addressee' },
  'not-a-question': { ok: false, reason: 'not-a-question' },
  'not-a-decision': { ok: false, reason: 'not-a-decision' },
  'no-approver-role': { ok: false, reason: 'no-approver-role' },
  'nothing-to-remove': { ok: false, reason: 'nothing-to-remove' },
} as Partial<Record<ApiReason, ApiRefusal>>

const dataReasons = Object.keys(LARGEST).filter((r) => LARGEST[r as ApiReason] !== undefined) as ApiReason[]

describe('the largest refusal of every operation and reason', () => {
  it('covers every reason the data layer can give', () => {
    const edge = new Set<string>(['unauthorized', 'unavailable', 'internal', 'unknown-path', 'bad-json', 'too-large', 'unsupported-media-type', 'request-timeout', 'idempotency-key-reused', 'rate-limited', 'forbidden-origin'])
    const covered = new Set<string>(dataReasons)
    for (const reason of Object.keys(STATUS)) expect(covered.has(reason) || edge.has(reason), `${reason} has no largest case`).toBe(true)
  })

  for (const op of OPERATIONS) {
    it.each(dataReasons)(`${op}: a %s refusal fits without fitAnswer`, (reason) => {
      const answer = refusalOutcome(op, LARGEST[reason]!)
      expect(bytes(answer.body), `${op} ${reason}`).toBeLessThanOrEqual(ANSWER_MAX_BYTES)
    })
  }

  it('a blocking-open refusal with 5000 items lists 20 and counts all', () => {
    const body = refusalOutcome('move-card', LARGEST['blocking-open']!).body as { error: { open: unknown[]; openCount: number } }
    expect(body.error.open).toHaveLength(OPEN_LIST_MAX)
    expect(body.error.openCount).toBe(5000)
  })
})

describe('the largest success body of every write', () => {
  const huge = (n: number, len: number) => Array.from({ length: n }, (_, i) => `${'h'.repeat(len - 4)}${String(i).padStart(4, '0')}`)
  const written = { number: 2147483647, version: 2147483647, changed: true, returned: true, entry: 2147483647 }

  it('every card write answer is a few numbers', () => {
    for (const body of [
      { card: contentOut(written), criterion: { number: 2147483647 }, entry: writeEntryOut(2147483647) },
      { card: cardOut(written), entry: writeEntryOut(2147483647) },
    ]) expect(bytes(body)).toBeLessThan(400)
  })

  it('a comment or a question that tagged 1,000 members and 1,000 roles keeps 50 of each', () => {
    const tagged = taggedOut({ users: huge(1000, 32), roles: huge(1000, 40) })
    expect(tagged.users).toHaveLength(TAGGED_MAX)
    expect(tagged.roles).toHaveLength(TAGGED_MAX)
    expect(tagged.truncated).toBe(true)
    for (const body of [
      { entry: { number: 2147483647 }, tagged },
      { entry: { number: 2147483647 }, question: { number: 2147483647 }, tagged },
    ]) expect(bytes(body)).toBeLessThanOrEqual(ANSWER_MAX_BYTES)
  })

  it('every thread write answer (ask, answer, ask a Decision, both withdrawals) fits with 1,000 tags', () => {
    const tagged = taggedOut({ users: huge(1000, 32), roles: huge(1000, 40) })
    for (const body of [
      { entry: { number: 2147483647 }, tagged }, // ask-question, ask-decision
      { entry: { number: 2147483647 }, question: { number: 2147483647 }, tagged }, // answer-question
      { question: { number: 2147483647 } }, // withdraw-question
      { decision: { number: 2147483647 } }, // withdraw-decision
    ]) expect(bytes(body)).toBeLessThanOrEqual(ANSWER_MAX_BYTES)
  })

  it('an ask-decision refusal with every option field invalid (2 to 4 options, all messages) fits', () => {
    const fields = Object.fromEntries(
      ['context', 'blocking', 'options', 'recommended', ...[1, 2, 3, 4].flatMap((n) => [`option${n}`, `option${n}TradeOff`])].map((f) => [f, 'm'.repeat(120)]),
    )
    const answer = refusalOutcome('ask-decision', { ok: false, reason: 'invalid', fields })
    expect(bytes(answer.body)).toBeLessThanOrEqual(ANSWER_MAX_BYTES)
  })
})

describe('the dismiss answer and the inbox page (task A8b)', () => {
  it('a dismiss answer is a few numbers and a word, at its largest', () => {
    const body = { item: { card: 2147483647, entry: 2147483647 }, changed: false, closedHow: 'obsolete' }
    expect(bytes(body)).toBeLessThan(200)
    expect(bytes(refusalOutcome('dismiss-notification', { ok: false, reason: 'not-found' }).body)).toBeLessThan(200)
  })

  // The largest item the data layer can give: a title of 200 four-byte characters, stage and role names of 100, the longest key,
  // handle and display name, and the largest numbers. JSON keeps four-byte characters as they are, so these are the largest bytes.
  const emoji = (n: number) => '\u{1F600}'.repeat(n)
  const person = { id: 'x', displayName: emoji(100), handle: 'h'.repeat(32), kind: 'agent' as const }
  const biggest = (i: number): InboxItem => ({
    cause: 'decision_picked',
    card: { number: 2147483647 - i, title: emoji(200), stage: { key: 'k'.repeat(40), name: emoji(100) } },
    entry: { number: 2147483647 - i, kind: 'decision', at: new Date('2026-12-12T10:00:00.123Z'), author: person, blocking: true },
    via: { key: 'r'.repeat(40), name: emoji(100) },
    at: new Date('2026-12-12T10:00:00.123Z'),
    cursor: { at: '2026-12-12T10:00:00.123456Z', card: 2147483647 - i, entry: 2147483647 - i },
    youCan: { answer: true, withdraw: true },
    withdrawnBy: person, // no real item has both, but the bound must hold for the largest item the type allows
  })
  const page = (n: number) => Array.from({ length: n }, (_, i) => biggest(i))

  it('one largest item alone is far inside the budget', () => {
    const one = inboxOut({ items: page(1), hasMore: false, openCount: 1000, openCountCapped: true }, INBOX_BYTES_MAX)
    expect(one.items).toHaveLength(1)
    expect(one.next).toBeNull()
    expect(bytes(one)).toBeLessThan(4_000)
  })

  it('100 largest items are cut by bytes, never over 128 KB, with the cursor of the last item kept', () => {
    const out = inboxOut({ items: page(100), hasMore: false, openCount: 100, openCountCapped: false }, INBOX_BYTES_MAX)
    expect(out.items.length).toBeGreaterThan(1)
    expect(out.items.length).toBeLessThan(100)
    expect(bytes(out)).toBeLessThanOrEqual(INBOX_BYTES_MAX)
    // The next item would not have fit (the room reserved for `next` is at its longest, so allow that much slack).
    const withNext = bytes(inboxOut({ items: page(out.items.length + 1), hasMore: false, openCount: 100, openCountCapped: false }, 10 ** 9))
    expect(withNext + (CURSOR_MAX_CHARS - 70)).toBeGreaterThan(INBOX_BYTES_MAX)
    // No item is truncated: every item kept is whole.
    for (const item of out.items) expect(item.card.title).toBe(emoji(200))
    // `next` is the cursor of the last item kept, so the next page starts with the first one left out.
    const last = page(out.items.length)[out.items.length - 1]!
    expect(decodeCursor(out.next!)).toEqual(last.cursor)
  })

  it('100 largest items at the MCP budget are cut by bytes under 32 KB (task A10)', () => {
    const out = inboxOut({ items: page(100), hasMore: false, openCount: 100, openCountCapped: false }, MCP_READ_BUDGET.pageBytes)
    expect(out.items.length).toBeGreaterThan(1)
    expect(bytes(out)).toBeLessThanOrEqual(MCP_READ_BUDGET.pageBytes)
    expect(Buffer.byteLength(dataResult(out).content[1]!.text)).toBeLessThanOrEqual(MCP_READ_BUDGET.pageBytes)
    expect(decodeCursor(out.next!)).toEqual(page(out.items.length)[out.items.length - 1]!.cursor)
  })

  it('a page the data layer says has more gets a next even when every item fits', () => {
    const out = inboxOut({ items: page(3), hasMore: true, openCount: 9, openCountCapped: false }, INBOX_BYTES_MAX)
    expect(out.items).toHaveLength(3)
    expect(decodeCursor(out.next!)).toEqual(page(3)[2]!.cursor)
  })

  it('the last page has no next, an empty inbox is empty, and the count and its flag are always present', () => {
    expect(inboxOut({ items: page(2), hasMore: false, openCount: 2, openCountCapped: false }, INBOX_BYTES_MAX).next).toBeNull()
    expect(inboxOut({ items: [], hasMore: false, openCount: 0, openCountCapped: false }, INBOX_BYTES_MAX)).toEqual({ items: [], openCount: 0, openCountCapped: false, next: null })
    expect(inboxOut({ items: page(1), hasMore: false, openCount: 1000, openCountCapped: true }, INBOX_BYTES_MAX)).toMatchObject({ openCount: 1000, openCountCapped: true })
  })

  it('always keeps at least one item, even when one alone is over a tiny budget', () => {
    const out = inboxOut({ items: page(5), hasMore: false, openCount: 5, openCountCapped: false }, 10)
    expect(out.items).toHaveLength(1)
    expect(out.next).not.toBeNull()
  })

  it('the sum it keeps is the real size: dropping the budget gives a bigger answer for the same items', () => {
    const cut = inboxOut({ items: page(100), hasMore: false, openCount: 100, openCountCapped: false }, INBOX_BYTES_MAX)
    const all = inboxOut({ items: page(100), hasMore: false, openCount: 100, openCountCapped: false }, Number.MAX_SAFE_INTEGER)
    expect(all.items).toHaveLength(100)
    expect(bytes(all)).toBeGreaterThan(INBOX_BYTES_MAX)
    expect(cut.items).toEqual(all.items.slice(0, cut.items.length))
  })

  // The cap itself (20 shown of more, the total beside them) is proven against the database, in `tests/db/agent-api-inbox.test.ts`.
  it('the 20 largest holds the card read can show are a bounded size', () => {
    const hold = (i: number): Hold => ({
      number: 2147483647 - i,
      kind: 'decision',
      askedBy: person,
      askedByDisabled: false, askedByOwner: false,
      addressee: { kind: 'role', role: { id: 'x', key: 'r'.repeat(40), name: emoji(100) }, archived: false },
      youCan: { pick: false, withdraw: true },
    })
    const items = Array.from({ length: OPEN_LIST_MAX }, (_, i) => hold(i))
    const shown = items.map(holdOut)
    expect(shown).toHaveLength(OPEN_LIST_MAX)
    expect(bytes(shown)).toBeLessThan(OPEN_LIST_MAX * 1_800)
    expect(bytes(shown)).toBeLessThan(40_000)
  })
})

// Task A8d: the largest of each read, built from the limits the database enforces (a character costs at most four bytes as JSON), and
// what the budgets do with it. The figures printed in `specs/features/agents.md` ("Limits") are the ones asserted here.
describe('the read budgets (task A8d)', () => {
  const emoji = (n: number) => '\u{1F600}'.repeat(n)
  const at = new Date('2026-12-12T10:00:00.123Z')
  const person = { id: 'x', displayName: emoji(100), handle: 'h'.repeat(32), kind: 'agent' as const }
  const role = { id: 'x', key: 'r'.repeat(40), name: emoji(100) }

  // The largest list card: a title of 200, a reason of 2,000, the longest names, 20 blocking numbers.
  const listCard = (n: number): ListedCard => ({
    number: 2147483647 - n,
    title: emoji(200),
    type: 'feature',
    priority: 'medium',
    stage: { key: 'k'.repeat(40), name: emoji(100) },
    blocked: true,
    blockedReason: emoji(2000),
    touchesUi: true,
    securityRelevant: true,
    version: 2147483647,
    updatedAt: at,
    criteriaCount: 2147483647,
    readyDone: 7,
    readyTotal: 7,
    waitingOn: { because: 'question', kind: 'question', entry: 2147483647, target: { kind: 'user', id: 'x', displayName: emoji(100), handle: 'h'.repeat(32), userKind: 'agent', inactive: true } },
    openQuestions: 2147483647,
    openDecisions: 2147483647,
    blockingOpen: Array.from({ length: 5000 }, (_, i) => 2147483647 - i),
  })

  it('the largest list card is under 20,000 bytes (10,438), and a hundred of them are cut by bytes with next on the last one kept', () => {
    const one = boardCardOut(listCard(0))
    expect(one.blockingOpen).toHaveLength(BLOCKING_LIST_MAX)
    expect(bytes(one)).toBeLessThan(20_000)
    const out = cardListOut({ stages: [{ key: 'k'.repeat(40), name: emoji(100) }], cards: Array.from({ length: 100 }, (_, i) => listCard(i)), nextAfter: null }, READ_PAGE_BYTES_MAX)
    expect(out.cards.length).toBeGreaterThan(1)
    expect(out.cards.length).toBeLessThan(100)
    expect(bytes(out)).toBeLessThanOrEqual(READ_PAGE_BYTES_MAX)
    expect(decodeCardsCursor(out.next)).toBe(out.cards[out.cards.length - 1]!.number)
    expect(cardListOut({ stages: [], cards: [listCard(0)], nextAfter: null }, READ_PAGE_BYTES_MAX).cards).toHaveLength(1)
  })

  const tagUsers = Array.from({ length: 5000 }, () => person)
  const tagRoles = Array.from({ length: 5000 }, () => role)
  const entry = (kind: ThreadEntry['kind'], over: Partial<ThreadEntry>): ThreadEntry => ({
    id: 'x', number: 2147483647, kind, at, author: person, body: null, removed: null, addressee: null, blocking: false, closed: null,
    decision: null, answersNumber: null, handoff: null, event: null, tags: { users: [], roles: [] }, ...over,
  })
  const closed = { at, by: person, how: 'answered' as const, answerNumber: 2147483647, optionPosition: null }
  const options = [1, 2, 3, 4].map((position) => ({ position, label: emoji(200), tradeOff: emoji(300), recommended: position === 1 }))
  const biggestEntries: [string, ThreadEntry][] = [
    ['a comment with 10,000 characters and every tag', entry('comment', { body: emoji(10_000), tags: { users: tagUsers, roles: tagRoles } })],
    ['a question', entry('question', { body: emoji(10_000), blocking: true, addressee: { kind: 'user', user: person }, closed, tags: { users: tagUsers, roles: tagRoles } })],
    ['an answer', entry('answer', { body: emoji(10_000), answersNumber: 2147483647, tags: { users: tagUsers, roles: tagRoles } })],
    ['a Decision with four options', entry('decision', { body: emoji(2_000), blocking: true, addressee: { kind: 'role', role }, closed: { ...closed, how: 'picked', optionPosition: 4 }, decision: { options } })],
    [
      'a handoff',
      entry('handoff', {
        handoff: {
          kind: 'send_back',
          fromStage: { key: 'k'.repeat(40), name: emoji(100) },
          toStage: { key: 'k'.repeat(40), name: emoji(100) },
          fromRole: role,
          toRole: role,
          note: emoji(2_000),
          verified: emoji(5_000),
          notVerified: emoji(5_000),
          changesMade: emoji(5_000),
          nextStep: emoji(5_000),
          cardVersion: 2147483647,
        },
      }),
    ],
    ['an event', entry('event', { body: emoji(2_000), event: { type: 'card_changed', version: 2147483647 } })],
  ]

  it.each(biggestEntries)('%s is far inside the thread part (128 KB) and the page (128 KB) once its tags are cut at 50 + 50', (_what, e) => {
    const out = entryOut(e)
    expect(out.tags.users.length).toBeLessThanOrEqual(ENTRY_TAGS_MAX)
    expect(out.tags.roles.length).toBeLessThanOrEqual(ENTRY_TAGS_MAX)
    expect(bytes(out)).toBeLessThan(CARD_THREAD_BYTES_MAX)
    expect(bytes(out)).toBeLessThan(READ_PAGE_BYTES_MAX)
    expect(bytes(out)).toBeLessThan(100_000)
  })

  it('the figures of the docs: the largest list card, the largest entry of each kind and the largest list page, in bytes', () => {
    const sizes = Object.fromEntries([['list card', bytes(boardCardOut(listCard(0)))], ...biggestEntries.map(([what, e]) => [what, bytes(entryOut(e))] as const)])
    const page = cardListOut({ stages: [{ key: 'k'.repeat(40), name: emoji(100) }], cards: Array.from({ length: 100 }, (_, i) => listCard(i)), nextAfter: null }, READ_PAGE_BYTES_MAX)
    expect({ ...sizes, listPageCards: page.cards.length, listPageBytes: bytes(page) }).toEqual({
      'list card': 10_438,
      'a comment with 10,000 characters and every tag': 87_691,
      'a question': 88_764,
      'an answer': 87_696,
      'a Decision with four options': 18_025,
      'a handoff': 90_727,
      'an event': 8_764,
      listPageCards: 12,
      listPageBytes: 125_784,
    })
  })

  it('100 largest entries in the card read keep the newest that fit, in number order, and say there are earlier ones', () => {
    const list = Array.from({ length: 100 }, (_, i) => ({ ...biggestEntries[0]![1], number: i + 1 }))
    const out = threadOut({ entries: list, hasEarlier: false, lastNumber: 100 }, CARD_THREAD_BYTES_MAX)
    expect(out.entries.length).toBeGreaterThan(0)
    expect(out.entries.length).toBeLessThan(100)
    expect(out.entries[out.entries.length - 1]!.number).toBe(100)
    expect(out.hasEarlier).toBe(true)
    expect(bytes(out)).toBeLessThanOrEqual(CARD_THREAD_BYTES_MAX)
  })

  it('100 largest entries in the entries read are cut by bytes, the first one kept and hasMore set', () => {
    const list = Array.from({ length: 100 }, (_, i) => ({ ...biggestEntries[0]![1], number: i + 1 }))
    const out = entriesOut({ entries: list, hasMore: false, lastNumber: 100 }, READ_PAGE_BYTES_MAX)
    expect(out.entries[0]!.number).toBe(1)
    expect(out.entries.length).toBeLessThan(100)
    expect(out.hasMore).toBe(true)
    expect(bytes(out)).toBeLessThanOrEqual(READ_PAGE_BYTES_MAX)
  })

  // The card's own fields are always whole: six texts of 10,000 characters, a title, a reason, links, 20 holds. This is the figure
  // `specs/features/agents.md` gives as the one place an answer may exceed a budget.
  const coreHold = (i: number): Hold => ({
    number: 2147483647 - i,
    kind: 'decision',
    askedBy: person,
    askedByDisabled: false, askedByOwner: false,
    addressee: { kind: 'role', role, archived: false },
    youCan: { pick: false, withdraw: true },
  })
  const maximalCard = (over: Partial<CardDetail> = {}): CardDetail => {
    const detail: CardDetail = {
      number: 2147483647,
      title: emoji(200),
      type: 'feature',
      priority: 'high',
      problem: emoji(10_000),
      technicalApproach: emoji(10_000),
      testPlan: emoji(10_000),
      qaPlan: emoji(10_000),
      releaseNotes: emoji(10_000),
      designNotes: emoji(10_000),
      touchesUi: true,
      securityRelevant: true,
      stage: { key: 'k'.repeat(40), name: emoji(100) },
      position: 1,
      blockedReason: emoji(2_000),
      blockedAt: at,
      branch: 'b'.repeat(255),
      prUrl: `https://${'u'.repeat(1990)}`,
      stagingUrl: `https://${'u'.repeat(1990)}`,
      commitSha: 'c'.repeat(40),
      version: 2147483647,
      approvedByUserId: 'x',
      approvedAt: at,
      approvedVersion: 2147483647,
      archivedAt: at,
      createdAt: at,
      updatedAt: at,
      createdBy: person,
      criteria: [],
      criteriaCount: 0,
      checklist: Object.entries(CHECKLIST_LABELS).map(([key, label]) => ({ key: key as ChecklistKey, label, done: true })),
      history: [],
      stages: Array.from({ length: 30 }, () => ({ key: 'k'.repeat(40), name: emoji(100) })),
      waitingOn: { because: 'question', kind: 'question', entry: 2147483647, target: { kind: 'user', id: 'x', displayName: emoji(100), handle: 'h'.repeat(32), userKind: 'agent', inactive: true } },
      openBlocking: [],
    }
    return { ...detail, ...over }
  }
  const maxHolds = { items: Array.from({ length: OPEN_LIST_MAX }, (_, i) => coreHold(i)), count: 1000, countCapped: true }

  it('the card\'s own fields, at their largest, are a known size (the figure of the docs)', () => {
    expect(bytes(cardDetailOut(maximalCard(), maxHolds, CARD_CRITERIA_BYTES_MAX))).toBe(CARD_CORE_MAX_BYTES)
  })

  it('150 criteria of 2,000 four-byte characters give a criteria part of at most 64 KB, the count and the way on', () => {
    // The data layer hands the op at most CARD_CRITERIA_MAX (100) of them, and the budget keeps the first that fit.
    const criteria = Array.from({ length: 100 }, (_, i) => ({ number: i + 1, text: emoji(2_000), position: i + 1 }))
    const out = cardDetailOut(maximalCard({ criteria, criteriaCount: 150 }), maxHolds, CARD_CRITERIA_BYTES_MAX)
    expect(bytes(out.criteria)).toBeLessThanOrEqual(CARD_CRITERIA_BYTES_MAX)
    expect(out.criteria.length).toBeGreaterThan(0)
    expect(out.criteria.length).toBeLessThan(100)
    expect(out.criteriaCount).toBe(150)
    const last = out.criteria[out.criteria.length - 1]!
    expect(decodeCriteriaCursor(out.criteriaNext)).toEqual({ position: last.position, number: last.number })
  })

  // Task A10: what the MCP read tools answer, at their largest, in bytes of the JSON block (the 2 KB of envelope and sentence are added).
  describe('at the MCP budget (decision 61)', () => {
    /** What a model reads: the two text blocks (the data sentence and the JSON), as their own bytes. */
    const asSent = (value: unknown) => dataResult(value).content.reduce((n, block) => n + Buffer.byteLength(block.text), 0)

    it('a list of cards is cut to a page of at most 32 KB with next on the last one kept', () => {
      const out = cardListOut({ stages: [{ key: 'k'.repeat(40), name: emoji(100) }], cards: Array.from({ length: 100 }, (_, i) => listCard(i)), nextAfter: null }, MCP_READ_BUDGET.pageBytes)
      expect(out.cards.length).toBeGreaterThan(1)
      expect(out.cards.length).toBeLessThan(100)
      expect(bytes(out)).toBeLessThanOrEqual(MCP_READ_BUDGET.pageBytes)
      expect(decodeCardsCursor(out.next)).toBe(out.cards[out.cards.length - 1]!.number)
      expect(asSent(out)).toBeLessThan(33_500)
    })

    it('a page of entries is cut to at most 32 KB, keeps the first, and says hasMore (one entry alone may be larger: it is never cut)', () => {
      // The largest single entry is a handoff with every text full: 90,727 bytes (the figures test above). It is the one case where an
      // answer passes the budget, by the "at least one" rule.
      const handoff = biggestEntries[4]![1]
      expect(bytes(entryOut(handoff))).toBe(90_727)
      const list = Array.from({ length: 100 }, (_, i) => ({ ...handoff, number: i + 1 }))
      const out = entriesOut({ entries: list, hasMore: false, lastNumber: 100 }, MCP_READ_BUDGET.pageBytes)
      expect(out.entries).toHaveLength(1)
      expect(out.entries[0]!.number).toBe(1)
      expect(out.hasMore).toBe(true)
      expect(bytes(out)).toBeGreaterThan(MCP_READ_BUDGET.pageBytes)
      expect(bytes(out)).toBeLessThan(100_000)
      // Entries that are not the largest are cut by the budget as usual.
      const small = Array.from({ length: 100 }, (_, i) => ({ ...biggestEntries[3]![1], number: i + 1 }))
      const cut = entriesOut({ entries: small, hasMore: false, lastNumber: 100 }, MCP_READ_BUDGET.pageBytes)
      expect(cut.entries.length).toBeGreaterThan(0)
      expect(cut.entries.length).toBeLessThan(100)
      expect(bytes(cut)).toBeLessThanOrEqual(MCP_READ_BUDGET.pageBytes)
    })

    it('the thread part of get_card keeps the newest entries that fit 24 KB, and may keep none', () => {
      const list = Array.from({ length: 100 }, (_, i) => ({ ...biggestEntries[3]![1], number: i + 1 }))
      const out = threadOut({ entries: list, hasEarlier: false, lastNumber: 100 }, MCP_READ_BUDGET.cardThreadBytes)
      expect(out.entries[out.entries.length - 1]!.number).toBe(100)
      expect(out.hasEarlier).toBe(true)
      expect(bytes(out)).toBeLessThanOrEqual(MCP_READ_BUDGET.cardThreadBytes)
      const huge = Array.from({ length: 3 }, (_, i) => ({ ...biggestEntries[0]![1], number: i + 1 }))
      const none = threadOut({ entries: huge, hasEarlier: false, lastNumber: 3 }, MCP_READ_BUDGET.cardThreadBytes)
      expect(none.entries).toEqual([])
      expect(none.hasEarlier).toBe(true)
    })

    it('the criteria part of get_card keeps what fits 8 KB, with the count and the way on', () => {
      const criteria = Array.from({ length: 100 }, (_, i) => ({ number: i + 1, text: emoji(2_000), position: i + 1 }))
      const out = cardDetailOut(maximalCard({ criteria, criteriaCount: 150 }), maxHolds, MCP_READ_BUDGET.cardCriteriaBytes)
      // The first criterion is always kept (so the way on is named), even when one alone is over the budget.
      expect(out.criteria).toHaveLength(1)
      expect(out.criteriaCount).toBe(150)
      expect(decodeCriteriaCursor(out.criteriaNext)).toEqual({ position: 1, number: 1 })
      const small = Array.from({ length: 100 }, (_, i) => ({ number: i + 1, text: 'x'.repeat(100), position: i + 1 }))
      const fit = cardDetailOut(maximalCard({ criteria: small, criteriaCount: 100 }), maxHolds, MCP_READ_BUDGET.cardCriteriaBytes)
      expect(bytes(fit.criteria)).toBeLessThanOrEqual(MCP_READ_BUDGET.cardCriteriaBytes)
      expect(fit.criteria.length).toBeGreaterThan(10)
      expect(fit.criteria.length).toBeLessThan(100)
    })

    it('get_card of a card with six 10,000-character texts omits them: 290,909 bytes of fields become a known, much smaller size', () => {
      const out = { card: cardDetailOut(maximalCard(), maxHolds, MCP_READ_BUDGET.cardCriteriaBytes), thread: threadOut({ entries: [], hasEarlier: false, lastNumber: 0 }, MCP_READ_BUDGET.cardThreadBytes) }
      const { criteria: _criteria, ...core } = out.card
      // 290,909 less the 14 bytes of `"criteria":[],`, which is not counted: over the threshold, so the texts are omitted.
      expect(bytes(core)).toBe(CARD_CORE_MAX_BYTES - Buffer.byteLength('"criteria":[],'))
      const answer = cardAnswer(out) as { card: Record<string, unknown>; textsOmitted: string[] }
      expect(answer.textsOmitted).toHaveLength(6)
      const { criteria: _c2, ...omittedCore } = answer.card
      // What is left is everything that is not one of the six texts, at the limit of every field and in four-byte characters:
      // the 200-character title, the 2,000-character reason, two 2,000-character links, 20 holds and 30 stages. A figure for the docs.
      // (Bytes, not characters: this is about 13,000 characters.)
      expect(bytes(omittedCore)).toBe(51_063)
    })

    // get_card is read with MCP_READ_BUDGET and, when that answer is over MCP_GET_CARD_BYTES (45,000), once more with the budget
    // `cardBudgetFor` leaves the criteria and the thread: the same two steps as `getCardFitted` in read-tools.ts, here on shaping input.
    const readCard = (card: CardDetail, list: ThreadEntry[], budget: ReadBudget, holds: typeof maxHolds): CardOut => ({
      card: cardDetailOut(card, holds, budget.cardCriteriaBytes),
      thread: threadOut({ entries: list, hasEarlier: false, lastNumber: list.length }, budget.cardThreadBytes),
    })
    const fitted = (card: CardDetail, list: ThreadEntry[], holds: typeof maxHolds) => {
      const first = readCard(card, list, MCP_READ_BUDGET, holds)
      const budget = cardBudgetFor(first)
      return { first, out: budget === null ? first : readCard(card, list, budget, holds), budget }
    }
    const noHolds = { items: [], count: 0, countCapped: false }
    const chars = (out: CardOut) => (DATA_PREFACE + JSON.stringify(cardAnswer(out))).length

    it('get_card of an ordinary large card is read again with what is left of 45,000 bytes: fewer criteria and entries, the way on named, never over', () => {
      const card = maximalCard({
        problem: 'p'.repeat(3_000), technicalApproach: 't'.repeat(3_000), testPlan: 'q'.repeat(3_000), qaPlan: 'a'.repeat(3_000), releaseNotes: 'r'.repeat(3_000), designNotes: 'd'.repeat(3_000),
        title: 'An ordinary title', blockedReason: null, stages: [], branch: 'b', prUrl: null, stagingUrl: null,
        criteria: Array.from({ length: 100 }, (_, i) => ({ number: i + 1, text: 'c'.repeat(300), position: i + 1 })), criteriaCount: 100,
      })
      const list = Array.from({ length: 100 }, (_, i) => ({ ...biggestEntries[0]![1], number: i + 1, body: 'm'.repeat(1_500), tags: { users: [], roles: [] } }))
      const { first, out, budget } = fitted(card, list, noHolds)
      expect(cardSentBytes(first)).toBeGreaterThan(MCP_GET_CARD_BYTES) // the first read is over, so the second one happens
      expect(budget).not.toBeNull()
      expect(cardSentBytes(out)).toBeLessThanOrEqual(MCP_GET_CARD_BYTES)
      expect(out.thread.entries.length).toBeLessThan(first.thread.entries.length) // the second read took the thread down to what fits
      expect(out.card.criteria.length).toBeLessThanOrEqual(first.card.criteria.length)
      expect(out.card.criteriaNext).not.toBeNull()
      expect(out.thread.hasEarlier).toBe(true)
      expect(out.thread.entries[out.thread.entries.length - 1]!.number).toBe(100) // the newest entries stay
    })

    it('get_card of a card that is already under 45,000 bytes is not read again', () => {
      const card = maximalCard({ problem: 'p', technicalApproach: 't', testPlan: 'q', qaPlan: 'a', releaseNotes: 'r', designNotes: 'd', title: 'T', blockedReason: null, stages: [], prUrl: null, stagingUrl: null, criteria: [], criteriaCount: 0 })
      const { budget, first } = fitted(card, [], noHolds)
      expect(budget).toBeNull()
      expect(cardSentBytes(first)).toBeLessThan(MCP_GET_CARD_BYTES)
    })

    it('measured: get_card of the largest possible card (every field at its limit, 20 holds, 30 stages) is over the target by what its own fields take', () => {
      const criteria = Array.from({ length: 100 }, (_, i) => ({ number: i + 1, text: emoji(2_000), position: i + 1 }))
      const list = Array.from({ length: 100 }, (_, i) => ({ ...biggestEntries[0]![1], number: i + 1 }))
      const { out, first } = fitted(maximalCard({ criteria, criteriaCount: 100 }), list, maxHolds)
      const bare = cardSentBytes({ card: { ...out.card, criteria: [] }, thread: { ...out.thread, entries: [] } })
      expect(out.thread.entries).toEqual([]) // nothing of the thread is left: get_messages reads it
      expect(out.thread.hasEarlier).toBe(true)
      expect(out.card.criteria).toHaveLength(1) // the one criterion the shaping always keeps, so that the way on is named
      expect(cardSentBytes(first)).toBeGreaterThanOrEqual(cardSentBytes(out))
      // The figures of the docs (bytes and characters of what the model reads, data sentence included).
      // `bare` is the answer with no criterion and no entry: the card's own fields, 20 holds, 30 stages and the sentence. `characters`
      // counts UTF-16 code units (a four-byte character is two), which is what a JavaScript `length` says.
      expect({ bare, sent: cardSentBytes(out), characters: chars(out) }).toEqual({ bare: 51_465, sent: 59_500, characters: 36_500 })
    })

    it('get_card_text answers one text of at most 10,000 characters: 40,000 bytes at the very most', () => {
      const text = emoji(10_000)
      expect(bytes({ card: 2147483647, version: 2147483647, field: 'technicalApproach', text })).toBeLessThan(40_100)
    })
  })
})

describe('fitAnswer', () => {
  it('leaves a small body as it is (the same object)', () => {
    const body = { card: { number: 1, version: 2 }, entry: { number: 3 } }
    expect(fitAnswer(body)).toBe(body)
  })

  it('keeps only code and message of an error body over the limit', () => {
    const body = { error: { code: 'invalid', message: 'Some values are not valid. See fields.', fields: { a: 'x'.repeat(20_000) } } }
    expect(fitAnswer(body)).toEqual({ error: { code: 'invalid', message: 'Some values are not valid. See fields.' } })
  })

  it('drops tagged from a success body over the limit and keeps every number', () => {
    const body = { entry: { number: 7 }, question: { number: 5 }, tagged: { users: ['x'.repeat(20_000)], roles: [] } }
    expect(fitAnswer(body)).toEqual({ entry: { number: 7 }, question: { number: 5 } })
  })

  it('throws when even the trimmed body is too large (a programming error)', () => {
    expect(() => fitAnswer({ card: { note: 'x'.repeat(20_000) } })).toThrow()
    expect(() => fitAnswer({ error: { code: 'invalid', message: 'x'.repeat(20_000) } })).toThrow()
  })

  it('counts bytes, not characters', () => {
    // 3,000 three-byte characters are 9,000 bytes: over the limit though only 3,000 characters long.
    expect(() => fitAnswer({ card: { note: '€'.repeat(3000) } })).toThrow()
  })
})
