import 'server-only'
import { meResponse } from '@/lib/agent-auth/me'
import { NO_STORE_HEADERS } from '@/lib/agent-auth/responses'
import type { AgentContext } from '@/lib/agent-auth/authenticate'
import {
  parseAnswerBody,
  parseBlockBody,
  parseCommentBody,
  parseCreateCardBody,
  parseCriterionBody,
  parseDecisionBody,
  parseEditCardBody,
  parseEmptyBody,
  parseLinksBody,
  parseMoveBody,
  parseQuestionBody,
  parseRemoveCriterionBody,
  type Parsed,
} from './bodies'
import { INBOX_PAGE_DEFAULT } from '@/lib/notifications/limits'
import { decodeCardsCursor, decodeCriteriaCursor, decodeCursor } from './cursor'
import { edgeResponse, invalidResponse, refusalResponse, type Operation } from './errors'
import { planRead, readOp, type Op } from './frame'
import { READ_PAGE_DEFAULT } from './read-limits'
import { QUERY, parseCardNumber, parseQuery } from './input'
import {
  addCriterionOp,
  answerQuestionOp,
  askDecisionOp,
  askQuestionOp,
  blockCardOp,
  createCardOp,
  dismissOp,
  editCardOp,
  editCriterionOp,
  getCardOp,
  inboxOp,
  listCardsOp,
  listCriteriaOp,
  listEntriesOp,
  moveCardOp,
  postCommentOp,
  removeCriterionOp,
  setLinksOp,
  unblockCardOp,
  withdrawDecisionOp,
  withdrawQuestionOp,
  type OpResult,
} from './ops'
import { planWrite, writeOp, type WriteOperation, type WriteOutcome, type WriteTx } from './write-frame'

// The REST adapters: each parses the query and the path number (before any read), calls its operation and answers the data with
// `no-store` or the refusal's answer. Nothing else: no rule, no project name (the token's project is the only scope).

const json = (body: unknown) => Response.json(body, { headers: NO_STORE_HEADERS })

function answer<T>(op: Operation, result: OpResult<T>): Response {
  return result.ok ? json(result.value) : refusalResponse(op, result.refusal)
}

const notFound = (op: Operation) => refusalResponse(op, { ok: false, reason: 'not-found' })

// Every read below is made by `readOp` (frame.ts). Its first part checks the query and the path number and reaches no database (a
// refusal costs no statement); the read it returns runs inside a read-only transaction with a statement timeout, and takes the
// transaction as its only database.

const AFTER_REFUSED = { after: 'Give the next value of an earlier answer, unchanged.' }

/** `GET /api/v1/me`: who the token is (`lib/agent-auth/me.ts`), after the query check. */
export const meGet = readOp<Record<string, never>>((agent, request) => {
  const query = parseQuery(new URL(request.url).searchParams, QUERY.me)
  if (!query.ok) return invalidResponse(query.fields)
  return planRead((tx) => meResponse(tx, agent, request.headers.get('authorization')))
})

/** `GET /api/v1/cards?stage=&waiting=me&limit=&after=` */
export const cardsGet = readOp<Record<string, never>>((agent, request) => {
  const query = parseQuery(new URL(request.url).searchParams, QUERY.cards)
  if (!query.ok) return invalidResponse(query.fields)
  const { stage, waiting } = query.values
  // `parseQuery` only lets a cursor through that decodes, so null here is a programming error; answer it as the same 400.
  const after = query.values.after === undefined ? undefined : decodeCardsCursor(query.values.after)
  if (after === null) return invalidResponse(AFTER_REFUSED)
  const limit = query.values.limit === undefined ? READ_PAGE_DEFAULT : Number(query.values.limit)
  return planRead(async (tx) => answer('list-cards', await listCardsOp(tx, agent, { stage, waiting: waiting === 'me' ? 'me' : undefined, after, limit })))
})

/** `GET /api/v1/cards/{n}` */
export const cardGet = readOp<{ number: string }>((agent, request, params) => {
  const query = parseQuery(new URL(request.url).searchParams, QUERY.card)
  if (!query.ok) return invalidResponse(query.fields)
  const number = parseCardNumber(params.number)
  if (number === null) return notFound('get-card')
  return planRead(async (tx) => answer('get-card', await getCardOp(tx, agent, { number })))
})

/** `GET /api/v1/cards/{n}/criteria?after=&limit=` (task A8d): the criteria the card read did not hold. */
export const criteriaGet = readOp<{ number: string }>((agent, request, params) => {
  const query = parseQuery(new URL(request.url).searchParams, QUERY.criteria)
  if (!query.ok) return invalidResponse(query.fields)
  const number = parseCardNumber(params.number)
  if (number === null) return notFound('list-criteria')
  const after = query.values.after === undefined ? undefined : decodeCriteriaCursor(query.values.after)
  if (after === null) return invalidResponse(AFTER_REFUSED)
  const limit = query.values.limit === undefined ? READ_PAGE_DEFAULT : Number(query.values.limit)
  return planRead(async (tx) => answer('list-criteria', await listCriteriaOp(tx, agent, { number, after, limit })))
})

