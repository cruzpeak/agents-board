import type { BoardCard, CardDetail, Criterion, ListedCards } from '@/lib/cards/data'
import type { WaitingOn } from '@/lib/cards/workflow'
import type { InboxItem } from '@/lib/notifications/data'
import type { Hold, ThreadEntry, ThreadPage, ThreadSince } from '@/lib/threads/data'
import { fitPrefix, jsonBytes } from './budget'
import { CURSOR_MAX_CHARS, LIST_CURSOR_MAX_CHARS, encodeCardsCursor, encodeCriteriaCursor, encodeCursor } from './cursor'
import { BLOCKING_LIST_MAX, ENTRY_TAGS_MAX } from './read-limits'

// What the REST API returns (specs/features/agents.md, "The REST API"). Every serializer PICKS fields by name and none spreads a data object,
// so a field added to the data layer later never reaches an agent by accident, and no output holds an internal id: people are named
// by handle, roles and stages by key, cards and entries by number. Text is returned as stored (Markdown source, never rendered).
// Times are ISO 8601 strings in UTC. Pure: no database and no `server-only`.

export type PersonOut = { handle: string; displayName: string; kind: 'human' | 'agent' }
export type RoleOut = { key: string; name: string }
export type StageOut = { key: string; name: string }

export type WaitingOnOut = {
  because: 'question' | 'stage'
  kind: 'question' | 'decision' | null
  entry: number | null
  target:
    | { kind: 'user'; handle: string; displayName: string; userKind: 'human' | 'agent'; inactive: boolean }
    | { kind: 'role'; key: string; name: string; inactive: boolean }
}

/**
 * One open blocking question or Decision, with who asked it, who it is put to and what the reader can do about it now. `youCan` is a
 * hint computed by the rules the writes use; the write decides again. A question has `answer` and `withdraw`, a Decision `pick`
 * (never true for an agent) and `withdraw`.
 */
export type HoldOut = {
  number: number
  kind: 'question' | 'decision'
  askedBy: PersonOut
  addressee: { kind: 'user'; user: PersonOut } | { kind: 'role'; role: RoleOut }
  youCan: { answer: boolean; withdraw: boolean } | { pick: boolean; withdraw: boolean }
}

export function holdOut(h: Hold): HoldOut {
  return {
    number: h.number,
    kind: h.kind,
    askedBy: personOut(h.askedBy),
    addressee: h.addressee.kind === 'user' ? { kind: 'user', user: personOut(h.addressee.user) } : { kind: 'role', role: roleOut(h.addressee.role) },
    youCan: 'pick' in h.youCan ? { pick: h.youCan.pick, withdraw: h.youCan.withdraw } : { answer: h.youCan.answer, withdraw: h.youCan.withdraw },
  }
}

export const iso = (d: Date): string => d.toJSON()

export const personOut = (p: { handle: string; displayName: string; kind: 'human' | 'agent' }): PersonOut => ({
  handle: p.handle,
  displayName: p.displayName,
  kind: p.kind,
})
export const roleOut = (r: { key: string; name: string }): RoleOut => ({ key: r.key, name: r.name })
export const stageOut = (s: { key: string; name: string }): StageOut => ({ key: s.key, name: s.name })

export function waitingOut(w: WaitingOn | null): WaitingOnOut | null {
  if (!w) return null
  const t = w.target
  return {
    because: w.because,
    kind: w.kind,
    entry: w.entry,
    target:
      t.kind === 'user'
        ? { kind: 'user', handle: t.handle, displayName: t.displayName, userKind: t.userKind, inactive: t.inactive }
        : { kind: 'role', key: t.key, name: t.name, inactive: t.inactive },
  }
}

// ---------------------------------------------------------------- the card list

