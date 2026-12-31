import 'server-only'
import { unstable_rethrow } from 'next/navigation'
import type { AgentContext } from '@/lib/agent-auth/authenticate'
import { describeAgent } from '@/lib/agent-auth/me'
import type { Db, Tx } from '@/lib/db/types'
import { INBOX_PAGE_DEFAULT } from '@/lib/notifications/limits'
import { isDbTimeout } from '../calls'
import { edgeResult, invalidResult, refusalResult, dataResult, cardAnswer, cardBudgetFor, type ToolResult } from './results'
import type { CardOut } from '../shape'
import { failureStatus, type Operation } from '../errors'
import { ReadCut, describeHead, inReadTransaction } from '../frame'
import { getCardOp, inboxOp, listCardsOp, listCriteriaOp, listEntriesOp, type OpResult } from '../ops'
import { CURSOR_MAX_CHARS, LIST_CURSOR_MAX_CHARS } from '../cursor'
import { MCP_READ_BUDGET, READ_PAGE_DEFAULT } from '../read-limits'
import { decodeAfter, parseReadArguments, type ReadArgs, type ReadArgsSpec } from './read-args'
import { TOOL_TEXT } from './text'

// The read tools (decision 61): one tool per REST read, through the same operations (`ops.ts`) inside the same read transaction
// (`inReadTransaction`: read only, repeatable read, 3 s statement and lock timeout, 10 s idle), with the MCP budget. A tool holds no
// rule and reaches the database only through the transaction it is given: the operation, never a data function. The agent is the
// one `withAgent` authenticated; no tool takes a project, a slug, a user or a token.

export type Json = Record<string, unknown>

/**
 * The annotations of a tool: hints only. A read changes nothing; a write changes the board (and nothing outside it), is safe to
 * retry with its key, and is marked destructive unless it can only add (decision 63: the MCP meaning of `destructiveHint: false` is
 * "only additive updates"). Neither reaches outside the board. The server grants nothing on a hint.
 */
export type ToolAnnotations =
  | { readOnlyHint: true; openWorldHint: false }
  | { readOnlyHint: false; destructiveHint: boolean; idempotentHint: true; openWorldHint: false }

/** What `tools/list` shows for a tool. */
export type ToolDefinition = {
  name: string
  title: string
  description: string
  inputSchema: Json
  annotations: ToolAnnotations
  run: (db: Db, agent: AgentContext, args: unknown) => Promise<ToolResult>
}

const CARD = { type: 'integer', minimum: 1, maximum: 2147483647, description: 'The card number.' } as const
/** `after`: the `next` of an earlier answer. The length is the longest cursor the code accepts for that read (`cursor.ts`). */
const afterOf = (maxLength: number) => ({ type: 'string', maxLength, description: 'The next value of an earlier answer, unchanged.' }) as const
const AFTER_INBOX = afterOf(CURSOR_MAX_CHARS)
const AFTER_LIST = afterOf(LIST_CURSOR_MAX_CHARS)
const LIMIT = { type: 'integer', minimum: 1, maximum: 100, description: 'How many to return, 1 to 100.' } as const

const schema = (properties: Json, required: string[] = []): Json => ({
  type: 'object',
  properties,
  ...(required.length > 0 ? { required } : {}),
  additionalProperties: false,
})

/**
 * A thrown error inside a tool: one log line with the tool's name, the error's name and its code (never the error object, its
 * message or the arguments: a database message can quote what was sent), and a tool error that says nothing about it. The
 * classification is `runOp`'s: a statement or lock the database gave up on, and a connection that could not be reached, are
 * "try again shortly"; anything else is `internal`.
 */
export async function toolFailure(tool: string, error: unknown): Promise<ToolResult> {
  // Next's own control flow (`notFound()`, `redirect()`) is not a failure.
  unstable_rethrow(error)
  console.error(`agent mcp ${tool} failed: ${describeHead(error)}`)
  const unavailable = isDbTimeout(error) || error instanceof ReadCut || failureStatus(error) === 503
  return edgeResult(unavailable ? 'unavailable' : 'internal')
}

