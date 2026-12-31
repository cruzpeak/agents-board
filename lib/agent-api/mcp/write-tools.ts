import 'server-only'
import { z } from 'zod'
import type { AgentContext } from '@/lib/agent-auth/authenticate'
import {
  BODY_SCHEMAS,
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
} from '../bodies'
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
  moveCardOp,
  postCommentOp,
  removeCriterionOp,
  setLinksOp,
  unblockCardOp,
  withdrawDecisionOp,
  withdrawQuestionOp,
} from '../ops'
import { executeWrite, prepareWrite, type WriteOperation, type WriteOutcome, type WriteSpec, type WriteTx } from '../write-frame'
import type { Db } from '@/lib/db/types'
import { refusalResult, invalidResult, writeResult, type ToolResult } from './results'
import { toolFailure, type Json, type ToolDefinition } from './read-tools'
import { WRITE_TOOL_TEXT } from './text'
import {
  CARD_ARGUMENT,
  CRITERION_ARGUMENT,
  DECISION_ARGUMENT,
  ENTRY_ARGUMENT,
  QUESTION_ARGUMENT,
  splitWriteArguments,
  type NumberArgument,
} from './write-args'

// The write tools (decision 63): one tool for each REST write, through the SAME write frame (`executeWrite` in `write-frame.ts`) with
// the SAME operations (`ops.ts`), so an MCP write has the rights, the idempotency key table and request hash, the rate window, the
// re-check under the project lock, the one transaction, the audit row of the data function and the call-log row of a REST write, with
// `via = 'mcp'`. A tool holds no rule. It does three things: splits its arguments (`write-args.ts`), hands the body to the REST parse
// function of the operation (`prepareWrite`), and runs the prepared write through `executeWrite`. It reaches the database only
// through that call, and a `WriteTx` (the only handle an operation takes) is made only inside it. No tool exists for what an agent
// may not do over REST: approving, sending back, picking, archiving, restoring, removing text, members, roles, projects, tokens.

const written = new WeakSet<object>()

/** True for a tool made by `writeTool` in this module instance: what `tests/agent-routes.test.ts` asks of every write tool of the list. */
export function isWriteTool(value: unknown): boolean {
  return typeof value === 'object' && value !== null && written.has(value)
}

type Numbers = { card: number | null; criterion?: number; entry?: number }

type WriteToolSpec<B> = {
  name: keyof typeof WRITE_TOOL_TEXT
  op: WriteOperation
  /** The numbers the tool takes, in the order REST checks its path numbers. */
  numbers: readonly NumberArgument[]
  schema: z.ZodType
  parse: (raw: Record<string, unknown>) => Parsed<B>
  /** Runs the data function with the write transaction the frame made. */
  run: (tx: WriteTx, agent: AgentContext, numbers: Numbers, body: B) => Promise<WriteOutcome>
  /**
   * `destructiveHint`, truthfully (MCP: `false` means only additive updates): true for every tool whose operation can, in any case,
   * overwrite, remove, withdraw, clear, close or dismiss stored content or state, including through an option such as `confirmReturn`.
   * Required, so a new tool must decide. A hint only: the server grants nothing on it.
   */
  destructive: boolean
}

const NUMBER_PROPERTY = (what: string) => ({ type: 'integer', minimum: 1, maximum: 2147483647, description: what }) as const
const NUMBER_PROPERTIES: Record<NumberArgument['name'], Json> = {
  card: NUMBER_PROPERTY('The card number.'),
  criterion: NUMBER_PROPERTY('The criterion number, as get_card or get_criteria gives it.'),
  question: NUMBER_PROPERTY('The entry number of the question.'),
  decision: NUMBER_PROPERTY('The entry number of the Decision.'),
  entry: NUMBER_PROPERTY('The entry number of the inbox item.'),
}
const KEY_PROPERTY = {
  type: 'string',
  minLength: 8,
  maxLength: 128,
  pattern: '^[A-Za-z0-9_.:-]{8,128}$',
  description: 'New for each new write (a UUID fits); send the same one only to retry the same call.',
} as const

/**
 * The tool's `inputSchema`: the REST body's own strict schema as JSON Schema (2020-12, the input side, so a default is not
 * required), with the numbers and the key in front. Closed: no argument that is not listed.
 */
