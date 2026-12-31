import { z } from 'zod'
import { CARD_TYPES, OPTIONS_MAX, OPTIONS_MIN, VERSION_MAX } from '@/lib/cards/limits'
import { HANDLE_PATTERN } from '@/lib/members/limits'
import { ROLE_KEY_MAX, ROLE_KEY_PATTERN } from '@/lib/threads/input'

// The bodies of the REST API's writes (specs/features/agents.md, "Writes"). Pure: no database and no `server-only`. Every body goes through
// `refuseDangerousKeys`, then a strict zod object (an unknown field is refused, JSON types only), and the output is a plain object
// that a write op copies from FIELD BY FIELD: the parsed body is never spread into another object or passed whole to the data layer.
// Error messages are fixed text per field; zod's own text (which can quote the input) is never used.

const SAFE_NAME = /^[A-Za-z0-9_.-]{1,40}$/
const DANGEROUS = new Set(['__proto__', 'constructor', 'prototype'])
export const MAX_DEPTH = 8

export type BodyFields = Record<string, string>
export type Parsed<T> = { ok: true; value: T } | { ok: false; fields: BodyFields }

/**
 * Walks every object and array of a parsed body, iteratively (a 64 KB body can nest about 32,000 levels, which recursion would not
 * survive). An object key named `__proto__`, `constructor` or `prototype` at any depth, or nesting deeper than 8, refuses the body.
 */
export function refuseDangerousKeys(value: unknown): BodyFields | null {
  const stack: { v: unknown; depth: number }[] = [{ v: value, depth: 1 }]
  while (stack.length > 0) {
    const { v, depth } = stack.pop()!
    if (typeof v !== 'object' || v === null) continue
    if (depth > MAX_DEPTH) return { body: 'The body is nested too deeply.' }
    if (Array.isArray(v)) {
      for (const item of v) stack.push({ v: item, depth: depth + 1 })
      continue
    }
    for (const key of Object.keys(v)) {
      if (DANGEROUS.has(key)) return { body: 'This field name is not allowed.' }
      stack.push({ v: (v as Record<string, unknown>)[key], depth: depth + 1 })
    }
  }
  return null
}

type Spec<S extends z.ZodType> = { schema: S; messages: Record<string, string>; fields: readonly string[] }

function parseWith<S extends z.ZodType>(spec: Spec<S>, raw: Record<string, unknown>): Parsed<z.output<S>> {
  const dangerous = refuseDangerousKeys(raw)
  if (dangerous) return { ok: false, fields: dangerous }
  const result = spec.schema.safeParse(raw)
  if (result.success) return { ok: true, value: result.data }
  const fields: BodyFields = {}
  const takes = spec.fields.length === 0 ? 'This path takes the empty object {}.' : `This path takes: ${spec.fields.join(', ')}.`
  for (const issue of result.error.issues) {
    if (issue.code === 'unrecognized_keys') {
      // An unknown key INSIDE a nested object (`to`, an item of `options`) belongs to that field, not to the body: the field's own
      // fixed message says what it takes.
      const top = issue.path[0]
      if (typeof top === 'string' && spec.messages[top] !== undefined) {
        if (fields[top] === undefined) fields[top] = spec.messages[top]!
        continue
      }
      if (fields.body === undefined) {
        const name = issue.keys[0]
        fields.body = typeof name === 'string' && SAFE_NAME.test(name) ? `Unknown field "${name}". ${takes}` : `Unknown field. ${takes}`
      }
      continue
    }
    const name = issue.path[0]
    if (typeof name === 'string' && spec.messages[name] !== undefined && fields[name] === undefined) fields[name] = spec.messages[name]!
    else if (fields.body === undefined) fields.body = 'The body is not valid.'
  }
  return { ok: false, fields }
}

const text = z.string()

// ---------------------------------------------------------------- POST /cards

const CARD_TEXT_FIELDS = ['problem', 'technicalApproach', 'testPlan', 'qaPlan', 'releaseNotes', 'designNotes'] as const

const createCardSchema = z.strictObject({
  title: text,
  type: z.enum(CARD_TYPES),
  priority: z.enum(['high', 'medium', 'low']).nullable().default(null),
  problem: text.default(''),
  technicalApproach: text.default(''),
  testPlan: text.default(''),
  qaPlan: text.default(''),
  releaseNotes: text.default(''),
  designNotes: text.default(''),
  touchesUi: z.boolean().default(false),
  securityRelevant: z.boolean().default(false),
})

export type CreateCardBody = z.output<typeof createCardSchema>

const CREATE_CARD: Spec<typeof createCardSchema> = {
  schema: createCardSchema,
  fields: Object.keys(createCardSchema.shape),
  messages: {
    title: 'Give the title as a string.',
    type: `Give one of ${CARD_TYPES.join(', ')}.`,
    priority: 'Give high, medium, low or null.',
    ...Object.fromEntries(CARD_TEXT_FIELDS.map((f) => [f, 'Give the text as a string.'])),
    touchesUi: 'Give true or false.',
    securityRelevant: 'Give true or false.',
  },
}

