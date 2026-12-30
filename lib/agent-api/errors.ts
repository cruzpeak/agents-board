import type { Refusal } from '@/lib/cards/data'
import { CHECKLIST_LABELS, type ChecklistKey } from '@/lib/cards/checklist'
import { moveRule } from '@/lib/cards/workflow'
import type { ThreadRefusal } from '@/lib/threads/data'
import { errorBody, errorResponse, unauthorizedResponse, unavailableResponse } from '@/lib/agent-auth/responses'
import { OPEN_LIST_MAX } from './limits'

// The REST API's errors (specs/features/agents.md, "Errors"): one status for every refusal reason the data layer can give and for every
// failure at the edge, one message for an agent (never the browser's text: no "Reload the page", no "Tick the box"), and an
// explicit pick of the details each reason may carry. Pure: no database and no `server-only`, so it is unit tested. The data types
// are imported as types only.

/** What a data function refuses with, as far as a read or a write through the API can see it. */
export type ApiRefusal =
  | Refusal
  | ThreadRefusal
  /** `not-found` and `invalid` as the thread's and the card list's reads give them (`fields` is the data layer's own list). */
  | { ok: false; reason: 'not-found' | 'invalid'; fields?: Record<string, string | undefined> }

/** The failures that happen at the edge, before or besides the data layer. */
export type EdgeCode =
  | 'unauthorized'
  | 'unavailable'
  | 'internal'
  | 'unknown-path'
  | 'bad-json'
  | 'too-large'
  | 'unsupported-media-type'
  /** The body of a write did not arrive within the deadline. */
  | 'request-timeout'
  /** An Idempotency-Key that was already used for a different request. */
  | 'idempotency-key-reused'
  /** More writes with this token than the limit allows; always carries `Retry-After`. */
  | 'rate-limited'
  /** A request to `/api/mcp` that carries an `Origin` header: a web page, which no legitimate caller of the MCP server is (decision 63). */
  | 'forbidden-origin'

export type ApiReason = ApiRefusal['reason'] | EdgeCode

/**
 * The status of every reason: 400 for a request that is malformed or breaks an input rule, 403 for what this agent may never do,
 * 404 for what does not exist for this token, 409 when the state moved under the client, 422 when a board rule refuses a request
 * that is well formed. A `Record`, so adding a reason to the data layer without a status here fails the type check.
 */
export const STATUS: Record<ApiReason, number> = {
  unauthorized: 401,
  unavailable: 503,
  internal: 500,
  'unknown-path': 404,
  'not-found': 404,
  invalid: 400,
  'bad-json': 400,
  'too-large': 413,
  'unsupported-media-type': 415,
  'request-timeout': 408,
  'idempotency-key-reused': 422,
  'rate-limited': 429,
  'forbidden-origin': 403,
  forbidden: 403,
  'not-approver': 403,
  stale: 409,
  'stage-changed': 409,
  'already-closed': 409,
  'already-removed': 409,
  archived: 422,
  'needs-confirmation': 422,
  'handoff-incomplete': 422,
  'blocking-open': 422,
  'not-ready': 422,
  'refining-full': 422,
  'not-allowed': 422,
  'no-stage': 422,
  'bad-addressee': 422,
  'not-a-question': 422,
  'not-a-decision': 422,
  'no-approver-role': 422,
  'nothing-to-remove': 422,
}

/**
 * What an answer may depend on. The first four are the reads of task A6; `create-card` and `post-comment` are the writes of
 * task A7a; the rest are the card writes (A7b1) and the question and Decision writes (A7b2), each with its route.
 */
export type Operation =
  | 'me'
  | 'list-cards'
  | 'get-card'
  | 'list-entries'
  | 'create-card'
  | 'post-comment'
  // Task A7b1: the card writes.
  | 'edit-card'
  | 'set-links'
  | 'add-criterion'
  | 'edit-criterion'
  | 'remove-criterion'
  | 'move-card'
  | 'block-card'
  | 'unblock-card'
  // Task A7b2: the question and Decision writes.
  | 'ask-question'
  | 'answer-question'
  | 'withdraw-question'
  | 'ask-decision'
  | 'withdraw-decision'
  // Task A8b: the inbox read and its one write.
  | 'inbox'
  | 'dismiss-notification'
  // Task A8d: the rest of a card's criteria.
  | 'list-criteria'

const FORBIDDEN_MESSAGES: Partial<Record<Operation, string>> = {
  'answer-question': 'Only the member or role the question is addressed to, or the owner, can answer it.',
  'withdraw-question': 'Only whoever asked this question, or the owner, can withdraw it.',
  'withdraw-decision': 'Only whoever asked this Decision, or the owner, can withdraw it.',
}

const mark = (n: number) => `m${n}`

