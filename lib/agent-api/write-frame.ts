import 'server-only'
import { sql } from 'drizzle-orm'
import type { AgentContext } from '@/lib/agent-auth/authenticate'
import { NO_STORE_HEADERS } from '@/lib/agent-auth/responses'
import type { Db, Tx } from '@/lib/db/types'
import { readJsonBody } from './body'
import type { Parsed } from './bodies'
import { expireKeys, findCall, isDbTimeout, isKeyRace, lockForWrite, rateWindow, recordCall, type PriorCall } from './calls'
import { edgeResponse, invalidResponse, type EdgeCode, type Operation } from './errors'
import { agentRoute, type Op } from './frame'
import { KEY_MESSAGE, parseIdempotencyKey, requestHash } from './idempotency'
import { ANSWER_MAX_BYTES, BODY_READ_MS, WRITE_IDLE_IN_TRANSACTION_MS, WRITE_LOCK_TIMEOUT_MS, WRITE_STATEMENT_TIMEOUT_MS } from './limits'

// The frame of every REST write (specs/features/agents.md, "Writes" and "The call log and the lock order"). The order of a write request:
//   1. authenticate (`withAgent`); 2. the declared body size; 3. the query and the path numbers (in the handler, before this);
//   4. the Idempotency-Key header (400); 5. the body (415, 413, 408, 400); 6. the rate pre-check outside the transaction (429);
//   7. ONE transaction: re-check (401), key lookup (replay, or 422), exact rate limit (429), the data function, the log row.
// Steps 1 to 6 write nothing and are not logged. A thrown error rolls the transaction back (no write, no row) and is answered by
// the frame of `frame.ts` as 500 or 503, so a retry with the same key runs again.

/** What a write's data function gave, as the answer to store and send. Numbers and codes only, never request text. */
export type WriteOutcome = {
  status: number
  body: Record<string, unknown>
  cardNumber: number | null
  entryNumber: number | null
}

declare const writeTxBrand: unique symbol

/**
 * The database handle of a write's data function. Only `writeTx` makes one (after the re-check, the key lookup and the rate count),
 * so an operation that asks for a `WriteTx` cannot be called with the plain client or a transaction of its own: the type check
 * fails. (A cast defeats a brand; `tests/agent-routes.test.ts` therefore also requires every write route to be a `writeRoute`.)
 */
export type WriteTx = Tx & { readonly [writeTxBrand]: true }

export type WriteOperation = Extract<
  Operation,
  | 'create-card'
  | 'post-comment'
  | 'edit-card'
  | 'set-links'
  | 'add-criterion'
  | 'edit-criterion'
  | 'remove-criterion'
  | 'move-card'
  | 'block-card'
  | 'unblock-card'
  | 'ask-question'
  | 'answer-question'
  | 'withdraw-question'
  | 'ask-decision'
  | 'withdraw-decision'
  | 'dismiss-notification'
>

export type WriteSpec<B> = {
  op: WriteOperation
  /** `rest` for the REST API, `mcp` for an MCP write tool (`mcp/write-tools.ts`). Stored in the call log. */
  via: 'rest' | 'mcp'
  /** The card number of the path, null for a write that has none. */
  card: number | null
  /** The second number of the path: a criterion's `{k}` or an entry's `{m}`. Both go into the request hash. */
  criterion?: number
  entry?: number
  parse: (raw: Record<string, unknown>) => Parsed<B>
  /** Runs the data function with the write transaction as its database (Drizzle makes its own transaction a SAVEPOINT). */
  run: (tx: WriteTx, body: B) => Promise<WriteOutcome>
}

/** What a write handler's own checks (the query, the path number) answer: a refusal, or the write to run through the frame. */
export type WritePlan = Response | { readonly go: (db: Db, agent: AgentContext, request: Request) => Promise<Response> }

/** Makes the plan of a write from its spec. The only thing a plan can do with the database is hand it to `handleWrite`. */
export function planWrite<B>(spec: WriteSpec<B>): WritePlan {
  return { go: (db, agent, request) => handleWrite(db, agent, request, spec) }
}

/** The adapters `writeOp` made, and the route methods `writeRoute` made. Module-private: nothing outside can add to them. */
const writeOps = new WeakSet<object>()
const writeRoutes = new WeakSet<object>()

/**
 * The adapter of a write: `plan` does the handler's own checks before the body is read, then the frame does everything else
 * (`handleWrite`: the key, the body, the rate limit, the one transaction, the call log). A write has no other way to reach the
 * database.
 */