/** The arguments' own checks first (a refusal reaches no database), then the read inside the read transaction. */
async function readTool(
  db: Db,
  tool: string,
  op: Operation,
  args: unknown,
  spec: ReadArgsSpec,
  read: (tx: Tx, parsed: ReadArgs) => Promise<ToolResult>,
): Promise<ToolResult> {
  const parsed = parseReadArguments(args, spec)
  if (!parsed.ok) return parsed.reason === 'invalid' ? invalidResult(parsed.fields) : refusalResult(op, { ok: false, reason: 'not-found' })
  try {
    return await inReadTransaction(db, (tx) => read(tx, parsed.args))
  } catch (error) {
    return toolFailure(tool, error)
  }
}

const answer = <T>(op: Operation, result: OpResult<T>, shape: (value: T) => unknown = (v) => v): ToolResult =>
  result.ok ? dataResult(shape(result.value)) : refusalResult(op, result.refusal)

const limitOf = (values: Partial<Record<string, string>>, fallback: number) => (values.limit === undefined ? fallback : Number(values.limit))

const NO_ARGS: ReadArgsSpec = { query: 'me', names: [], card: false, field: false }

const whoami: ToolDefinition = {
  name: 'whoami',
  ...TOOL_TEXT.whoami,
  inputSchema: schema({}),
  annotations: { readOnlyHint: true, openWorldHint: false },
  run: (db, agent, args) =>
    readTool(db, 'whoami', 'me', args, NO_ARGS, async (tx) => {
      let described: Awaited<ReturnType<typeof describeAgent>>
      try {
        described = await describeAgent(tx, agent)
      } catch (error) {
        // `meResponse` answers 503 unavailable for any failure of this read that is not a timeout (the frame answers a timeout 503 too):
        // the tool answers what REST answers for the same failure, not `internal`.
        unstable_rethrow(error)
        if (isDbTimeout(error)) throw error
        console.error(`agent mcp whoami failed: ${describeHead(error)}`)
        return edgeResult('unavailable')
      }
      // The token's row is gone (revoked since authentication): REST answers 401 here.
      return described === null ? edgeResult('unauthorized') : dataResult(described)
    }),
}

const inbox: ToolDefinition = {
  name: 'inbox',
  ...TOOL_TEXT.inbox,
  inputSchema: schema({ after: AFTER_INBOX, limit: LIMIT }),
  annotations: { readOnlyHint: true, openWorldHint: false },
  run: (db, agent, args) =>
    readTool(db, 'inbox', 'inbox', args, { query: 'inbox', names: ['after', 'limit'], card: false, field: false }, async (tx, { values }) => {
      const after = decodeAfter('inbox', values.after)
      if (!after.ok) return invalidResult(after.fields)
      return answer('inbox', await inboxOp(tx, agent, { after: after.cursor, limit: limitOf(values, INBOX_PAGE_DEFAULT) }, MCP_READ_BUDGET))
    }),
}

const listCards: ToolDefinition = {
  name: 'list_cards',
  ...TOOL_TEXT.list_cards,
  inputSchema: schema({
    stage: { type: 'string', maxLength: 40, pattern: '^[a-z0-9]+(-[a-z0-9]+)*$', description: 'A stage key, such as in-development.' },
    waitingOnMe: { type: 'boolean', description: 'true: only the cards waiting on this agent.' },
    after: AFTER_LIST,
    limit: LIMIT,
  }),
  annotations: { readOnlyHint: true, openWorldHint: false },
  run: (db, agent, args) =>
    readTool(
      db,
      'list_cards',
      'list-cards',
      args,
      { query: 'cards', names: ['stage', 'waitingOnMe', 'after', 'limit'], card: false, field: false },
      async (tx, { values, waitingOnMe }) => {
        const after = decodeAfter('cards', values.after)
        if (!after.ok) return invalidResult(after.fields)
        return answer(
          'list-cards',
          await listCardsOp(tx, agent, { stage: values.stage, waiting: waitingOnMe ? 'me' : undefined, after: after.cursor, limit: limitOf(values, READ_PAGE_DEFAULT) }, MCP_READ_BUDGET),
        )
      },
    ),
}

