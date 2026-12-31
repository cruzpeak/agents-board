import { errorBody } from '@/lib/agent-auth/responses'
import { detailsOf, edgeResponse, messageFor, type ApiRefusal, type EdgeCode, type Operation } from '../errors'
import { jsonBytes } from '../budget'
import { MCP_CARD_CORE_BYTES, MCP_GET_CARD_BYTES, MCP_READ_BUDGET, type ReadBudget } from '../read-limits'
import type { CardOut } from '../shape'
import type { WriteResult } from '../write-frame'
import { DATA_PREFACE } from './text'

// What a tool answers. A result is `content` of text blocks and, for a failure, `isError: true` (the 2026-07-28 tools page asks that
// a bad argument be a tool error the model can read and correct, not a protocol error). Member text travels only as values inside
// the JSON block, behind the fixed sentence `DATA_PREFACE` (decision 43); there is no `structuredContent` and no `outputSchema`
// (they would double the size in the model's context). A failure is the REST error envelope as text, the same `messageFor` and
// `detailsOf`, never a stack, a statement or an id. Pure apart from `edgeText`, which reads a Response this package built.

export type ToolResult = { content: { type: 'text'; text: string }[]; isError?: true }

/** A read's answer: the data sentence, then exactly the JSON REST would send for the same read. */
export function dataResult(value: unknown): ToolResult {
  return { content: [{ type: 'text', text: DATA_PREFACE }, { type: 'text', text: JSON.stringify(value) }] }
}

/** A failure: the REST envelope `{"error":{"code","message",...details}}` as the one text block. */
export function errorResult(code: string, message: string, details: Record<string, unknown> = {}): ToolResult {
  return { isError: true, content: [{ type: 'text', text: errorBody(code, message, details) }] }
}

/** The data layer's refusal, with the message it has for this operation and its picked details. */
export const refusalResult = (op: Operation, refusal: ApiRefusal): ToolResult =>
  errorResult(refusal.reason, messageFor(op, refusal), detailsOf(refusal))

/** `invalid` with the fields found (an argument that breaks an input rule). */
export const invalidResult = (fields: Record<string, string>): ToolResult =>
  errorResult('invalid', 'Some values are not valid. See fields.', { fields })

/** A failure of the edge: the same envelope REST answers with, taken from the one place that builds it. */
export async function edgeResult(code: Exclude<EdgeCode, 'rate-limited'>): Promise<ToolResult> {
  return { isError: true, content: [{ type: 'text', text: await edgeResponse(code).text() }] }
}

/**
 * A write's answer, from the one `WriteResult` the write frame gives REST and MCP alike: the body REST would send, as the one text
 * block (a write returns numbers, versions and flags, and at most the handles, role keys and stage keys it names, no free text
 * written by members, so there is no data sentence). A status of 400 or more
 * is a tool error with the REST envelope; `rate-limited` carries `retryAfter` (seconds) inside `error`, since a tool answer has no
 * `Retry-After` header; a replay (the stored answer of an earlier call with the same key) adds `"replayed": true` beside the body,
 * where REST has the `Idempotent-Replayed` header. Nothing else is added or dropped.
 */
export function writeResult(result: Pick<WriteResult, 'status' | 'body' | 'replayed' | 'retryAfter'>): ToolResult {
  const failed = result.status >= 400
  let sent: Record<string, unknown> = result.body
  if (failed && result.retryAfter !== undefined && typeof sent.error === 'object' && sent.error !== null) {
    sent = { ...sent, error: { ...(sent.error as Record<string, unknown>), retryAfter: result.retryAfter } }
  }
  // `replayed` is a top-level key beside the body; no REST success body has a key of that name (one that did would be overwritten here).
  if (result.replayed) sent = { ...sent, replayed: true }
  return { ...(failed ? { isError: true as const } : {}), content: [{ type: 'text', text: JSON.stringify(sent) }] }
}

/** The card's six long texts: what `get_card` may leave out and `get_card_text` returns whole. */
export const LONG_TEXT_FIELDS = ['problem', 'technicalApproach', 'testPlan', 'qaPlan', 'releaseNotes', 'designNotes'] as const
export type LongTextField = (typeof LONG_TEXT_FIELDS)[number]

export type OmittedText = { omitted: true; chars: number }

/**
 * The card as `get_card` answers it (decision 61). The card's own fields are never cut: while the card without its criteria and its
 * thread serializes to at most `coreBytes` it goes whole. Above that (a card can reach 290,909 bytes of fields), each of the six long
 * texts is replaced by `{ omitted: true, chars }` and `textsOmitted` lists their keys; `get_card_text` returns one whole.
 */
export function cardAnswer(out: CardOut, coreBytes: number = MCP_CARD_CORE_BYTES): unknown {
  const { criteria: _criteria, ...core } = out.card
  if (jsonBytes(core) <= coreBytes) return out
  const card: Record<string, unknown> = { ...out.card }
  for (const field of LONG_TEXT_FIELDS) card[field] = { omitted: true, chars: out.card[field].length } satisfies OmittedText
  return { ...out, card, textsOmitted: [...LONG_TEXT_FIELDS] }
}

/** The bytes a model reads for a `get_card` answer: the data sentence and the JSON, as `dataResult` sends them. */
export const cardSentBytes = (out: CardOut): number => Buffer.byteLength(DATA_PREFACE) + jsonBytes(cardAnswer(out))

/** Room kept back for what a cut adds: a criteria cursor and `hasEarlier` turning true, a comma or two. */
const CUT_RESERVE_BYTES = 256

/**
 * The budget for a second read of the card when its first answer (made with `MCP_READ_BUDGET`) is over `maxBytes`, or `null` when
 * it is not. The card's own fields, shaped as `cardAnswer` shapes them, come first; the criteria part and then the thread part take
 * what is left, never more than their `MCP_READ_BUDGET` limits. The shaping keeps one criterion whatever the budget (so the
 * way on is named) and may keep no entry of the thread, so a card whose own fields are over the target still comes back over it:
 * that is the residual case, measured by `answer-size.test.ts` and written in the spec. Pure.
 */
export function cardBudgetFor(first: CardOut, maxBytes: number = MCP_GET_CARD_BYTES): ReadBudget | null {
  if (cardSentBytes(first) <= maxBytes) return null
  const bare: CardOut = { card: { ...first.card, criteria: [] }, thread: { ...first.thread, entries: [] } }
  const room = Math.max(0, maxBytes - cardSentBytes(bare) - CUT_RESERVE_BYTES)
  const criteriaBudget = Math.min(MCP_READ_BUDGET.cardCriteriaBytes, room)
  const criteriaUsed = Math.min(jsonBytes(first.card.criteria), criteriaBudget)
  const threadBudget = Math.min(MCP_READ_BUDGET.cardThreadBytes, Math.max(0, room - criteriaUsed))
  return { pageBytes: MCP_READ_BUDGET.pageBytes, cardCriteriaBytes: criteriaBudget, cardThreadBytes: threadBudget }
}