/** The operations whose 404 can also mean an unknown criterion (one message for both: nothing says which of the two was wrong). */
const CRITERION_OPS: ReadonlySet<Operation> = new Set(['add-criterion', 'edit-criterion', 'remove-criterion'])
/** The operations on one card of the token's project: their 404 is "no such card". */
const CARD_NOT_FOUND_OPS: ReadonlySet<Operation> = new Set([
  'get-card',
  'list-entries',
  'list-criteria',
  'post-comment',
  'edit-card',
  'set-links',
  'move-card',
  'block-card',
  'unblock-card',
  'ask-question',
  'answer-question',
  'withdraw-question',
  'ask-decision',
  'withdraw-decision',
])

/** The open blocking items an answer lists, the lowest numbers first, at most `OPEN_LIST_MAX`. */
const openListed = (open: readonly { number: number; kind: string }[]) =>
  [...open].sort((a, b) => a.number - b.number).slice(0, OPEN_LIST_MAX)

/** The agent-facing message of a refusal. Says what to do through the API, never what to click. */
export function messageFor(op: Operation, refusal: ApiRefusal): string {
  switch (refusal.reason) {
    case 'not-found':
      // One message for every miss on a dismiss: another member's item, another project's card, an item hidden by an archived card
      // or a lost role, one that does not exist, a malformed number. Nothing says which.
      if (op === 'dismiss-notification') return 'There is no such item in your inbox.'
      if (CRITERION_OPS.has(op)) return 'There is no such card in this project, or no such criterion on it.'
      return CARD_NOT_FOUND_OPS.has(op) ? 'There is no such card in this project.' : 'This project is not available to this token.'
    case 'invalid':
      return 'Some values are not valid. See fields.'
    case 'forbidden':
      return FORBIDDEN_MESSAGES[op] ?? 'This agent may not do this. The owner can.'
    case 'not-approver':
      return 'Only a person with the Approver role can approve, send back or pick an option. An agent never can.'
    case 'stale':
      return 'The card changed since the version you sent. Read it again and send its current version.'
    case 'stage-changed':
      return `The card is no longer in the stage you sent. It is now in ${refusal.currentName}.`
    case 'already-closed': {
      const what = refusal.what === 'decision' ? 'Decision' : 'question'
      const how = refusal.how === 'answered' ? 'answered' : refusal.how === 'withdrawn' ? 'withdrawn' : refusal.how === 'picked' ? 'decided' : null
      if (how === null) return `That ${what} is already closed.`
      return `That ${what} was already ${how}.`
    }
    case 'already-removed':
      return 'The text of that entry was already removed.'
    case 'archived':
      return 'This card is archived, so nothing can be written on it.'
    case 'needs-confirmation':
      return 'This card is approved. This change sends it back to Refining and removes the approval. Send it again with confirmReturn set to true to do that.'
    case 'handoff-incomplete':
      return `An agent's move needs a handoff with note (a summary), verified, notVerified and nextStep. Missing: ${refusal.missing.join(', ')}.`
    case 'blocking-open': {
      const shown = openListed(refusal.open).map((o) => mark(o.number)).join(', ')
      const more = refusal.open.length > OPEN_LIST_MAX ? ` and ${refusal.open.length - OPEN_LIST_MAX} more` : ''
      return `The card has open blocking items (${shown}${more}). Answer, withdraw or resolve them before moving it forward.`
    }
    case 'not-ready':
      return `The card is not ready for approval. Missing: ${refusal.missing.map((k) => CHECKLIST_LABELS[k as ChecklistKey] ?? k).join(', ')}.`
    case 'refining-full':
      return `Refining holds ${refusal.count} cards and its limit is ${refusal.limit}. Move one on or back first.`
    case 'not-allowed': {
      if (refusal.action === 'approve') return 'Only a card that is awaiting approval can be approved.'
      if (refusal.action === 'send_back') return 'Only a card that is awaiting approval can be sent back.'
      const base = `A card can't be moved from ${refusal.fromName} to ${refusal.toName}.`
      const rule = moveRule(refusal.from, refusal.to)
      if (rule?.kind !== 'refused') return base
      if (rule.why === 'ready-by-approval') return `${base} A card reaches Ready only by being approved.`
      if (rule.why === 'awaiting-from-refining') return `${base} A card can be sent for approval only from Refining.`
      return base
    }
    case 'no-stage':
      return 'This project lacks the stage this needs, so nothing was changed.'
    case 'bad-addressee':
      return 'That member or role is not part of this project, or is not active.'
    case 'not-a-question':
      return 'That entry is not a question of this card.'
    case 'not-a-decision':
      return 'That entry is not a Decision of this card.'
    case 'no-approver-role':
      return "This project has no Approver role, so a Decision can't be asked."
    case 'nothing-to-remove':
      return 'That entry has no text to remove.'
  }
}

/**
 * The details a refusal carries into the body: an explicit pick per reason, never the refusal itself, so a field added to a
 * refusal later (or an id put there by mistake) never reaches an agent.
 */
