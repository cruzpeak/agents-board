import 'server-only'
import { unstable_rethrow } from 'next/navigation'
import { authenticateWith, describeAuthFailure, type AgentContext, type AuthDb } from '@/lib/agent-auth/authenticate'
import { withAgent } from '@/lib/agent-auth/with-agent'
import { getDb } from '@/lib/db/client'
import { sql } from 'drizzle-orm'
import type { Db, Tx } from '@/lib/db/types'
import { declaredTooLarge } from './body'
import { isReadCut } from '@/lib/db/timeout'
import { isDbTimeout } from './calls'
import { edgeResponse, failureStatus, type Operation } from './errors'
import { READ_IDLE_IN_TRANSACTION_MS, READ_STATEMENT_TIMEOUT_MS } from './read-limits'

// The frame of every REST route (specs/features/agents.md, "The REST API"). The order of every request is fixed:
//   1. authenticate (`withAgent`: 401 or 503), before anything is read from the request;
//   2. the declared body size (413);
//   3. the operation: parse the query and the path (400, 404), read, answer (200, or the status of a refusal).
// A write goes on in `write-frame.ts` (the Idempotency-Key, the body, the rate limit and one transaction).
// A thrown error is logged as ONE redacted line naming the operation and answers 500 or 503 with a body that says nothing about it.

export type Op<P> = (db: Db, agent: AgentContext, request: Request, params: P) => Promise<Response>

export type OperationName = Operation | 'unknown-path'

class ReadDone extends Error {}

/** A read the database cut short (see `isReadCut`); the original error is its `cause`, so the log line still names its code. */
export class ReadCut extends Error {
  constructor(cause: unknown) {
    super('read cut', { cause })
  }
}

/**
 * Runs a read inside a READ ONLY, REPEATABLE READ transaction whose statement and lock waits and idle time are bounded
 * (`READ_STATEMENT_TIMEOUT_MS`, `READ_IDLE_IN_TRANSACTION_MS`), set LOCAL to it, and rolls it back when the read is done. Repeatable
 * read gives every statement of the read ONE snapshot: a read is several statements (a card, then its criteria and their count),
 * and under READ COMMITTED a write committed between two of them would show in one and not in the other. Nothing in a read needs to
 * see a write made after it began, and a read-only transaction cannot fail to serialize. What this costs: four more round trips
 * (BEGIN, SET TRANSACTION, the settings in one statement, ROLLBACK) and one pooled connection held for the length of the read,
 * which the write frame does as well. What it gives: a
 * statement that runs longer is cancelled (503 `unavailable` from `runOp`), a lock wait behind a migration gives up the same way,
 * and the database itself refuses any write (25006) whatever the code does. The rollback is the commit of a read: nothing was
 * written, and the settings end with the transaction, so the next use of the connection does not keep them (a test's own
 * transaction, which Drizzle makes a SAVEPOINT of, ends the same way).
 */
export async function inReadTransaction<T>(db: Db, fn: (tx: Tx) => Promise<T>): Promise<T> {
  let done: { value: T } | undefined
  try {
    await db.transaction(
      async (tx) => {
        await tx.execute(
          sql`select set_config('statement_timeout', ${`${READ_STATEMENT_TIMEOUT_MS}ms`}, true), set_config('lock_timeout', ${`${READ_STATEMENT_TIMEOUT_MS}ms`}, true), set_config('idle_in_transaction_session_timeout', ${`${READ_IDLE_IN_TRANSACTION_MS}ms`}, true)`,
        )
        done = { value: await fn(tx) }
        throw new ReadDone()
      },
      { accessMode: 'read only', isolationLevel: 'repeatable read' },
    )
  } catch (error) {
    if (error instanceof ReadDone) return done!.value
    // The database closed the transaction under the read (the idle limit, or the connection with it), or only the ROLLBACK failed:
    // nothing was written, so `runOp` answers 503. Reads only: the write frame does not pass through here.
    if (isReadCut(error)) throw new ReadCut(error)
    throw error
  }
  return done!.value
}

const readOps = new WeakSet<object>()

/** What a read handler's own checks (the query, the path number) answer: a refusal, or the read to run inside the read transaction. */
export type ReadPlan = Response | { readonly run: (tx: Tx) => Promise<Response> }