const getCard: ToolDefinition = {
  name: 'get_card',
  ...TOOL_TEXT.get_card,
  inputSchema: schema({ card: CARD }, ['card']),
  annotations: { readOnlyHint: true, openWorldHint: false },
  run: (db, agent, args) =>
    readTool(db, 'get_card', 'get-card', args, { query: 'card', names: [], card: true, field: false }, async (tx, { card }) =>
      answer('get-card', await getCardFitted(tx, agent, card!), cardAnswer),
    ),
}

/**
 * The card as `get_card` reads it: with `MCP_READ_BUDGET`, and when that answer is over `MCP_GET_CARD_BYTES` read again (the same
 * transaction is repeatable read, so the same data) with the budget `cardBudgetFor` leaves the criteria and the thread. Passing a
 * budget is all it does to `getCardOp`.
 */
async function getCardFitted(tx: Tx, agent: AgentContext, number: number): Promise<OpResult<CardOut>> {
  const first = await getCardOp(tx, agent, { number }, MCP_READ_BUDGET)
  if (!first.ok) return first
  const budget = cardBudgetFor(first.value)
  return budget === null ? first : getCardOp(tx, agent, { number }, budget)
}

const getCardText: ToolDefinition = {
  name: 'get_card_text',
  ...TOOL_TEXT.get_card_text,
  inputSchema: schema(
    { card: CARD, field: { type: 'string', enum: ['problem', 'technicalApproach', 'testPlan', 'qaPlan', 'releaseNotes', 'designNotes'], description: 'Which text.' } },
    ['card', 'field'],
  ),
  annotations: { readOnlyHint: true, openWorldHint: false },
  run: (db, agent, args) =>
    readTool(db, 'get_card_text', 'get-card', args, { query: 'card', names: [], card: true, field: true }, async (tx, { card, field }) =>
      answer('get-card', await getCardOp(tx, agent, { number: card! }, MCP_READ_BUDGET), (out) => ({
        card: out.card.number,
        version: out.card.version,
        field: field!,
        text: out.card[field!],
      })),
    ),
}

const getCriteria: ToolDefinition = {
  name: 'get_criteria',
  ...TOOL_TEXT.get_criteria,
  inputSchema: schema({ card: CARD, after: AFTER_LIST, limit: LIMIT }, ['card']),
  annotations: { readOnlyHint: true, openWorldHint: false },
  run: (db, agent, args) =>
    readTool(db, 'get_criteria', 'list-criteria', args, { query: 'criteria', names: ['after', 'limit'], card: true, field: false }, async (tx, { card, values }) => {
      const after = decodeAfter('criteria', values.after)
      if (!after.ok) return invalidResult(after.fields)
      return answer('list-criteria', await listCriteriaOp(tx, agent, { number: card!, after: after.cursor, limit: limitOf(values, READ_PAGE_DEFAULT) }, MCP_READ_BUDGET))
    }),
}

const getMessages: ToolDefinition = {
  name: 'get_messages',
  ...TOOL_TEXT.get_messages,
  inputSchema: schema(
    { card: CARD, since: { type: 'integer', minimum: 0, maximum: 2147483647, description: 'Return the entries numbered above this one; 0 for the start.' }, limit: LIMIT },
    ['card'],
  ),
  annotations: { readOnlyHint: true, openWorldHint: false },
  run: (db, agent, args) =>
    readTool(db, 'get_messages', 'list-entries', args, { query: 'entries', names: ['since', 'limit'], card: true, field: false }, async (tx, { card, values }) =>
      answer(
        'list-entries',
        await listEntriesOp(tx, agent, { number: card!, since: values.since === undefined ? 0 : Number(values.since), limit: limitOf(values, READ_PAGE_DEFAULT) }, MCP_READ_BUDGET),
      ),
    ),
}

/** The read tools, in the order `tools/list` shows them. */
export const READ_TOOLS: readonly ToolDefinition[] = Object.freeze([whoami, inbox, listCards, getCard, getCardText, getCriteria, getMessages])
