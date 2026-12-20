import 'server-only'
import type { AgentContext } from '@/lib/agent-auth/authenticate'
import {
  addCriterion,
  blockCard,
  createCard,
  editCriterion,
  getCard,
  listCards,
  listCriteria,
  moveCard,
  patchCard,
  removeCriterion,
  setCardLinks,
  unblockCard,
  type ContentWritten,
  type Written,
} from '@/lib/cards/data'
import { CONTENT_FIELDS } from '@/lib/cards/input'
import type { Db } from '@/lib/db/types'
import { dismissNotification, listInbox } from '@/lib/notifications/data'
import {
  THREAD_PAGE_SIZE,
  answerQuestion,
  askQuestionTo,
  entriesSince,
  loadThread,
  openDecision,
  openHolds,
  postComment,
  withdrawDecision,
  withdrawQuestion,
} from '@/lib/threads/data'
import type {
  BlockBody,
  CommentBody,
  CreateCardBody,
  CriterionBody,
  DecisionBody,
  EditCardBody,
  LinksBody,
  MoveBody,
  QuestionBody,
  RemoveCriterionBody,
} from './bodies'
import type { CriteriaCursor, Cursor } from './cursor'
import { OPEN_LIST_MAX, TAGGED_MAX } from './limits'
import { CARD_CRITERIA_MAX, REST_READ_BUDGET, type ReadBudget } from './read-limits'
import { refusalOutcome, type ApiRefusal, type Operation } from './errors'
import type { WriteOutcome, WriteTx } from './write-frame'
import {
  cardDetailOut,
  cardListOut,
  criteriaPageOut,
  entriesOut,
  inboxOut,
  threadOut,
  type CardListOut,
  type CardOut,
  type CriteriaOut,
  type EntriesOut,
  type InboxOut,
} from './shape'

// One function per operation (plan section 3.3): what the REST routes call now and the MCP tools (task A10) call later. Each takes
// the database handle, the authenticated context and input that is already parsed, calls the existing data function with
// `agent.actor` and `agent.slug` ONLY (there is no parameter through which a caller could name another project), and returns
// the shaped data or the data layer's refusal, never a `Response`. No rule lives here (decision 40): no right, no visibility check
// and no filter except calling the data function and shaping its answer.

export type OpResult<T> = { ok: true; value: T } | { ok: false; refusal: ApiRefusal }

export async function listCardsOp(
  db: Db,
  agent: AgentContext,
  input: { stage?: string; waiting?: 'me'; after?: number; limit: number },
  budget: ReadBudget = REST_READ_BUDGET,
): Promise<OpResult<CardListOut>> {
  const r = await listCards(db, agent.actor, agent.slug, {
    stage: input.stage,
    waitingOnMe: input.waiting === 'me',
    afterNumber: input.after,
    limit: input.limit,
  })
  return r.ok ? { ok: true, value: cardListOut(r.value, budget.pageBytes) } : { ok: false, refusal: r }
}

/**
 * The card (its own fields whole; the first criteria that fit `budget.cardCriteriaBytes`), the latest entries of its thread that
 * fit `budget.cardThreadBytes` (decision 26: at most 100) and its open blocking holds, capped at `OPEN_LIST_MAX` with the total.
 * Three reads, not one snapshot.
 */
export async function getCardOp(db: Db, agent: AgentContext, input: { number: number }, budget: ReadBudget = REST_READ_BUDGET): Promise<OpResult<CardOut>> {
  const card = await getCard(db, agent.actor, agent.slug, input.number, { criteriaLimit: CARD_CRITERIA_MAX })
  if (!card.ok) return { ok: false, refusal: card }
  const thread = await loadThread(db, agent.actor, agent.slug, input.number, { limit: THREAD_PAGE_SIZE })
  if (!thread.ok) return { ok: false, refusal: thread }
  const holds = await openHolds(db, agent.actor, agent.slug, input.number, { limit: OPEN_LIST_MAX })
  if (!holds.ok) return { ok: false, refusal: holds }
  return {
    ok: true,
    value: { card: cardDetailOut(card.value, holds.value, budget.cardCriteriaBytes), thread: threadOut(thread.value, budget.cardThreadBytes) },
  }
}

/** A page of the card's criteria, after the cursor `after` when given, at most `limit` and `budget.pageBytes` bytes. */
export async function listCriteriaOp(
  db: Db,
  agent: AgentContext,
  input: { number: number; after?: CriteriaCursor; limit: number },
  budget: ReadBudget = REST_READ_BUDGET,
): Promise<OpResult<CriteriaOut>> {
  const r = await listCriteria(db, agent.actor, agent.slug, input.number, { after: input.after, limit: input.limit })
  return r.ok ? { ok: true, value: criteriaPageOut(r.value, budget.pageBytes) } : { ok: false, refusal: r }
}

