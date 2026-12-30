import { errorBody } from '@/lib/agent-auth/responses'
import { detailsOf, edgeResponse, messageFor, type ApiRefusal, type EdgeCode, type Operation } from '../errors'
import { jsonBytes } from '../budget'
import { MCP_CARD_CORE_BYTES } from '../read-limits'
import type { CardOut } from '../shape'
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