export type BoardCardOut = {
  number: number
  title: string
  type: BoardCard['type']
  priority: BoardCard['priority']
  stage: StageOut
  version: number
  blocked: boolean
  blockedReason: string | null
  touchesUi: boolean
  securityRelevant: boolean
  criteriaCount: number
  readyDone: number
  readyTotal: number
  waitingOn: WaitingOnOut | null
  openQuestions: number
  openDecisions: number
  /** The open blocking entries' numbers, the lowest first, at most `BLOCKING_LIST_MAX` (20); read `blockingOpenCount`, not the length. */
  blockingOpen: number[]
  /** How many open blocking entries the card has. */
  blockingOpenCount: number
  updatedAt: string
}
export type CardListOut = {
  stages: StageOut[]
  cards: BoardCardOut[]
  /** Null when this page holds the last card; else the value to send as `after` (the page may hold fewer cards than `limit`, even none). */
  next: string | null
}

export function boardCardOut(c: ListedCards['cards'][number]): BoardCardOut {
  return {
    number: c.number,
    title: c.title,
    type: c.type,
    priority: c.priority,
    stage: stageOut(c.stage),
    version: c.version,
    blocked: c.blocked,
    blockedReason: c.blockedReason,
    touchesUi: c.touchesUi,
    securityRelevant: c.securityRelevant,
    criteriaCount: c.criteriaCount,
    readyDone: c.readyDone,
    readyTotal: c.readyTotal,
    waitingOn: waitingOut(c.waitingOn),
    openQuestions: c.openQuestions,
    openDecisions: c.openDecisions,
    blockingOpen: c.blockingOpen.slice(0, BLOCKING_LIST_MAX),
    blockingOpenCount: c.blockingOpen.length,
    updatedAt: iso(c.updatedAt),
  }
}

/**
 * The answer of the card list, cut by bytes: cards are added while the whole answer, as JSON, stays within `maxBytes` (the room for
 * `next` is reserved at its longest, so the sum is a bound), always at least one, so no card is ever cut and a page always makes
 * progress. A page cut by bytes says so the way a page cut by count does: `next` is the cursor of the last card kept. When it was
 * not cut, `next` is the data layer's (`nextAfter`: the end of the list, or the end of a scan that stopped early).
 */
export function cardListOut(l: Pick<ListedCards, 'stages' | 'cards'> & { nextAfter: number | null }, maxBytes: number): CardListOut {
  const stages = l.stages.map(stageOut)
  const cards = l.cards.map(boardCardOut)
  const base = jsonBytes({ stages, cards: [], next: 'x'.repeat(LIST_CURSOR_MAX_CHARS) })
  const { kept } = fitPrefix(cards, { baseBytes: base, maxBytes, atLeastOne: true })
  const page = cards.slice(0, kept)
  const next = kept < cards.length ? encodeCardsCursor(page[kept - 1]!.number) : l.nextAfter !== null ? encodeCardsCursor(l.nextAfter) : null
  return { stages, cards: page, next }
}

// ---------------------------------------------------------------- the card

export type CriterionOut = { number: number; text: string; position: number }
export const criterionOut = (k: Pick<Criterion, 'number' | 'text' | 'position'>): CriterionOut => ({ number: k.number, text: k.text, position: k.position })

export type CardDetailOut = {
  number: number
  title: string
  type: CardDetail['type']
  priority: CardDetail['priority']
  stage: StageOut
  version: number
  problem: string
  technicalApproach: string
  testPlan: string
  qaPlan: string
  releaseNotes: string
  designNotes: string
  touchesUi: boolean
  securityRelevant: boolean
  blockedReason: string | null
  blockedAt: string | null
  links: { branch: string | null; prUrl: string | null; stagingUrl: string | null; commitSha: string | null }
  /** The first criteria by `position, number`, at most `CARD_CRITERIA_MAX` (100) and `cardCriteriaBytes`; read `criteriaCount` and `criteriaNext`. */
  criteria: { number: number; text: string; position: number }[]
  /** How many criteria the card has. */
  criteriaCount: number
  /** Null when `criteria` holds every criterion; else the value to send as `after` to `GET /cards/{n}/criteria`. */
  criteriaNext: string | null
  checklist: { key: string; label: string; done: boolean }[]
  approval: { version: number; at: string } | null
  archivedAt: string | null
  createdAt: string
  updatedAt: string
  createdBy: PersonOut
  waitingOn: WaitingOnOut | null
  /** The open blocking holds, the lowest numbers first, at most `OPEN_LIST_MAX` (20); read `openBlockingCount`, not the length. */
  openBlocking: HoldOut[]
  /** The total, counted up to 1,000; `openBlockingCountCapped` says there are more. */
  openBlockingCount: number
  openBlockingCountCapped: boolean
  stages: StageOut[]
}

