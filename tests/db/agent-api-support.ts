import { and, eq, sql as dsql } from 'drizzle-orm'
import { format } from 'node:util'
import { afterEach, beforeEach, expect, vi } from 'vitest'
import { handleWith, type Op, type OperationName } from '@/lib/agent-api/frame'
import { createAgentToken } from '@/lib/agent-tokens/data'
import * as schema from '@/lib/db/schema'
import type { Db } from '@/lib/db/types'
import type { AuthDb } from '@/lib/agent-auth/authenticate'
import type { Tx, World } from './threads-support'

// Helpers for the REST API's database tests: a request builder, a route runner that shares the frame's steps (`handleWith`), a
// deep check that no answer holds an id, and the capture of everything logged. Tokens are throwaway values made by the code under
// test and kept in memory; they are never printed.

export const bearer = (token: string) => `Bearer ${token}`

export function request(path: string, init: { token?: string; headers?: Record<string, string>; method?: string; body?: BodyInit } = {}): Request {
  const headers: Record<string, string> = { ...(init.headers ?? {}) }
  if (init.token !== undefined) headers.authorization = bearer(init.token)
  return new Request(`http://x/api/v1${path}`, { method: init.method ?? 'GET', headers, body: init.body })
}

/** Runs a route the way the frame does, with the transaction as the database. */
export function call<P>(tx: Tx, name: OperationName, op: Op<P>, path: string, params: P, init: Parameters<typeof request>[1] = {}) {
  return handleWith(name, tx as unknown as AuthDb & Db, request(path, init), params, op)
}

export type WriteInit = {
  token?: string
  /** The Idempotency-Key; none is sent when undefined. */
  key?: string
  /** An object is sent as JSON; a string is sent as it is. */
  body?: unknown
  headers?: Record<string, string>
  contentType?: string | null
  query?: string
  /** The method of the request; `POST` unless the route is a PUT, PATCH or DELETE (task A7b). */
  method?: 'POST' | 'PUT' | 'PATCH' | 'DELETE'
}

/** The request of a write: `Content-Type: application/json` and the `Idempotency-Key` unless the test says otherwise. */
export function writeRequest(path: string, init: WriteInit = {}): Request {
  const headers: Record<string, string> = { ...(init.headers ?? {}) }
  if (init.contentType !== null) headers['content-type'] = init.contentType ?? 'application/json'
  if (init.key !== undefined) headers['idempotency-key'] = init.key
  const body = init.body === undefined ? undefined : typeof init.body === 'string' ? init.body : JSON.stringify(init.body)
  return request(`${path}${init.query ?? ''}`, { token: init.token, headers, method: init.method ?? 'POST', body })
}

/** Runs a write route the way the frame does (`handleWith`). */
export function write<P>(tx: Tx, name: OperationName, op: Op<P>, path: string, params: P, init: WriteInit = {}) {
  return handleWith(name, tx as unknown as AuthDb & Db, writeRequest(path, init), params, op)
}

/** An active token for a member of the main project (an agent of the world), made by the owner's function. */
export async function tokenFor(tx: Tx, w: World, userId: string, projectId = w.id, slug = w.slug): Promise<string> {
  const [m] = await tx
    .select({ id: schema.projectMembers.id })
    .from(schema.projectMembers)
    .where(and(eq(schema.projectMembers.projectId, projectId), eq(schema.projectMembers.userId, userId)))
  const r = await createAgentToken(tx, { id: w.owner }, slug, m!.id, { label: 'api test' })
  if (!r.ok) throw new Error(`could not create token: ${r.reason}`)
  return r.value.token.reveal()
}

const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i

function keysDeep(v: unknown, out: string[] = []): string[] {
  if (Array.isArray(v)) for (const x of v) keysDeep(x, out)
  else if (v && typeof v === 'object') {
    for (const [k, x] of Object.entries(v)) {
      out.push(k)
      keysDeep(x, out)
    }
  }
  return out
}

/** No UUID-shaped string anywhere and no key named `id` or ending in `Id`. */
export function assertNoIds(json: unknown) {
  expect(JSON.stringify(json)).not.toMatch(UUID_RE)
  expect(keysDeep(json).filter((k) => k === 'id' || /Id$/.test(k))).toEqual([])
}

export async function json(res: Response) {
  return (await res.json()) as Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any
}

/** The 404 as bytes: status, headers and body, to compare two of them. */
export async function bytesOf(res: Response): Promise<string> {
  return JSON.stringify({ status: res.status, headers: [...res.headers.entries()].sort(), body: await res.text() })
}

// ------------------------------------------------------------------------------------------------ the call log and "nothing written"

/** The call-log rows of a project, oldest first. */
export const rows = (tx: Tx, projectId: string) =>
  // The ORDER is not meaningful inside one test transaction: every row has the same `created_at` (now()), and nothing else orders
  // them (random uuid ids, no sequence; `ctid` is a physical place, not insertion order). A test that means "the row this request
  // wrote" takes it by `newLogRow` (a set difference on ids); a test that compares several rows compares them as a set.
  tx.select().from(schema.agentApiWrites).where(eq(schema.agentApiWrites.projectId, projectId)).orderBy(schema.agentApiWrites.createdAt)

/** The ids of the project's call-log rows now, to take "the rows a request wrote" by difference afterwards. */
export const logIds = async (tx: Tx, projectId: string): Promise<Set<string>> => new Set((await rows(tx, projectId)).map((r) => r.id))