export const parseCreateCardBody = (raw: Record<string, unknown>) => parseWith(CREATE_CARD, raw)

// ---------------------------------------------------------------- POST /cards/{n}/messages

const commentSchema = z.strictObject({ body: text })
export type CommentBody = z.output<typeof commentSchema>

const COMMENT: Spec<typeof commentSchema> = {
  schema: commentSchema,
  fields: Object.keys(commentSchema.shape),
  messages: { body: 'Give the text as a string.' },
}

export const parseCommentBody = (raw: Record<string, unknown>) => parseWith(COMMENT, raw)

// ---------------------------------------------------------------- card writes (task A7b1)

/** The card version the agent read: a whole number from 1 to the largest `cards.version`. */
const baseVersion = z.number().int().min(1).max(VERSION_MAX)
const BASE_VERSION_MESSAGE = 'Give the card version you read, as a whole number.'
const confirmReturn = z.boolean().default(false)

// PATCH /cards/{n}: only what is sent changes. `priority: null` clears the priority; no other field takes null.
const editCardSchema = z.strictObject({
  baseVersion,
  title: text.optional(),
  type: z.enum(CARD_TYPES).optional(),
  priority: z.enum(['high', 'medium', 'low']).nullable().optional(),
  problem: text.optional(),
  technicalApproach: text.optional(),
  testPlan: text.optional(),
  qaPlan: text.optional(),
  releaseNotes: text.optional(),
  designNotes: text.optional(),
  touchesUi: z.boolean().optional(),
  securityRelevant: z.boolean().optional(),
  confirmReturn,
})
export type EditCardBody = z.output<typeof editCardSchema>

const EDIT_CARD: Spec<typeof editCardSchema> = {
  schema: editCardSchema,
  fields: Object.keys(editCardSchema.shape),
  messages: {
    baseVersion: BASE_VERSION_MESSAGE,
    title: 'Give the title as a string.',
    type: `Give one of ${CARD_TYPES.join(', ')}.`,
    priority: 'Give high, medium, low or null.',
    ...Object.fromEntries(CARD_TEXT_FIELDS.map((f) => [f, 'Give the text as a string ("" clears it).'])),
    touchesUi: 'Give true or false.',
    securityRelevant: 'Give true or false.',
    confirmReturn: 'Give true or false.',
  },
}

const EDIT_CONTENT_FIELDS = ['title', 'type', 'priority', ...CARD_TEXT_FIELDS, 'touchesUi', 'securityRelevant'] as const

export function parseEditCardBody(raw: Record<string, unknown>): Parsed<EditCardBody> {
  const r = parseWith(EDIT_CARD, raw)
  if (!r.ok) return r
  // The edge rule, after the schema: a patch of nothing is a mistake, not a request.
  if (EDIT_CONTENT_FIELDS.every((f) => r.value[f] === undefined)) return { ok: false, fields: { body: 'Send at least one field to change.' } }
  return r
}

// PUT /cards/{n}/links: a PUT replaces the set, so all four keys are required; null clears one.
const linkText = z.string().nullable()
const linksSchema = z.strictObject({ baseVersion, branch: linkText, prUrl: linkText, stagingUrl: linkText, commitSha: linkText })
export type LinksBody = z.output<typeof linksSchema>

const LINKS: Spec<typeof linksSchema> = {
  schema: linksSchema,
  fields: Object.keys(linksSchema.shape),
  messages: {
    baseVersion: BASE_VERSION_MESSAGE,
    ...Object.fromEntries(['branch', 'prUrl', 'stagingUrl', 'commitSha'].map((f) => [f, 'Give a string, or null to clear it.'])),
  },
}

export const parseLinksBody = (raw: Record<string, unknown>) => parseWith(LINKS, raw)

// POST /cards/{n}/criteria and PATCH /cards/{n}/criteria/{k}
const criterionSchema = z.strictObject({ baseVersion, text, confirmReturn })
export type CriterionBody = z.output<typeof criterionSchema>

const CRITERION: Spec<typeof criterionSchema> = {
  schema: criterionSchema,
  fields: Object.keys(criterionSchema.shape),
  messages: { baseVersion: BASE_VERSION_MESSAGE, text: 'Give the criterion as a string.', confirmReturn: 'Give true or false.' },
}

export const parseCriterionBody = (raw: Record<string, unknown>) => parseWith(CRITERION, raw)

// DELETE /cards/{n}/criteria/{k}: a JSON body like every write (specs/features/agents.md, "Writes").
const removeCriterionSchema = z.strictObject({ baseVersion, confirmReturn })
export type RemoveCriterionBody = z.output<typeof removeCriterionSchema>

const REMOVE_CRITERION: Spec<typeof removeCriterionSchema> = {
  schema: removeCriterionSchema,
  fields: Object.keys(removeCriterionSchema.shape),
  messages: { baseVersion: BASE_VERSION_MESSAGE, confirmReturn: 'Give true or false.' },
}