/**
 * The token's member's open items in the token's project, oldest first, one page cut by `limit` and by `budget.pageBytes` bytes
 * (`inboxOut`). A read: no lock, nothing written (not even "seen").
 */
export async function inboxOp(
  db: Db,
  agent: AgentContext,
  input: { after?: Cursor; limit: number },
  budget: ReadBudget = REST_READ_BUDGET,
): Promise<OpResult<InboxOut>> {
  const r = await listInbox(db, agent.actor, agent.slug, { after: input.after, limit: input.limit })
  return r.ok ? { ok: true, value: inboxOut(r.value, budget.pageBytes) } : { ok: false, refusal: r }
}

/** The entries numbered above `since`, oldest first, at most `limit` and `budget.pageBytes` bytes (always at least one). */
export async function listEntriesOp(
  db: Db,
  agent: AgentContext,
  input: { number: number; since: number; limit: number },
  budget: ReadBudget = REST_READ_BUDGET,
): Promise<OpResult<EntriesOut>> {
  const r = await entriesSince(db, agent.actor, agent.slug, input.number, input.since, { limit: input.limit })
  return r.ok ? { ok: true, value: entriesOut(r.value, budget.pageBytes) } : { ok: false, refusal: r }
}

// ---------------------------------------------------------------- writes (task A7a)
// Each takes the write transaction (a `WriteTx`, which only the write frame makes) as the database and the parsed body, builds the data function's input FIELD BY FIELD (the
// parsed body is never spread or passed whole) and returns the answer to send and store: numbers and versions only, never text.

const refused = (op: Operation, refusal: ApiRefusal, card: number | null): WriteOutcome => ({
  ...refusalOutcome(op, refusal),
  cardNumber: card,
  entryNumber: null,
})

/** `POST /api/v1/cards`: a card in the project's Backlog stage, by the token's agent. */
export async function createCardOp(tx: WriteTx, agent: AgentContext, b: CreateCardBody): Promise<WriteOutcome> {
  const r = await createCard(tx, agent.actor, agent.slug, {
    title: b.title,
    type: b.type,
    priority: b.priority ?? '',
    problem: b.problem,
    technicalApproach: b.technicalApproach,
    testPlan: b.testPlan,
    qaPlan: b.qaPlan,
    releaseNotes: b.releaseNotes,
    designNotes: b.designNotes,
    touchesUi: b.touchesUi,
    securityRelevant: b.securityRelevant,
  })
  if (!r.ok) return refused('create-card', r, null)
  return {
    status: 201,
    body: { card: { number: r.value.number, version: r.value.version }, entry: entryOut(r.value.entry) },
    cardNumber: r.value.number,
    entryNumber: r.value.entry ?? null,
  }
}

/** `POST /api/v1/cards/{n}/messages`: a comment on a card of the token's project. */
export async function postCommentOp(tx: WriteTx, agent: AgentContext, number: number, b: CommentBody): Promise<WriteOutcome> {
  const r = await postComment(tx, agent.actor, agent.slug, number, { body: b.body })
  if (!r.ok) return refused('post-comment', r, number)
  return {
    status: 201,
    body: { entry: { number: r.value.entry }, tagged: taggedOut(r.value.tagged) },
    cardNumber: number,
    entryNumber: r.value.entry,
  }
}

// ---------------------------------------------------------------- card writes (task A7b1)

/** The answer of a write: numbers, versions and booleans only. Each builder PICKS its fields; none spreads a data object. */
export const cardOut = (w: Written) => ({ number: w.number, version: w.version, changed: w.changed })
export const contentOut = (w: ContentWritten) => ({ number: w.number, version: w.version, changed: w.changed, returned: w.returned })
export const entryOut = (n: number | undefined) => (n === undefined ? null : { number: n })

/**
 * The tagged people and roles of an answer, at most `TAGGED_MAX` of each (a comment can tag thousands). `truncated: true` is
 * present only when something was cut.
 */
export function taggedOut(tagged: { users: readonly string[]; roles: readonly string[] }): {
  users: string[]
  roles: string[]
  truncated?: true
} {
  const users = tagged.users.slice(0, TAGGED_MAX)
  const roles = tagged.roles.slice(0, TAGGED_MAX)
  const cut = users.length < tagged.users.length || roles.length < tagged.roles.length
  return cut ? { users, roles, truncated: true } : { users, roles }
}