export function writeOp<P>(plan: (agent: AgentContext, request: Request, params: P) => WritePlan): Op<P> {
  const op: Op<P> = async (db, agent, request, params) => {
    const planned = plan(agent, request, params)
    return planned instanceof Response ? planned : planned.go(db, agent, request)
  }
  writeOps.add(op)
  return op
}

/**
 * The route method of a write: `agentRoute` (authentication first) around an adapter made by `writeOp`. Throws for any other
 * function, so a route cannot be exported as a write unless it goes through the frame. `isWriteRoute` is what
 * `tests/agent-routes.test.ts` asks of every POST, PUT, PATCH and DELETE under `app/api/v1/`.
 */
export function writeRoute<P = Record<string, never>>(name: WriteOperation, op: Op<P>) {
  if (!writeOps.has(op)) throw new Error('a write route needs an adapter made by writeOp')
  const route = agentRoute<P>(name, op)
  writeRoutes.add(route)
  return route
}

/** True for a function made by `writeRoute` in this module instance. */
export function isWriteRoute(value: unknown): boolean {
  return typeof value === 'function' && writeRoutes.has(value)
}

const bytesOf = (body: unknown) => Buffer.byteLength(JSON.stringify(body))

/**
 * The last guard before an answer is stored: the database refuses a stored answer over 16,384 bytes, which would roll a successful
 * write back as a 500 for every retry. Every answer is bounded at its source already (`taggedOut`, `OPEN_LIST_MAX`); this makes
 * sure nothing reaches that check. A body over `ANSWER_MAX_BYTES` loses its details (an error keeps `code` and `message`) or its
 * `tagged` list (a success keeps every number, version and flag). Returns the same object when nothing was cut. Throws when even the
 * trimmed body is over the limit: that is a programming error, not something to store.
 */
export function fitAnswer(body: Record<string, unknown>): Record<string, unknown> {
  if (bytesOf(body) <= ANSWER_MAX_BYTES) return body
  let trimmed: Record<string, unknown>
  const error = body.error as { code?: unknown; message?: unknown } | undefined
  if (typeof error === 'object' && error !== null) trimmed = { error: { code: error.code, message: error.message } }
  else {
    const { tagged: _tagged, ...rest } = body
    trimmed = rest
  }
  if (bytesOf(trimmed) > ANSWER_MAX_BYTES) throw new Error('an answer is too large to store')
  return trimmed
}

/**
 * What a write came to, whichever door it came in by (REST or MCP): the status and JSON body that were sent or stored, whether it
 * is the stored answer of an earlier call with the same key, and, for the failures of the edge (`edge`: the 401 of the re-check, the
 * 429, the 422 of a reused key, the 503 of a timeout), the code that built the body. REST turns it into the same `Response` as ever
 * (`resultResponse`); the MCP adapter into a tool result. No `Response` is ever read back.
 */
export type WriteResult = {
  status: number
  body: Record<string, unknown>
  replayed: boolean
  /** Seconds, for `rate-limited` only (REST's `Retry-After`). */
  retryAfter?: number
  edge?: EdgeCode
}

/** A write whose key and body are checked: what `executeWrite` runs. */
export type PreparedWrite<B> = { spec: WriteSpec<B>; key: string; hash: string; body: B }

/** The result of a failure of the edge, with the body the one place that builds it (`edgeResponse`) gives. */
async function edgeResult(code: EdgeCode, extra: { retryAfter?: number } = {}): Promise<WriteResult> {
  const response = edgeResponse(code, extra)
  const body = (await response.json()) as Record<string, unknown>
  const retryAfter = code === 'rate-limited' ? Number(response.headers.get('Retry-After')) : undefined
  return { status: response.status, body, replayed: false, edge: code, ...(retryAfter === undefined ? {} : { retryAfter }) }
}

const replayOf = (prior: PriorCall): WriteResult => ({ status: prior.status, body: prior.response, replayed: true })

/** The REST answer for a result: the stored or built body, `no-store`, `Idempotent-Replayed` on a replay; an edge failure as `edgeResponse` builds it. */
export function resultResponse(result: WriteResult): Response {
  if (result.edge !== undefined) return edgeResponse(result.edge, result.retryAfter === undefined ? {} : { retryAfter: result.retryAfter })
  return new Response(JSON.stringify(result.body), {
    status: result.status,
    headers: { 'Content-Type': 'application/json', ...NO_STORE_HEADERS, ...(result.replayed ? { 'Idempotent-Replayed': 'true' } : {}) },
  })
}

/**
 * The parse and the hash of a write, shared by REST (`handleWrite`) and the MCP adapter, so the same call hashes the same through
 * either door: `fields` when the body is not valid (answered before anything is read from the database), else the prepared write.
 */