/** The card as an agent reads it. `holds` is `openHolds`' already capped answer: the card's own `openBlocking` is not read here. */
export function cardDetailOut(
  c: CardDetail,
  holds: { items: readonly Hold[]; count: number; countCapped: boolean },
  criteriaMaxBytes: number,
): CardDetailOut {
  const criteria = c.criteria.map(criterionOut)
  // At least one, so that a card with criteria always shows where to go on.
  // The two bytes are the array's own brackets.
  const { kept } = fitPrefix(criteria, { baseBytes: 2, maxBytes: criteriaMaxBytes, atLeastOne: true })
  const shown = criteria.slice(0, kept)
  return {
    number: c.number,
    title: c.title,
    type: c.type,
    priority: c.priority,
    stage: stageOut(c.stage),
    version: c.version,
    problem: c.problem,
    technicalApproach: c.technicalApproach,
    testPlan: c.testPlan,
    qaPlan: c.qaPlan,
    releaseNotes: c.releaseNotes,
    designNotes: c.designNotes,
    touchesUi: c.touchesUi,
    securityRelevant: c.securityRelevant,
    blockedReason: c.blockedReason,
    blockedAt: c.blockedAt ? iso(c.blockedAt) : null,
    links: { branch: c.branch, prUrl: c.prUrl, stagingUrl: c.stagingUrl, commitSha: c.commitSha },
    criteria: shown,
    criteriaCount: c.criteriaCount,
    // A shaping function never throws on odd input: with none kept there is no last one to name, so no cursor (the criteria route
    // from its start lists them all).
    criteriaNext: kept > 0 && kept < c.criteriaCount ? encodeCriteriaCursor({ position: c.criteria[kept - 1]!.position, number: c.criteria[kept - 1]!.number }) : null,
    checklist: c.checklist.map((i) => ({ key: i.key, label: i.label, done: i.done })),
    approval: c.approvedVersion !== null && c.approvedAt !== null ? { version: c.approvedVersion, at: iso(c.approvedAt) } : null,
    archivedAt: c.archivedAt ? iso(c.archivedAt) : null,
    createdAt: iso(c.createdAt),
    updatedAt: iso(c.updatedAt),
    createdBy: personOut(c.createdBy),
    waitingOn: waitingOut(c.waitingOn),
    openBlocking: holds.items.map(holdOut),
    openBlockingCount: holds.count,
    openBlockingCountCapped: holds.countCapped,
    stages: c.stages.map(stageOut),
  }
}

// ---------------------------------------------------------------- the thread

export type EntryOut = {
  number: number
  kind: ThreadEntry['kind']
  at: string
  author: PersonOut
  body: string | null
  removed: { at: string; by: PersonOut } | null
  addressee: { kind: 'user'; user: PersonOut } | { kind: 'role'; role: RoleOut } | null
  blocking: boolean
  closed: { at: string; by: PersonOut; how: 'answered' | 'withdrawn' | 'picked'; answerNumber: number | null; optionPosition: number | null } | null
  decision: { options: { position: number; label: string | null; tradeOff: string | null; recommended: boolean }[] } | null
  answersNumber: number | null
  handoff: {
    kind: 'create' | 'move' | 'approve' | 'send_back' | 'edit_return'
    fromStage: StageOut | null
    toStage: StageOut
    fromRole: RoleOut | null
    toRole: RoleOut | null
    note: string | null
    verified: string | null
    notVerified: string | null
    changesMade: string | null
    nextStep: string | null
    cardVersion: number
  } | null
  event: { type: 'blocked' | 'unblocked' | 'archived' | 'restored' | 'card_changed'; version: number | null } | null
  /** At most `ENTRY_TAGS_MAX` (50) users and 50 roles; `truncated: true` is there only when more were tagged (the body names them all). */
  tags: { users: PersonOut[]; roles: RoleOut[]; truncated?: true }
}