/** `PATCH /api/v1/cards/{n}`: only the content fields sent change, merged under the project lock over the version the agent read. */
export async function editCardOp(tx: WriteTx, agent: AgentContext, number: number, b: EditCardBody): Promise<WriteOutcome> {
  const partial: Record<string, unknown> = {}
  for (const f of CONTENT_FIELDS) {
    const v = b[f]
    if (v !== undefined) partial[f] = f === 'priority' && v === null ? '' : v
  }
  partial.confirmReturn = b.confirmReturn
  const r = await patchCard(tx, agent.actor, agent.slug, number, b.baseVersion, partial)
  if (!r.ok) return refused('edit-card', r, number)
  return { status: 200, body: { card: contentOut(r.value), entry: entryOut(r.value.entry) }, cardNumber: number, entryNumber: r.value.entry ?? null }
}

/** `PUT /api/v1/cards/{n}/links` */
export async function setLinksOp(tx: WriteTx, agent: AgentContext, number: number, b: LinksBody): Promise<WriteOutcome> {
  const r = await setCardLinks(tx, agent.actor, agent.slug, number, b.baseVersion, {
    branch: b.branch,
    prUrl: b.prUrl,
    stagingUrl: b.stagingUrl,
    commitSha: b.commitSha,
  })
  if (!r.ok) return refused('set-links', r, number)
  return { status: 200, body: { card: cardOut(r.value), entry: entryOut(r.value.entry) }, cardNumber: number, entryNumber: r.value.entry ?? null }
}

/** `POST /api/v1/cards/{n}/criteria` */
export async function addCriterionOp(tx: WriteTx, agent: AgentContext, number: number, b: CriterionBody): Promise<WriteOutcome> {
  const r = await addCriterion(tx, agent.actor, agent.slug, number, b.baseVersion, { text: b.text, confirmReturn: b.confirmReturn })
  if (!r.ok) return refused('add-criterion', r, number)
  return {
    status: 201,
    body: { card: contentOut(r.value), criterion: { number: r.value.criterionNumber }, entry: entryOut(r.value.entry) },
    cardNumber: number,
    entryNumber: r.value.entry ?? null,
  }
}

/** `PATCH /api/v1/cards/{n}/criteria/{k}` */
export async function editCriterionOp(tx: WriteTx, agent: AgentContext, number: number, criterion: number, b: CriterionBody): Promise<WriteOutcome> {
  const r = await editCriterion(tx, agent.actor, agent.slug, number, b.baseVersion, criterion, { text: b.text, confirmReturn: b.confirmReturn })
  if (!r.ok) return refused('edit-criterion', r, number)
  return {
    status: 200,
    body: { card: contentOut(r.value), criterion: { number: r.value.criterionNumber }, entry: entryOut(r.value.entry) },
    cardNumber: number,
    entryNumber: r.value.entry ?? null,
  }
}

/** `DELETE /api/v1/cards/{n}/criteria/{k}` (its JSON body carries the version). */
export async function removeCriterionOp(tx: WriteTx, agent: AgentContext, number: number, criterion: number, b: RemoveCriterionBody): Promise<WriteOutcome> {
  const r = await removeCriterion(tx, agent.actor, agent.slug, number, b.baseVersion, criterion, { confirmReturn: b.confirmReturn })
  if (!r.ok) return refused('remove-criterion', r, number)
  return {
    status: 200,
    body: { card: contentOut(r.value), criterion: { number: r.value.criterionNumber }, entry: entryOut(r.value.entry) },
    cardNumber: number,
    entryNumber: r.value.entry ?? null,
  }
}

/** `POST /api/v1/cards/{n}/move`: no version; `from` is the staleness check, as in the browser. */
export async function moveCardOp(tx: WriteTx, agent: AgentContext, number: number, b: MoveBody): Promise<WriteOutcome> {
  const r = await moveCard(tx, agent.actor, agent.slug, number, {
    from: b.from,
    to: b.to,
    note: b.note,
    verified: b.verified,
    notVerified: b.notVerified,
    changesMade: b.changesMade,
    nextStep: b.nextStep,
  })
  if (!r.ok) return refused('move-card', r, number)
  return { status: 200, body: { card: cardOut(r.value), entry: entryOut(r.value.entry) }, cardNumber: number, entryNumber: r.value.entry ?? null }
}

/** `POST /api/v1/cards/{n}/block` */
export async function blockCardOp(tx: WriteTx, agent: AgentContext, number: number, b: BlockBody): Promise<WriteOutcome> {
  const r = await blockCard(tx, agent.actor, agent.slug, number, { reason: b.reason })
  if (!r.ok) return refused('block-card', r, number)
  return { status: 200, body: { card: cardOut(r.value), entry: entryOut(r.value.entry) }, cardNumber: number, entryNumber: r.value.entry ?? null }
}