/** `GET /api/v1/cards/{n}/entries?since=&limit=` */
export const entriesGet = readOp<{ number: string }>((agent, request, params) => {
  const query = parseQuery(new URL(request.url).searchParams, QUERY.entries)
  if (!query.ok) return invalidResponse(query.fields)
  const number = parseCardNumber(params.number)
  if (number === null) return notFound('list-entries')
  const since = query.values.since === undefined ? 0 : Number(query.values.since)
  const limit = query.values.limit === undefined ? READ_PAGE_DEFAULT : Number(query.values.limit)
  return planRead(async (tx) => answer('list-entries', await listEntriesOp(tx, agent, { number, since, limit })))
})

/** `GET /api/v1/inbox?after=&limit=` (task A8b): the cursor is decoded and checked here, before the data function sees it. */
export const inboxGet = readOp<Record<string, never>>((agent, request) => {
  const query = parseQuery(new URL(request.url).searchParams, QUERY.inbox)
  if (!query.ok) return invalidResponse(query.fields)
  const after = query.values.after === undefined ? undefined : decodeCursor(query.values.after)
  if (after === null) return invalidResponse(AFTER_REFUSED)
  const limit = query.values.limit === undefined ? INBOX_PAGE_DEFAULT : Number(query.values.limit)
  return planRead(async (tx) => answer('inbox', await inboxOp(tx, agent, { after, limit })))
})

/** `POST /api/v1/cards` (task A7a): the query check, then the write frame. */
export const cardsPost = writeOp<Record<string, never>>((agent, request) => {
  const query = parseQuery(new URL(request.url).searchParams, QUERY.write)
  if (!query.ok) return invalidResponse(query.fields)
  return planWrite({
    op: 'create-card',
    via: 'rest',
    card: null,
    parse: parseCreateCardBody,
    run: (tx, body) => createCardOp(tx, agent, body),
  })
})

/** `POST /api/v1/cards/{n}/messages` (task A7a): the query and the number are checked before the body is read. */
export const messagesPost = writeOp<{ number: string }>((agent, request, params) => {
  const query = parseQuery(new URL(request.url).searchParams, QUERY.write)
  if (!query.ok) return invalidResponse(query.fields)
  const number = parseCardNumber(params.number)
  if (number === null) return notFound('post-comment')
  return planWrite({
    op: 'post-comment',
    via: 'rest',
    card: number,
    parse: parseCommentBody,
    run: (tx, body) => postCommentOp(tx, agent, number, body),
  })
})

// ---------------------------------------------------------------- card writes (task A7b1)

/** A write on `/cards/{n}`: the query and `{n}` are checked before the body is read; then the frame. */
function cardWrite<B>(
  op: WriteOperation,
  parse: (raw: Record<string, unknown>) => Parsed<B>,
  run: (tx: WriteTx, agent: AgentContext, number: number, body: B) => Promise<WriteOutcome>,
) {
  return writeOp<{ number: string }>((agent, request, params) => {
    const query = parseQuery(new URL(request.url).searchParams, QUERY.write)
    if (!query.ok) return invalidResponse(query.fields)
    const number = parseCardNumber(params.number)
    if (number === null) return notFound(op)
    return planWrite({ op, via: 'rest', card: number, parse, run: (tx, body) => run(tx, agent, number, body) })
  })
}

/** `PATCH /api/v1/cards/{n}` */
export const cardPatch = cardWrite('edit-card', parseEditCardBody, editCardOp)
/** `PUT /api/v1/cards/{n}/links` */
export const linksPut = cardWrite('set-links', parseLinksBody, setLinksOp)
/** `POST /api/v1/cards/{n}/criteria` */
export const criteriaPost = cardWrite('add-criterion', parseCriterionBody, addCriterionOp)
/** `POST /api/v1/cards/{n}/move` */
export const movePost = cardWrite('move-card', parseMoveBody, moveCardOp)
/** `POST /api/v1/cards/{n}/block` */
export const blockPost = cardWrite('block-card', parseBlockBody, blockCardOp)
/** `POST /api/v1/cards/{n}/unblock`: the body is exactly `{}`. */
export const unblockPost = cardWrite('unblock-card', parseEmptyBody, (tx, agent, number) => unblockCardOp(tx, agent, number))