/** The call-log rows written since `before` (from `logIds`), in no particular order. */
export const newLogRows = async (tx: Tx, projectId: string, before: Set<string>) => (await rows(tx, projectId)).filter((r) => !before.has(r.id))

/** The ONE call-log row written since `before`: fails when there is none or more than one. */
export async function newLogRow(tx: Tx, projectId: string, before: Set<string>) {
  const added = await newLogRows(tx, projectId, before)
  expect(added).toHaveLength(1)
  return added[0]!
}

export const logCount = async (tx: Tx, w: World) => (await rows(tx, w.id)).length

/** Everything a refused write must leave alone, in both projects, as one comparable value (the log is counted apart). */
export async function snap(tx: Tx, w: World) {
  const both = dsql`(${w.id}::uuid, ${w.other.id}::uuid)`
  const [r] = await tx.execute<Record<string, string>>(dsql`select
    (select coalesce(json_agg(json_build_array(c.project_id, c.number, c.version, c.stage_id, c.title, c.blocked_reason, c.branch, c.last_entry_number, c.last_criterion_number) order by c.project_id, c.number), '[]'::json) from public.cards c where c.project_id in ${both})::text as cards,
    (select count(*) from public.card_entries where project_id in ${both})::text as entries,
    (select coalesce(json_agg(json_build_array(e.project_id, e.number, e.closed_at is null, e.closed_how, e.removed_at is null) order by e.project_id, e.card_id, e.number), '[]'::json) from public.card_entries e where e.project_id in ${both})::text as entry_states,
    (select coalesce(json_agg(json_build_array(c.project_id, c.number, a.number, a.text, a.position) order by c.project_id, c.number, a.number), '[]'::json) from public.card_acceptance_criteria a join public.cards c on c.id = a.card_id where c.project_id in ${both})::text as criteria,
    (select count(*) from public.card_stage_changes where project_id in ${both})::text as changes,
    (select count(*) from public.card_decision_options where project_id in ${both})::text as options,
    (select count(*) from public.card_entry_tags where project_id in ${both})::text as tags,
    (select count(*) from public.audit_log where project_id in ${both})::text as audits`)
  return r
}

export async function tokenRowOf(tx: Tx, w: World, userId: string) {
  const [m] = await tx.select().from(schema.projectMembers).where(and(eq(schema.projectMembers.projectId, w.id), eq(schema.projectMembers.userId, userId)))
  const [t] = await tx.select().from(schema.agentTokens).where(eq(schema.agentTokens.memberId, m!.id))
  return { member: m!, token: t! }
}

/** Inserts `count` call-log rows for the token, as if it had written that many times in the last minute. */
export async function seedRows(tx: Tx, w: World, userId: string, count: number) {
  const { member, token } = await tokenRowOf(tx, w, userId)
  await tx.execute(dsql`
    insert into public.agent_api_writes (project_id, user_id, member_id, token_id, operation, status, created_at)
    select ${w.id}::uuid, ${userId}::uuid, ${member.id}::uuid, ${token.id}::uuid, 'post-comment', 201, now()
    from generate_series(1, ${count})`)
}

export const auditsOf = (tx: Tx, w: World, action: string) =>
  tx.select().from(schema.auditLog).where(and(eq(schema.auditLog.projectId, w.id), eq(schema.auditLog.action, action)))

/** A refusal: the status and code. Returns the parsed body. (`tx` and `w` stay in the signature the card writes' tests already call.) */
export async function expectRefused(_tx: Tx, _w: World, res: Response, status: number, code: string) {
  const body = await json(res)
  expect(res.status, JSON.stringify(body)).toBe(status)
  expect(body.error.code).toBe(code)
  return body
}

/**
 * A refusal by the data layer, run and checked whole: the status and code, nothing written in either project (cards, entries, the
 * open or closed state of each entry, criteria, stage changes, options, tags, audit rows), and exactly one new call-log row with
 * that status. (A 400 from the body parser, before the transaction, writes no log row; those cases are asserted apart.)
 */
export async function refusing(tx: Tx, w: World, run: () => Promise<Response>, status: number, code: string) {
  const before = await snap(tx, w)
  const idsBefore = await logIds(tx, w.id)
  const body = await expectRefused(tx, w, await run(), status, code)
  expect(await snap(tx, w)).toEqual(before)
  expect((await newLogRow(tx, w.id, idsBefore)).status).toBe(status)
  return body
}

/** Everything logged while a test runs, and every token the file used (none may appear in the log). */
export function captureLogs() {
  const logged: string[] = []
  const used: string[] = []
  const forbidden: string[] = []
  beforeEach(() => {
    for (const m of ['log', 'info', 'warn', 'error'] as const) vi.spyOn(console, m).mockImplementation((...a: unknown[]) => void logged.push(format(...a)))
  })
  afterEach(() => vi.restoreAllMocks())
  return {
    logged,
    track: (token: string) => (used.push(token), token),
    /** Text that must never appear in a log line: a key, a request body. */
    forbid: (text: string) => (forbidden.push(text), text),
    assertClean: () => {
      // Booleans with fixed messages: a failure must not print a token or a key (CI logs of this repository are public).
      for (const line of logged) for (const t of used) expect(line.includes(t.slice(4)), 'a log line holds a part of a token').toBe(false)
      for (const line of logged) for (const t of forbidden) expect(line.includes(t), 'a log line holds text that must never be logged').toBe(false)
    },
  }
}
