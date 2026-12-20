import { z } from 'zod'
import { flag, parseNumber, plainText } from '@/lib/cards/input'
import { DECISION_CONTEXT_MAX, ENTRY_BODY_MAX, OPTION_LABEL_MAX, OPTION_TRADE_OFF_MAX, OPTIONS_MAX, OPTIONS_MIN } from '@/lib/cards/limits'
import { hasVisibleCharacter } from '@/lib/cards/workflow'
import { HANDLE_PATTERN } from '@/lib/members/limits'
import { parseUuid } from '@/lib/uuid'
import { visibleText } from '@/lib/visible-text'

// Validation of what a person or an agent sends to the thread. No database: the rules that need one (the
// addressee is a member of the project, the question is open) are in data.ts.

export type OptionFieldName = `option${1 | 2 | 3 | 4}` | `option${1 | 2 | 3 | 4}TradeOff`
export type ThreadFieldName =
  | 'body'
  | 'blocking'
  | 'to'
  | 'question'
  | 'entry'
  | 'context'
  | 'options'
  | 'recommended'
  | 'decision'
  | 'option'
  | OptionFieldName
export type ThreadFieldErrors = Partial<Record<ThreadFieldName, string>>
export type Parsed<T> = { ok: true; data: T } | { ok: false; fields: ThreadFieldErrors }

export const BODY_EMPTY = 'Write something'
export const TO_MISSING = 'Choose who the question is for'
export const QUESTION_MISSING = 'Choose the question to answer'
export const ENTRY_MISSING = 'Choose an entry'

/**
 * A message's text: plain multi-line text, line breaks as `\n`, ends trimmed, 1 to 10,000 characters, with at least one
 * visible character by the rule of the handoff texts (`hasVisibleCharacter`: not white space, not a format character, not a blank
 * filler such as U+2800 or U+3164). The database only refuses text of white space, so this is the stricter check.
 */
const body = plainText({ max: ENTRY_BODY_MAX, required: BODY_EMPTY }).refine(hasVisibleCharacter, BODY_EMPTY)

const orEmpty = (v: unknown) => (v === undefined || v === null ? '' : v)
const asRecord = (v: unknown) => (typeof v === 'object' && v !== null ? (v as Record<string, unknown>) : {})

function run<T>(schema: z.ZodType<T>, raw: unknown, known: readonly ThreadFieldName[]): Parsed<T> {
  const result = schema.safeParse(raw)
  if (result.success) return { ok: true, data: result.data }
  const fields: ThreadFieldErrors = {}
  for (const issue of result.error.issues) {
    const key = issue.path[0] as ThreadFieldName
    if (known.includes(key) && !fields[key]) fields[key] = issue.message
  }
  return { ok: false, fields }
}

/** What a comment sends: `{ body }`. */
export function parseCommentInput(raw: unknown): Parsed<{ body: string }> {
  return run(z.object({ body: z.preprocess(orEmpty, body) }), asRecord(raw), ['body'])
}

export type QuestionInput = { body: string; blocking: boolean; to: { kind: 'user' | 'role'; id: string } }

/**
 * What a question sends: `{ body, blocking, toUserId | toRoleId }`. Exactly one addressee, a uuid; an empty string counts
 * as missing, so a form with two selects can post both and leave one empty.
 */
export function parseQuestionInput(raw: unknown): Parsed<QuestionInput> {
  const r = asRecord(raw)
  const blank = (v: unknown) => v === undefined || v === null || v === ''
  const user = blank(r.toUserId) ? null : parseUuid(r.toUserId)
  const role = blank(r.toRoleId) ? null : parseUuid(r.toRoleId)
  const parsed = run(z.object({ body: z.preprocess(orEmpty, body), blocking: flag }), r, ['body', 'blocking'])
  const fields: ThreadFieldErrors = parsed.ok ? {} : parsed.fields
  const exactlyOne = (user !== null) !== (role !== null) && (blank(r.toUserId) || blank(r.toRoleId))
  if (!exactlyOne) fields.to = TO_MISSING
  if (!parsed.ok || fields.to) return { ok: false, fields }
  return { ok: true, data: { ...parsed.data, to: user ? { kind: 'user', id: user } : { kind: 'role', id: role! } } }
}

/** A role key as the database stores it (`project_roles_key_check`): lowercase words joined by single hyphens, at most 40 characters. */
export const ROLE_KEY_PATTERN = /^[a-z0-9]+(-[a-z0-9]+)*$/
export const ROLE_KEY_MAX = 40

export type AddresseeRef = { kind: 'user'; handle: string } | { kind: 'role'; key: string }
export type QuestionToInput = { body: string; blocking: boolean; to: AddresseeRef }

/**
 * A question addressed by handle or role key (the API's way; the browser sends ids to `parseQuestionInput`). `to` is `{ kind:
 * 'user', handle }` or `{ kind: 'role', key }`; a handle must be one the database could store (`HANDLE_PATTERN`, lowercase) and a key
 * likewise, anything else is `fields.to`. Whether it names a member or a role of the project is the data layer's question.
 */