function inputSchemaOf(schema: z.ZodType, numbers: readonly NumberArgument[]): Json {
  const generated = z.toJSONSchema(schema, { io: 'input', target: 'draft-2020-12' }) as Json
  const properties = (generated.properties ?? {}) as Json
  const required = (generated.required ?? []) as string[]
  return {
    type: 'object',
    properties: { ...Object.fromEntries(numbers.map((n) => [n.name, NUMBER_PROPERTIES[n.name]])), idempotencyKey: KEY_PROPERTY, ...properties },
    required: [...numbers.map((n) => n.name), 'idempotencyKey', ...required],
    additionalProperties: false,
  }
}

/**
 * Makes a write tool. The arguments' own checks come first, in REST's order, and reach no database (a malformed number is REST's 404
 * or 422, an unusable key or body REST's `invalid`; none is logged); then the frame. A thrown error is `toolFailure`'s: one log line
 * with the tool's name and the error's name and code, and a tool error that says nothing about it.
 */
function writeTool<B>(spec: WriteToolSpec<B>): ToolDefinition {
  const { title, description } = WRITE_TOOL_TEXT[spec.name]
  const tool: ToolDefinition = Object.freeze({
    name: spec.name,
    title,
    description,
    inputSchema: inputSchemaOf(spec.schema, spec.numbers),
    annotations: { readOnlyHint: false, destructiveHint: spec.destructive, idempotentHint: true, openWorldHint: false } as const,
    run: async (db: Db, agent: AgentContext, args: unknown): Promise<ToolResult> => {
      // Everything is inside the `try`: a throw from the argument split or from `prepareWrite` is `toolFailure`'s (a fixed answer and a
      // log line with names only), never the SDK's, which would echo the error's message to the caller.
      try {
        const split = splitWriteArguments(args, spec.numbers)
        if (!split.ok) return split.reason === 'invalid' ? invalidResult(split.fields) : refusalResult(spec.op, { ok: false, reason: split.miss })
        const { card, criterion, entry, key, rest } = split.args
        const write: WriteSpec<B> = {
          op: spec.op,
          via: 'mcp',
          card,
          criterion,
          entry,
          parse: spec.parse,
          run: (tx, body) => spec.run(tx, agent, { card, criterion, entry }, body),
        }
        const prepared = prepareWrite(write, key, rest)
        if (!prepared.ok) return invalidResult(prepared.fields)
        return writeResult(await executeWrite(db, agent, prepared.prepared))
      } catch (error) {
        return toolFailure(spec.name, error)
      }
    },
  })
  written.add(tool)
  return tool
}

// The numbers a tool declared are the numbers it gets: `card` for a card tool, `criterion` or `entry` besides it where the tool lists one.
const cardOf = (n: Numbers) => n.card!
const criterionOf = (n: Numbers) => n.criterion!
const entryOf = (n: Numbers) => n.entry!

const dismiss = writeTool({
  name: 'dismiss',
  op: 'dismiss-notification',
  destructive: true, // closes an inbox item
  numbers: [CARD_ARGUMENT, ENTRY_ARGUMENT],
  schema: BODY_SCHEMAS.empty,
  parse: parseEmptyBody,
  run: (tx, agent, n) => dismissOp(tx, agent, cardOf(n), entryOf(n)),
})

const createCard = writeTool({
  name: 'create_card',
  op: 'create-card',
  destructive: false, // only adds a card
  numbers: [],
  schema: BODY_SCHEMAS.createCard,
  parse: parseCreateCardBody,
  run: (tx, agent, _n, body) => createCardOp(tx, agent, body),
})

const postMessage = writeTool({
  name: 'post_message',
  op: 'post-comment',
  destructive: false, // only adds an entry
  numbers: [CARD_ARGUMENT],
  schema: BODY_SCHEMAS.comment,
  parse: parseCommentBody,
  run: (tx, agent, n, body) => postCommentOp(tx, agent, cardOf(n), body),
})

const updateCard = writeTool({
  name: 'update_card',
  op: 'edit-card',
  destructive: true, // overwrites fields; confirmReturn removes an approval
  numbers: [CARD_ARGUMENT],
  schema: BODY_SCHEMAS.editCard,
  parse: parseEditCardBody,
  run: (tx, agent, n, body) => editCardOp(tx, agent, cardOf(n), body),
})

const setLinks = writeTool({
  name: 'set_links',
  op: 'set-links',
  destructive: true, // replaces the four links; null clears one
  numbers: [CARD_ARGUMENT],
  schema: BODY_SCHEMAS.links,
  parse: parseLinksBody,
  run: (tx, agent, n, body) => setLinksOp(tx, agent, cardOf(n), body),
})

const addCriterion = writeTool({
  name: 'add_criterion',
  op: 'add-criterion',
  destructive: true, // adds, but confirmReturn removes an approval
  numbers: [CARD_ARGUMENT],
  schema: BODY_SCHEMAS.criterion,
  parse: parseCriterionBody,
  run: (tx, agent, n, body) => addCriterionOp(tx, agent, cardOf(n), body),
})