// ---------------------------------------------------------------- question and Decision writes (task A7b2)

/** `POST /api/v1/cards/{n}/questions`: the addressee is named by handle or role key and looked up under the project lock. */
export async function askQuestionOp(tx: WriteTx, agent: AgentContext, number: number, b: QuestionBody): Promise<WriteOutcome> {
  const to = 'user' in b.to ? { kind: 'user' as const, handle: b.to.user } : { kind: 'role' as const, key: b.to.role }
  const r = await askQuestionTo(tx, agent.actor, agent.slug, number, { body: b.body, blocking: b.blocking, to })
  if (!r.ok) return refused('ask-question', r, number)
  return {
    status: 201,
    body: { entry: { number: r.value.entry }, tagged: taggedOut(r.value.tagged) },
    cardNumber: number,
    entryNumber: r.value.entry,
  }
}

/** `POST /api/v1/cards/{n}/questions/{m}/answer` */
export async function answerQuestionOp(tx: WriteTx, agent: AgentContext, number: number, question: number, b: CommentBody): Promise<WriteOutcome> {
  const r = await answerQuestion(tx, agent.actor, agent.slug, number, { question, body: b.body })
  if (!r.ok) return refused('answer-question', r, number)
  return {
    status: 201,
    body: { entry: { number: r.value.entry }, question: { number: question }, tagged: taggedOut(r.value.tagged) },
    cardNumber: number,
    entryNumber: r.value.entry,
  }
}

/** `POST /api/v1/cards/{n}/questions/{m}/withdraw`: no entry is written, so nothing is logged as one. */
export async function withdrawQuestionOp(tx: WriteTx, agent: AgentContext, number: number, question: number): Promise<WriteOutcome> {
  const r = await withdrawQuestion(tx, agent.actor, agent.slug, number, question)
  if (!r.ok) return refused('withdraw-question', r, number)
  return { status: 200, body: { question: { number: r.value.question } }, cardNumber: number, entryNumber: null }
}

/** `POST /api/v1/cards/{n}/decisions`: the options keep their order (position = index + 1). */
export async function askDecisionOp(tx: WriteTx, agent: AgentContext, number: number, b: DecisionBody): Promise<WriteOutcome> {
  const r = await openDecision(tx, agent.actor, agent.slug, number, {
    context: b.context,
    blocking: b.blocking,
    options: b.options.map((o) => ({ label: o.label, tradeOff: o.tradeOff })),
    recommended: b.recommended,
  })
  if (!r.ok) return refused('ask-decision', r, number)
  return {
    status: 201,
    body: { entry: { number: r.value.entry }, tagged: taggedOut(r.value.tagged) },
    cardNumber: number,
    entryNumber: r.value.entry,
  }
}

/** `POST /api/v1/cards/{n}/decisions/{m}/withdraw` */
export async function withdrawDecisionOp(tx: WriteTx, agent: AgentContext, number: number, decision: number): Promise<WriteOutcome> {
  const r = await withdrawDecision(tx, agent.actor, agent.slug, number, decision)
  if (!r.ok) return refused('withdraw-decision', r, number)
  return { status: 200, body: { decision: { number: r.value.decision } }, cardNumber: number, entryNumber: null }
}

// ---------------------------------------------------------------- the inbox write (task A8b)

/**
 * `POST /api/v1/inbox/{n}/{m}/dismiss`: closes the token's member's own item about entry `m` of card `n`. No entry is written, so
 * nothing is logged as one. Every miss is the data layer's one `not-found`.
 */
export async function dismissOp(tx: WriteTx, agent: AgentContext, number: number, entry: number): Promise<WriteOutcome> {
  const r = await dismissNotification(tx, agent.actor, agent.slug, number, entry)
  if (!r.ok) return refused('dismiss-notification', r, number)
  return {
    status: 200,
    body: { item: { card: r.value.card, entry: r.value.entry }, changed: r.value.changed, closedHow: r.value.closedHow },
    cardNumber: number,
    entryNumber: null,
  }
}

/** `POST /api/v1/cards/{n}/unblock` */
export async function unblockCardOp(tx: WriteTx, agent: AgentContext, number: number): Promise<WriteOutcome> {
  const r = await unblockCard(tx, agent.actor, agent.slug, number)
  if (!r.ok) return refused('unblock-card', r, number)
  return { status: 200, body: { card: cardOut(r.value), entry: entryOut(r.value.entry) }, cardNumber: number, entryNumber: r.value.entry ?? null }
}