export const parseRemoveCriterionBody = (raw: Record<string, unknown>) => parseWith(REMOVE_CRITERION, raw)

// POST /cards/{n}/move: no base version; `from` is the staleness check (the stage the agent saw the card in).
const handoffText = z.string().nullable().default(null)
const moveSchema = z.strictObject({
  from: z.string(),
  to: z.string(),
  note: handoffText,
  verified: handoffText,
  notVerified: handoffText,
  changesMade: handoffText,
  nextStep: handoffText,
})
export type MoveBody = z.output<typeof moveSchema>

const MOVE: Spec<typeof moveSchema> = {
  schema: moveSchema,
  fields: Object.keys(moveSchema.shape),
  messages: {
    from: 'Give the key of the stage the card is in.',
    to: 'Give the key of the stage to move to.',
    ...Object.fromEntries(['note', 'verified', 'notVerified', 'changesMade', 'nextStep'].map((f) => [f, 'Give the text as a string, or null.'])),
  },
}

export const parseMoveBody = (raw: Record<string, unknown>) => parseWith(MOVE, raw)

// POST /cards/{n}/block
const blockSchema = z.strictObject({ reason: text })
export type BlockBody = z.output<typeof blockSchema>

const BLOCK: Spec<typeof blockSchema> = {
  schema: blockSchema,
  fields: Object.keys(blockSchema.shape),
  messages: { reason: 'Give the reason as a string.' },
}

export const parseBlockBody = (raw: Record<string, unknown>) => parseWith(BLOCK, raw)

// ---------------------------------------------------------------- question and Decision writes (task A7b2)

// POST /cards/{n}/questions: `to` is exactly one of `{ user: <handle> }` or `{ role: <role key> }`, in the lowercase the database stores
// (`users_handle_format_check`, `project_roles_key_check`). A value that could not be a handle or a key at all is `fields.to`; a
// well-formed one that names nobody is the data layer's `bad-addressee`, the same bytes for every reason.
const handleName = z.string().regex(HANDLE_PATTERN)
const roleKeyName = z.string().max(ROLE_KEY_MAX).regex(ROLE_KEY_PATTERN)
const questionSchema = z.strictObject({
  body: text,
  blocking: z.boolean().default(false),
  to: z.union([z.strictObject({ user: handleName }), z.strictObject({ role: roleKeyName })]),
})
export type QuestionBody = z.output<typeof questionSchema>

const QUESTION: Spec<typeof questionSchema> = {
  schema: questionSchema,
  fields: Object.keys(questionSchema.shape),
  messages: {
    body: 'Give the text as a string.',
    blocking: 'Give true or false.',
    to: 'Give to as {"user": "<handle>"} or {"role": "<role key>"}.',
  },
}

export const parseQuestionBody = (raw: Record<string, unknown>) => parseWith(QUESTION, raw)

// POST /cards/{n}/questions/{m}/answer
export const parseAnswerBody = parseCommentBody

// POST /cards/{n}/decisions: 2 to 4 options IN ORDER (position = index + 1), and the position of the recommended one.
const decisionSchema = z.strictObject({
  context: text,
  blocking: z.boolean().default(false),
  options: z.array(z.strictObject({ label: text, tradeOff: text })).min(OPTIONS_MIN).max(OPTIONS_MAX),
  recommended: z.number().int().min(1).max(OPTIONS_MAX),
})
export type DecisionBody = z.output<typeof decisionSchema>

const DECISION: Spec<typeof decisionSchema> = {
  schema: decisionSchema,
  fields: Object.keys(decisionSchema.shape),
  messages: {
    context: 'Give the context as a string.',
    blocking: 'Give true or false.',
    options: `Give ${OPTIONS_MIN} to ${OPTIONS_MAX} options, each {"label": "...", "tradeOff": "..."}.`,
    recommended: `Give the position (1 to ${OPTIONS_MAX}) of the recommended option.`,
  },
}

export const parseDecisionBody = (raw: Record<string, unknown>) => parseWith(DECISION, raw)

// POST /cards/{n}/unblock (and the withdrawals of task A7b2): exactly `{}`.
const emptySchema = z.strictObject({})

const EMPTY: Spec<typeof emptySchema> = { schema: emptySchema, fields: [], messages: {} }

export const parseEmptyBody = (raw: Record<string, unknown>) => parseWith(EMPTY, raw)

/**
 * The strict schema of each body, for the MCP tools to declare as their `inputSchema` (`z.toJSONSchema`), so the schema a client
 * is shown is the one the parse functions above enforce. Read only: parsing is always through the `parse…Body` functions.
 */
export const BODY_SCHEMAS = {
  createCard: createCardSchema,
  comment: commentSchema,
  editCard: editCardSchema,
  links: linksSchema,
  criterion: criterionSchema,
  removeCriterion: removeCriterionSchema,
  move: moveSchema,
  block: blockSchema,
  question: questionSchema,
  decision: decisionSchema,
  empty: emptySchema,
} as const