const editCriterion = writeTool({
  name: 'edit_criterion',
  op: 'edit-criterion',
  destructive: true, // overwrites the text; confirmReturn removes an approval
  numbers: [CARD_ARGUMENT, CRITERION_ARGUMENT],
  schema: BODY_SCHEMAS.criterion,
  parse: parseCriterionBody,
  run: (tx, agent, n, body) => editCriterionOp(tx, agent, cardOf(n), criterionOf(n), body),
})

const removeCriterion = writeTool({
  name: 'remove_criterion',
  op: 'remove-criterion',
  numbers: [CARD_ARGUMENT, CRITERION_ARGUMENT],
  schema: BODY_SCHEMAS.removeCriterion,
  parse: parseRemoveCriterionBody,
  run: (tx, agent, n, body) => removeCriterionOp(tx, agent, cardOf(n), criterionOf(n), body),
  destructive: true, // removes the criterion
})

const handoff = writeTool({
  name: 'handoff',
  op: 'move-card',
  destructive: true, // moves the card out of its stage
  numbers: [CARD_ARGUMENT],
  schema: BODY_SCHEMAS.move,
  parse: parseMoveBody,
  run: (tx, agent, n, body) => moveCardOp(tx, agent, cardOf(n), body),
})

const block = writeTool({
  name: 'block',
  op: 'block-card',
  destructive: true, // replaces the reason of a block already set
  numbers: [CARD_ARGUMENT],
  schema: BODY_SCHEMAS.block,
  parse: parseBlockBody,
  run: (tx, agent, n, body) => blockCardOp(tx, agent, cardOf(n), body),
})

const unblock = writeTool({
  name: 'unblock',
  op: 'unblock-card',
  destructive: true, // clears the block
  numbers: [CARD_ARGUMENT],
  schema: BODY_SCHEMAS.empty,
  parse: parseEmptyBody,
  run: (tx, agent, n) => unblockCardOp(tx, agent, cardOf(n)),
})

const ask = writeTool({
  name: 'ask',
  op: 'ask-question',
  destructive: false, // only adds a question
  numbers: [CARD_ARGUMENT],
  schema: BODY_SCHEMAS.question,
  parse: parseQuestionBody,
  run: (tx, agent, n, body) => askQuestionOp(tx, agent, cardOf(n), body),
})

const answer = writeTool({
  name: 'answer',
  op: 'answer-question',
  destructive: true, // closes the question and lifts its hold
  numbers: [CARD_ARGUMENT, QUESTION_ARGUMENT],
  schema: BODY_SCHEMAS.comment,
  parse: parseAnswerBody,
  run: (tx, agent, n, body) => answerQuestionOp(tx, agent, cardOf(n), entryOf(n), body),
})

const withdrawQuestion = writeTool({
  name: 'withdraw_question',
  op: 'withdraw-question',
  destructive: true, // withdraws the question and lifts its hold
  numbers: [CARD_ARGUMENT, QUESTION_ARGUMENT],
  schema: BODY_SCHEMAS.empty,
  parse: parseEmptyBody,
  run: (tx, agent, n) => withdrawQuestionOp(tx, agent, cardOf(n), entryOf(n)),
})

const askDecision = writeTool({
  name: 'ask_decision',
  op: 'ask-decision',
  destructive: false, // only adds a Decision
  numbers: [CARD_ARGUMENT],
  schema: BODY_SCHEMAS.decision,
  parse: parseDecisionBody,
  run: (tx, agent, n, body) => askDecisionOp(tx, agent, cardOf(n), body),
})

const withdrawDecision = writeTool({
  name: 'withdraw_decision',
  op: 'withdraw-decision',
  destructive: true, // withdraws the Decision and lifts its hold
  numbers: [CARD_ARGUMENT, DECISION_ARGUMENT],
  schema: BODY_SCHEMAS.empty,
  parse: parseEmptyBody,
  run: (tx, agent, n) => withdrawDecisionOp(tx, agent, cardOf(n), entryOf(n)),
})

/** The write tools, in the order `tools/list` shows them. */
export const WRITE_TOOLS: readonly ToolDefinition[] = Object.freeze([
  dismiss,
  createCard,
  postMessage,
  updateCard,
  setLinks,
  addCriterion,
  editCriterion,
  removeCriterion,
  handoff,
  block,
  unblock,
  ask,
  answer,
  withdrawQuestion,
  askDecision,
  withdrawDecision,
])