export function entryOut(e: ThreadEntry): EntryOut {
  const h = e.handoff
  return {
    number: e.number,
    kind: e.kind,
    at: iso(e.at),
    author: personOut(e.author),
    body: e.body,
    removed: e.removed ? { at: iso(e.removed.at), by: personOut(e.removed.by) } : null,
    addressee: !e.addressee
      ? null
      : e.addressee.kind === 'user'
        ? { kind: 'user', user: personOut(e.addressee.user) }
        : { kind: 'role', role: roleOut(e.addressee.role) },
    blocking: e.blocking,
    closed: e.closed
      ? { at: iso(e.closed.at), by: personOut(e.closed.by), how: e.closed.how, answerNumber: e.closed.answerNumber, optionPosition: e.closed.optionPosition }
      : null,
    decision: e.decision
      ? { options: e.decision.options.map((o) => ({ position: o.position, label: o.label, tradeOff: o.tradeOff, recommended: o.recommended })) }
      : null,
    answersNumber: e.answersNumber,
    handoff: h
      ? {
          kind: h.kind,
          fromStage: h.fromStage ? stageOut(h.fromStage) : null,
          toStage: stageOut(h.toStage),
          fromRole: h.fromRole ? roleOut(h.fromRole) : null,
          toRole: h.toRole ? roleOut(h.toRole) : null,
          note: h.note,
          verified: h.verified,
          notVerified: h.notVerified,
          changesMade: h.changesMade,
          nextStep: h.nextStep,
          cardVersion: h.cardVersion,
        }
      : null,
    event: e.event ? { type: e.event.type, version: e.event.version } : null,
    tags: tagsOut(e.tags),
  }
}

function tagsOut(t: ThreadEntry['tags']): EntryOut['tags'] {
  const users = t.users.slice(0, ENTRY_TAGS_MAX).map(personOut)
  const roles = t.roles.slice(0, ENTRY_TAGS_MAX).map(roleOut)
  return users.length < t.users.length || roles.length < t.roles.length ? { users, roles, truncated: true } : { users, roles }
}

export type ThreadOut = { entries: EntryOut[]; hasEarlier: boolean; lastNumber: number }

/**
 * The thread part of the card read, cut by bytes from the NEWEST backwards: the latest entries that fit in `maxBytes` (the part
 * as JSON), in number order. It may keep none (no entry is ever cut: the largest entry, 88 KB, is far below the part's budget).
 * `hasEarlier` is true when older entries exist or the budget dropped some: read them with `GET /cards/{n}/entries?since=`.
 */
export function threadOut(t: Pick<ThreadPage, 'entries' | 'hasEarlier' | 'lastNumber'>, maxBytes: number): ThreadOut {
  const newestFirst = t.entries.map(entryOut).reverse()
  // `false` is one byte longer than `true`: measure with it, so an uncut answer never passes the budget by that byte.
  const base = jsonBytes({ entries: [], hasEarlier: false, lastNumber: t.lastNumber })
  const { kept } = fitPrefix(newestFirst, { baseBytes: base, maxBytes, atLeastOne: false })
  return { entries: newestFirst.slice(0, kept).reverse(), hasEarlier: t.hasEarlier || kept < newestFirst.length, lastNumber: t.lastNumber }
}

export type CardOut = { card: CardDetailOut; thread: ThreadOut }

export type EntriesOut = { entries: EntryOut[]; hasMore: boolean; lastNumber: number }

/**
 * The entries answer, cut by bytes: entries are added while the whole answer stays within `maxBytes`, always at least one (so the
 * agent's `since` always moves on; an entry is never cut). A page cut by bytes says `hasMore: true`, as one cut by count does.
 */
export function entriesOut(t: ThreadSince, maxBytes: number): EntriesOut {
  const entries = t.entries.map(entryOut)
  // `false` is one byte longer than `true`: measure with it (see `threadOut`).
  const base = jsonBytes({ entries: [], hasMore: false, lastNumber: t.lastNumber })
  const { kept } = fitPrefix(entries, { baseBytes: base, maxBytes, atLeastOne: true })
  return { entries: entries.slice(0, kept), hasMore: t.hasMore || kept < entries.length, lastNumber: t.lastNumber }
}

// ---------------------------------------------------------------- the criteria