export function detailsOf(refusal: ApiRefusal): Record<string, unknown> {
  switch (refusal.reason) {
    case 'invalid': {
      const fields: Record<string, string> = {}
      for (const [name, message] of Object.entries(refusal.fields ?? {})) if (typeof message === 'string') fields[name] = message
      return { fields }
    }
    case 'stale':
      return { currentVersion: refusal.currentVersion }
    case 'stage-changed':
      return { from: refusal.from, fromName: refusal.fromName, current: refusal.current, currentName: refusal.currentName }
    case 'already-closed':
      return { what: refusal.what, how: refusal.how }
    case 'handoff-incomplete':
      return { missing: [...refusal.missing] }
    case 'blocking-open':
      return {
        open: openListed(refusal.open).map((o) => ({ number: o.number, kind: o.kind })),
        openCount: refusal.open.length,
        ...(refusal.action ? { action: refusal.action } : {}),
      }
    case 'not-ready':
      return { missing: [...refusal.missing] }
    case 'refining-full':
      return { limit: refusal.limit, count: refusal.count }
    case 'not-allowed':
      return {
        from: refusal.from,
        to: refusal.to,
        fromName: refusal.fromName,
        toName: refusal.toName,
        ...(refusal.action ? { action: refusal.action } : {}),
      }
    default:
      return {}
  }
}

/** The answer for a data refusal: its status, its message for this operation and its picked details. */
export function refusalResponse(op: Operation, refusal: ApiRefusal): Response {
  return errorResponse(STATUS[refusal.reason], refusal.reason, messageFor(op, refusal), detailsOf(refusal))
}

/** The same answer as data, for a write to store with its key (status and JSON body). */
export function refusalOutcome(op: Operation, refusal: ApiRefusal): { status: number; body: Record<string, unknown> } {
  return {
    status: STATUS[refusal.reason],
    body: JSON.parse(errorBody(refusal.reason, messageFor(op, refusal), detailsOf(refusal))) as Record<string, unknown>,
  }
}

const EDGE_MESSAGES = {
  internal: 'Something went wrong on the board. Nothing was changed. Try again; tell the owner if it keeps happening.',
  'unknown-path': 'This API has no such path.',
  'bad-json': 'The body is not a JSON object.',
  'too-large': 'The request body is larger than 64 KB.',
  'unsupported-media-type': 'Send the body as JSON with Content-Type: application/json.',
  'request-timeout': 'The request body did not arrive in time. Send it again with the same Idempotency-Key.',
  'idempotency-key-reused':
    'This Idempotency-Key was already used, within the last 24 hours, for a different request. Send a new key for a new request.',
  'rate-limited': 'Too many writes with this token. Wait as Retry-After says, then try again.',
  'forbidden-origin': 'This endpoint does not take requests from a web page.',
} as const

/**
 * The answer for a failure at the edge. `invalid` (a query parameter or a body field that is not valid) goes through
 * `invalidResponse`. `rate-limited` must carry `retryAfter` (seconds): leaving it out is a programming error and throws.
 */
export function edgeResponse(code: EdgeCode, extra: { retryAfter?: number } = {}): Response {
  if (code === 'unauthorized') return unauthorizedResponse()
  if (code === 'unavailable') return unavailableResponse()
  const headers: Record<string, string> = {}
  if (code === 'rate-limited') {
    if (extra.retryAfter === undefined || !Number.isFinite(extra.retryAfter)) throw new Error('rate-limited needs retryAfter')
    headers['Retry-After'] = String(Math.max(1, Math.ceil(extra.retryAfter)))
  }
  return errorResponse(STATUS[code], code, EDGE_MESSAGES[code], {}, headers)
}

/** 400 `invalid` for a request that breaks an input rule at the edge (a query parameter, a header, a body field), with the fields found. */
export function invalidResponse(fields: Record<string, string>): Response {
  return errorResponse(STATUS.invalid, 'invalid', 'Some values are not valid. See fields.', { fields })
}

// SQLSTATE class 08 (connection exception), class 53 (insufficient resources) and 57P01 to 57P03 (shutdown), and the network
// errors the driver and Node give when the database cannot be reached.
const NETWORK_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'ENOTFOUND',
  'EAI_AGAIN',
  'CONNECT_TIMEOUT',
  'CONNECTION_CLOSED',
  'CONNECTION_ENDED',
  'CONNECTION_DESTROYED',
])
const SHUTDOWN_CODES = new Set(['57P01', '57P02', '57P03'])

/**
 * 503 when a thrown error says the database could not be reached (the driver's `code`, found as `describeDbError` finds it, by
 * walking `.cause` up to five levels), so a retry will probably work; 500 for anything else (a bug, a rule of the database),
 * which a retry will not fix.
 */
export function failureStatus(error: unknown): 500 | 503 {
  let root: unknown = error
  for (let i = 0; i < 5; i++) {
    const cause = (root as { cause?: unknown } | null)?.cause
    if (typeof cause !== 'object' || cause === null) break
    root = cause
  }
  const code = typeof root === 'object' && root !== null ? (root as { code?: unknown }).code : undefined
  if (typeof code !== 'string') return 500
  if (/^(08|53)[0-9A-Z]{3}$/.test(code) || SHUTDOWN_CODES.has(code) || NETWORK_CODES.has(code)) return 503
  return 500
}