export function parseQuestionToInput(raw: unknown): Parsed<QuestionToInput> {
  const r = asRecord(raw)
  const parsed = run(z.object({ body: z.preprocess(orEmpty, body), blocking: flag }), r, ['body', 'blocking'])
  const fields: ThreadFieldErrors = parsed.ok ? {} : parsed.fields
  const to = asRecord(r.to)
  const keys = Object.keys(to)
  const user = to.kind === 'user' && typeof to.handle === 'string' && HANDLE_PATTERN.test(to.handle) && keys.length === 2
  const role = to.kind === 'role' && typeof to.key === 'string' && to.key.length <= ROLE_KEY_MAX && ROLE_KEY_PATTERN.test(to.key) && keys.length === 2
  if (!user && !role) fields.to = TO_MISSING
  if (!parsed.ok || fields.to) return { ok: false, fields }
  return { ok: true, data: { ...parsed.data, to: user ? { kind: 'user', handle: to.handle as string } : { kind: 'role', key: to.key as string } } }
}

/** What an answer sends: `{ question, body }`; `question` is the number of the question's entry in the card (`m5` is 5). */
export function parseAnswerInput(raw: unknown): Parsed<{ question: number; body: string }> {
  const r = asRecord(raw)
  const question = parseNumber(r.question)
  const parsed = run(z.object({ body: z.preprocess(orEmpty, body) }), r, ['body'])
  const fields: ThreadFieldErrors = parsed.ok ? {} : parsed.fields
  if (question === null) fields.question = QUESTION_MISSING
  if (!parsed.ok || question === null) return { ok: false, fields }
  return { ok: true, data: { question, body: parsed.data.body } }
}

/** The number of an entry in its card, from an address or a form. */
export function parseEntryNumber(raw: unknown, field: 'question' | 'entry' | 'decision' = 'entry'): Parsed<number> {
  const n = parseNumber(raw)
  const message = field === 'question' ? QUESTION_MISSING : field === 'decision' ? DECISION_MISSING : ENTRY_MISSING
  return n === null ? { ok: false, fields: { [field]: message } } : { ok: true, data: n }
}

export const CONTEXT_EMPTY = 'Write the context'
export const OPTIONS_COUNT = `Give ${OPTIONS_MIN} to ${OPTIONS_MAX} options`
export const RECOMMENDED_MISSING = 'Choose the recommended option'
export const DECISION_MISSING = 'Choose the Decision'
export const OPTION_MISSING = 'Choose an option'

const context = plainText({ max: DECISION_CONTEXT_MAX, required: CONTEXT_EMPTY }).refine(hasVisibleCharacter, CONTEXT_EMPTY)
const optionLabel = visibleText({ max: OPTION_LABEL_MAX, empty: 'Write the option', noun: 'option' })
const optionTradeOff = visibleText({ max: OPTION_TRADE_OFF_MAX, empty: 'Write its trade-off', noun: 'trade-off' })

export type DecisionInput = {
  context: string
  blocking: boolean
  options: { label: string; tradeOff: string }[]
  /** The position, from 1, of the recommended option. */
  recommended: number
}

/**
 * What a Decision sends: `{ context, blocking, options: [{ label, tradeOff }], recommended }`. The context is Markdown, 1 to 2,000
 * characters with a visible character; 2 to 4 options, each a one-line label (up to 200) and a one-line trade-off (up to 300); the
 * recommended option is a position from 1 to the number of options. Errors of an option are keyed `option1`, `option1TradeOff`,
 * `option2` and so on; a wrong number of options is `options`.
 */
export function parseDecisionInput(raw: unknown): Parsed<DecisionInput> {
  const r = asRecord(raw)
  const fields: ThreadFieldErrors = {}
  const head = run(z.object({ context: z.preprocess(orEmpty, context), blocking: flag }), r, ['context', 'blocking'])
  if (!head.ok) Object.assign(fields, head.fields)

  const list = Array.isArray(r.options) ? (r.options as unknown[]) : null
  const options: { label: string; tradeOff: string }[] = []
  if (list === null || list.length < OPTIONS_MIN || list.length > OPTIONS_MAX) {
    fields.options = OPTIONS_COUNT
  } else {
    list.forEach((item, i) => {
      const o = asRecord(item)
      const n = i + 1
      const label = optionLabel.safeParse(orEmpty(o.label))
      const tradeOff = optionTradeOff.safeParse(orEmpty(o.tradeOff))
      if (!label.success) fields[`option${n}` as OptionFieldName] = label.error.issues[0]!.message
      if (!tradeOff.success) fields[`option${n}TradeOff` as OptionFieldName] = tradeOff.error.issues[0]!.message
      if (label.success && tradeOff.success) options.push({ label: label.data, tradeOff: tradeOff.data })
    })
  }

  const recommended = parseNumber(r.recommended)
  if (recommended === null || recommended > (list?.length ?? OPTIONS_MAX)) {
    fields.recommended = RECOMMENDED_MISSING
  }
  if (Object.keys(fields).length > 0 || !head.ok) return { ok: false, fields }
  return { ok: true, data: { ...head.data, options, recommended: recommended! } }
}

/** What a pick sends: `{ decision, option }`; `decision` is the number of the Decision's entry in the card, `option` its position 1 to 4. */
export function parsePickInput(raw: unknown): Parsed<{ decision: number; option: number }> {
  const r = asRecord(raw)
  const decision = parseNumber(r.decision)
  const option = parseNumber(r.option)
  const fields: ThreadFieldErrors = {}
  if (decision === null) fields.decision = DECISION_MISSING
  if (option === null || option > OPTIONS_MAX) fields.option = OPTION_MISSING
  if (Object.keys(fields).length > 0) return { ok: false, fields }
  return { ok: true, data: { decision: decision!, option: option! } }
}