export type CriteriaOut = {
  criteria: CriterionOut[]
  /** How many criteria the card has. */
  criteriaCount: number
  /** Null when this page holds the last criterion; else the value to send as `after`. */
  next: string | null
}

/** One page of a card's criteria, cut by bytes like the other lists (always at least one when any remain; `next` names the last kept). */
export function criteriaPageOut(r: { criteria: readonly Criterion[]; count: number; hasMore: boolean }, maxBytes: number): CriteriaOut {
  const criteria = r.criteria.map(criterionOut)
  const base = jsonBytes({ criteria: [], criteriaCount: r.count, next: 'x'.repeat(LIST_CURSOR_MAX_CHARS) })
  const { kept } = fitPrefix(criteria, { baseBytes: base, maxBytes, atLeastOne: true })
  const last = r.criteria[kept - 1]
  return {
    criteria: criteria.slice(0, kept),
    criteriaCount: r.count,
    next: last && (kept < criteria.length || r.hasMore) ? encodeCriteriaCursor({ position: last.position, number: last.number }) : null,
  }
}

// ---------------------------------------------------------------- the inbox

export type InboxItemOut = {
  cause: InboxItem['cause']
  card: { number: number; title: string; stage: StageOut }
  entry: { number: number; kind: InboxItem['entry']['kind']; at: string; author: PersonOut; blocking: boolean }
  via: RoleOut | null
  at: string
  /** For a `question` item: what the reader can do about it now (a hint: the write decides again). Null for the other causes. */
  youCan: { answer: boolean; withdraw: boolean } | null
  /** For a `withdrawn` item, who withdrew the question or Decision (decision 49). Null for the other causes. */
  withdrawnBy: PersonOut | null
}

/** One inbox item, field by field: no id, and not the cursor (the answer's `next` carries the last one). */
export function inboxItemOut(i: InboxItem): InboxItemOut {
  return {
    cause: i.cause,
    card: { number: i.card.number, title: i.card.title, stage: stageOut(i.card.stage) },
    entry: { number: i.entry.number, kind: i.entry.kind, at: iso(i.entry.at), author: personOut(i.entry.author), blocking: i.entry.blocking },
    via: i.via ? roleOut(i.via) : null,
    at: iso(i.at),
    youCan: i.youCan ? { answer: i.youCan.answer, withdraw: i.youCan.withdraw } : null,
    withdrawnBy: i.withdrawnBy ? personOut(i.withdrawnBy) : null,
  }
}

export type InboxOut = {
  items: InboxItemOut[]
  /** The member's open items in this project, counted up to 1,000; `openCountCapped` says there are more. */
  openCount: number
  openCountCapped: boolean
  /** Null when this page holds the last item; else the value to send as `after`. */
  next: string | null
}

/**
 * The answer of the inbox read, cut by bytes: items are added while the whole answer, as JSON, stays within `maxBytes`, always at
 * least one, so no item is ever truncated and the answer never goes over (unless a single item alone does, which its own bounds
 * make impossible). When the page stops early, or the data layer says more exist, `next` is the cursor of the last item included.
 * The room for `next` is reserved at its longest, so the sum is a bound, not an estimate.
 */
export function inboxOut(
  r: { items: readonly InboxItem[]; hasMore: boolean; openCount: number; openCountCapped: boolean },
  maxBytes: number,
): InboxOut {
  const bytes = (v: unknown) => Buffer.byteLength(JSON.stringify(v))
  let used = bytes({ items: [], openCount: r.openCount, openCountCapped: r.openCountCapped, next: 'x'.repeat(CURSOR_MAX_CHARS) })
  const items: InboxItemOut[] = []
  for (const source of r.items) {
    const item = inboxItemOut(source)
    const cost = bytes(item) + (items.length > 0 ? 1 : 0)
    if (items.length > 0 && used + cost > maxBytes) break
    used += cost
    items.push(item)
  }
  const cut = items.length < r.items.length
  const last = items.length > 0 ? r.items[items.length - 1]!.cursor : null
  return {
    items,
    openCount: r.openCount,
    openCountCapped: r.openCountCapped,
    next: last !== null && (cut || r.hasMore) ? encodeCursor(last) : null,
  }
}