/** A write on `/cards/{n}/criteria/{k}`: `{n}`, then `{k}`, both before the body; a malformed `{k}` is the criterion's 404. */
function criterionWrite<B>(
  op: WriteOperation,
  parse: (raw: Record<string, unknown>) => Parsed<B>,
  run: (tx: WriteTx, agent: AgentContext, number: number, criterion: number, body: B) => Promise<WriteOutcome>,
) {
  return writeOp<{ number: string; criterion: string }>((agent, request, params) => {
    const query = parseQuery(new URL(request.url).searchParams, QUERY.write)
    if (!query.ok) return invalidResponse(query.fields)
    const number = parseCardNumber(params.number)
    if (number === null) return notFound(op)
    const criterion = parseCardNumber(params.criterion)
    if (criterion === null) return notFound(op)
    return planWrite({ op, via: 'rest', card: number, criterion, parse, run: (tx, body) => run(tx, agent, number, criterion, body) })
  })
}

/** `PATCH /api/v1/cards/{n}/criteria/{k}` */
export const criterionPatch = criterionWrite('edit-criterion', parseCriterionBody, editCriterionOp)
/** `DELETE /api/v1/cards/{n}/criteria/{k}`: a JSON body is required (`baseVersion`), like every write. */
export const criterionDelete = criterionWrite('remove-criterion', parseRemoveCriterionBody, removeCriterionOp)

// ---------------------------------------------------------------- question and Decision writes (task A7b2)

/** `POST /api/v1/cards/{n}/questions` */
export const questionsPost = cardWrite('ask-question', parseQuestionBody, askQuestionOp)
/** `POST /api/v1/cards/{n}/decisions` */
export const decisionsPost = cardWrite('ask-decision', parseDecisionBody, askDecisionOp)

/**
 * A write on `/cards/{n}/questions/{m}/...` or `/cards/{n}/decisions/{m}/...`: `{n}`, then `{m}`, both before the body. A malformed
 * `{m}` answers what the data layer answers for a number that is not that kind of entry (422 `not-a-question` or `not-a-decision`),
 * with the same bytes, and is not logged.
 */
function entryWrite<B>(
  op: WriteOperation,
  notA: 'not-a-question' | 'not-a-decision',
  parse: (raw: Record<string, unknown>) => Parsed<B>,
  run: (tx: WriteTx, agent: AgentContext, number: number, entry: number, body: B) => Promise<WriteOutcome>,
) {
  return writeOp<{ number: string; entry: string }>((agent, request, params) => {
    const query = parseQuery(new URL(request.url).searchParams, QUERY.write)
    if (!query.ok) return invalidResponse(query.fields)
    const number = parseCardNumber(params.number)
    if (number === null) return notFound(op)
    const entry = parseCardNumber(params.entry)
    if (entry === null) return refusalResponse(op, { ok: false, reason: notA })
    return planWrite({ op, via: 'rest', card: number, entry, parse, run: (tx, body) => run(tx, agent, number, entry, body) })
  })
}

/** `POST /api/v1/cards/{n}/questions/{m}/answer` */
export const answerPost = entryWrite('answer-question', 'not-a-question', parseAnswerBody, answerQuestionOp)
/** `POST /api/v1/cards/{n}/questions/{m}/withdraw`: the body is exactly `{}`. */
export const questionWithdrawPost = entryWrite('withdraw-question', 'not-a-question', parseEmptyBody, (tx, agent, number, entry) =>
  withdrawQuestionOp(tx, agent, number, entry),
)
/** `POST /api/v1/cards/{n}/decisions/{m}/withdraw`: the body is exactly `{}`. */
export const decisionWithdrawPost = entryWrite('withdraw-decision', 'not-a-decision', parseEmptyBody, (tx, agent, number, entry) =>
  withdrawDecisionOp(tx, agent, number, entry),
)

// ---------------------------------------------------------------- the inbox write (task A8b)

/**
 * `POST /api/v1/inbox/{n}/{m}/dismiss`: `{n}`, then `{m}`, both before the body. A malformed one answers the same 404, with the same
 * bytes, as an item that does not exist, and is not logged. The body is exactly `{}`.
 */
export const dismissPost = writeOp<{ number: string; entry: string }>((agent, request, params) => {
  const query = parseQuery(new URL(request.url).searchParams, QUERY.write)
  if (!query.ok) return invalidResponse(query.fields)
  const number = parseCardNumber(params.number)
  if (number === null) return notFound('dismiss-notification')
  const entry = parseCardNumber(params.entry)
  if (entry === null) return notFound('dismiss-notification')
  return planWrite({
    op: 'dismiss-notification',
    via: 'rest',
    card: number,
    entry,
    parse: parseEmptyBody,
    run: (tx) => dismissOp(tx, agent, number, entry),
  })
})

/** Any path under `/api/v1/` no route serves, for any method: 404. Never reads the body. */
export const unknownPath: Op<{ path: string[] }> = async () => edgeResponse('unknown-path')