export function prepareWrite<B>(spec: WriteSpec<B>, key: string, raw: Record<string, unknown>): { ok: true; prepared: PreparedWrite<B> } | { ok: false; fields: Record<string, string> } {
  const parsed = spec.parse(raw)
  if (!parsed.ok) return { ok: false, fields: parsed.fields }
  const hash = requestHash({ op: spec.op, card: spec.card, criterion: spec.criterion, entry: spec.entry, body: parsed.value })
  return { ok: true, prepared: { spec, key, hash, body: parsed.value } }
}

/** Steps 4 to 7: the key, the body, the rate pre-check and the write transaction. */
export async function handleWrite<B>(db: Db, agent: AgentContext, request: Request, spec: WriteSpec<B>): Promise<Response> {
  const key = parseIdempotencyKey(request.headers.get('idempotency-key'))
  if (key === null) return invalidResponse({ idempotencyKey: KEY_MESSAGE })

  const read = await readJsonBody(request, { deadlineMs: BODY_READ_MS })
  if (!read.ok) return read.response
  const prepared = prepareWrite(spec, key, read.value)
  if (!prepared.ok) return invalidResponse(prepared.fields)
  return resultResponse(await executeWrite(db, agent, prepared.prepared))
}

/**
 * Steps 6 and 7 for a prepared write, whichever door it came in by: the rate pre-check outside the transaction, then the one
 * transaction (`writeTx`), the key race retry and the timeout answers. A thrown error other than those escapes (the caller's frame
 * answers it); the transaction rolled back, so nothing was written or stored and a retry with the same key runs again.
 */
export async function executeWrite<B>(db: Db, agent: AgentContext, w: PreparedWrite<B>): Promise<WriteResult> {
  // Outside the transaction and without a lock: a token that hammers the API must not queue on the project lock. A call whose key
  // already has a live answer skips it (it is a replay or a reuse, which cost no write and are answered even over the limit).
  const early = await rateWindow(db, agent.tokenId)
  if (!early.ok && (await findCall(db, agent.memberId, w.key)) === null) return edgeResult('rate-limited', { retryAfter: early.retryAfter })
  try {
    return await db.transaction((tx) => writeTx(tx, agent, w))
  } catch (error) {
    // A lock or statement timeout: the transaction rolled back, nothing was written or stored for the key, so a retry with the same
    // key is a first use. "Try again shortly" is the truth.
    if (isDbTimeout(error)) return edgeResult('unavailable')
    // Two calls with one key serialize on the project lock, so this cannot happen; if it ever does, the retry finds the row.
    if (isKeyRace(error)) {
      try {
        return await db.transaction((tx) => writeTx(tx, agent, w))
      } catch (again) {
        if (isDbTimeout(again)) return edgeResult('unavailable')
        throw again
      }
    }
    throw error
  }
}

async function writeTx<B>(plain: Tx, agent: AgentContext, w: PreparedWrite<B>): Promise<WriteResult> {
  // Bounded waits, local to this transaction: a lock held by something slow, a runaway statement or a stalled client cannot hold the
  // project lock (or a function) for long. A lock wait or statement that runs out answers 503 and rolls everything back.
  await plain.execute(
    sql`select set_config('lock_timeout', ${`${WRITE_LOCK_TIMEOUT_MS}ms`}, true), set_config('statement_timeout', ${`${WRITE_STATEMENT_TIMEOUT_MS}ms`}, true), set_config('idle_in_transaction_session_timeout', ${`${WRITE_IDLE_IN_TRANSACTION_MS}ms`}, true)`,
  )
  // The only place a `WriteTx` is made.
  const tx = plain as WriteTx
  if (!(await lockForWrite(tx, agent))) return edgeResult('unauthorized')
  await expireKeys(tx, agent.memberId)
  const prior = await findCall(tx, agent.memberId, w.key)
  if (prior) return prior.requestHash === w.hash ? replayOf(prior) : edgeResult('idempotency-key-reused')
  const limit = await rateWindow(tx, agent.tokenId)
  if (!limit.ok) return edgeResult('rate-limited', { retryAfter: limit.retryAfter })
  const outcome = await w.spec.run(tx, w.body)
  const fitted = fitAnswer(outcome.body)
  // The operation's name only, as the failure line does.
  if (fitted !== outcome.body) console.error(`agent api ${w.spec.op} answer trimmed`)
  const stored = await recordCall(tx, {
    agent,
    via: w.spec.via,
    operation: w.spec.op,
    status: outcome.status,
    cardNumber: outcome.cardNumber,
    entryNumber: outcome.entryNumber,
    key: w.key,
    requestHash: w.hash,
    response: fitted,
  })
  return { status: outcome.status, body: stored, replayed: false }
}