/** Makes the plan of a read from the function that does it. The only database a plan can use is the transaction `readOp` gives it. */
export const planRead = (run: (tx: Tx) => Promise<Response>): ReadPlan => ({ run })

/**
 * The adapter of a read: `plan` does the handler's own checks first (a refusal reaches no database at all), then the read runs
 * inside `inReadTransaction`, so it can neither write nor run unbounded, and it has no other way to reach the database. Every `GET`
 * handler of `handlers.ts` is made by it; `tests/agent-routes.test.ts` checks that no other function is exported as a GET. A write
 * is made by `writeOp` (write-frame.ts) and has its own transaction.
 */
export function readOp<P>(plan: (agent: AgentContext, request: Request, params: P) => ReadPlan): Op<P> {
  const op: Op<P> = async (db, agent, request, params) => {
    const planned = plan(agent, request, params)
    return planned instanceof Response ? planned : inReadTransaction(db, planned.run)
  }
  readOps.add(op)
  return op
}

/** True for a handler `readOp` made in this module instance. */
export function isReadOp(value: unknown): boolean {
  return typeof value === 'function' && readOps.has(value)
}

/**
 * The operations that may log the longer, redacted line (`describeAuthFailure`: the database's message, up to 200 characters). Only
 * reads, whose input is a query and a number. Every other operation, including one added later (a write, an MCP tool), logs
 * `describeHead` (the error's name and code) because a database message can quote the request's text or its key. The list is of
 * what MAY log more, so forgetting to add an operation is the safe mistake.
 */
export const READS_MAY_LOG_MESSAGE: ReadonlySet<string> = new Set(['me', 'list-cards', 'get-card', 'list-entries', 'list-criteria', 'unknown-path'])

/** `name=<error name> code=<sqlstate or none>`, found through `.cause` as `describeAuthFailure` finds it. No message. */
export function describeHead(error: unknown): string {
  let root: unknown = error
  for (let i = 0; i < 5; i++) {
    const cause = (root as { cause?: unknown } | null)?.cause
    if (typeof cause !== 'object' || cause === null) break
    root = cause
  }
  const e = (typeof root === 'object' && root !== null ? root : {}) as { name?: unknown; code?: unknown }
  const code = typeof e.code === 'string' && /^[0-9A-Za-z_]{1,20}$/.test(e.code) ? e.code : 'none'
  const name = typeof e.name === 'string' && /^[A-Za-z]{1,40}$/.test(e.name) ? e.name : 'unknown'
  return `name=${name} code=${code}`
}

/** A route method: `withAgent` (authentication first), then the shared steps, then `op` with the app's database. */
export function agentRoute<P = Record<string, never>>(name: OperationName, op: Op<P>) {
  return withAgent<P>((request, agent, route) => runOp(name, getDb(), agent, request, route.params, op))
}

/** The same steps with the database handle passed in and `authenticateWith`: how `tests/db/` runs a route (as `handleMe` does). */
export async function handleWith<P>(name: OperationName, db: AuthDb & Db, request: Request, params: P, op: Op<P>): Promise<Response> {
  const auth = await authenticateWith(db, request)
  if (!auth.ok) return auth.response
  return runOp(name, db, auth.context, request, Promise.resolve(params), op)
}

async function runOp<P>(name: OperationName, db: Db, agent: AgentContext, request: Request, params: Promise<P>, op: Op<P>): Promise<Response> {
  const tooLarge = declaredTooLarge(request)
  if (tooLarge) return tooLarge
  try {
    return await op(db, agent, request, await params)
  } catch (error) {
    // Next's own control flow (`notFound()`, `redirect()`) is not a failure.
    unstable_rethrow(error)
    // The operation's name only: never the URL, the query, a header, the body or the error object itself.
    // Only a read logs the database's message; anything else logs the error's name and code only.
    // A statement or lock wait the database gave up on (a read's bound, `readOp`) is "try again shortly": name and code only.
    if (isDbTimeout(error) || error instanceof ReadCut) {
      console.error(`agent api ${name} failed: ${describeHead(error)}`)
      return edgeResponse('unavailable')
    }
    const line = READS_MAY_LOG_MESSAGE.has(name) ? describeAuthFailure(error, request.headers.get('authorization')) : describeHead(error)
    console.error(`agent api ${name} failed: ${line}`)
    return edgeResponse(failureStatus(error) === 503 ? 'unavailable' : 'internal')
  }
}
