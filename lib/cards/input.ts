import { z } from 'zod'
import { isWellFormed, tooLong, visibleText } from '@/lib/visible-text'
import { hasVisibleCharacter } from './workflow'
import {
  BLOCK_REASON_MAX,
  BRANCH_MAX,
  CARD_TYPES,
  COMMIT_SHA_MAX,
  COMMIT_SHA_MIN,
  CRITERION_TEXT_MAX,
  HANDOFF_TEXT_MAX,
  LONG_TEXT_MAX,
  PRIORITIES,
  TITLE_MAX,
  URL_MAX,
  VERSION_MAX,
} from './limits'

export type FieldName =
  | 'title'
  | 'type'
  | 'priority'
  | 'problem'
  | 'technicalApproach'
  | 'testPlan'
  | 'qaPlan'
  | 'releaseNotes'
  | 'designNotes'
  | 'touchesUi'
  | 'securityRelevant'
  | 'branch'
  | 'prUrl'
  | 'stagingUrl'
  | 'commitSha'
  | 'text'
  | 'reason'
  | 'baseVersion'
  | 'from'
  | 'to'
  | 'note'
  | 'verified'
  | 'notVerified'
  | 'changesMade'
  | 'nextStep'
  | 'confirmReturn'
export type FieldErrors = Partial<Record<FieldName, string>>
export type Parsed<T> = { ok: true; data: T } | { ok: false; fields: FieldErrors }

export const LONG_TEXT_FIELDS = ['problem', 'technicalApproach', 'testPlan', 'qaPlan', 'releaseNotes', 'designNotes'] as const
export type LongTextField = (typeof LONG_TEXT_FIELDS)[number]
export type CardType = (typeof CARD_TYPES)[number]
export type Priority = 'high' | 'medium' | 'low' | null

// ---------------------------------------------------------------- shared rules

/** A textarea posts `\r\n`; the limit must count what is stored, so line breaks are `\n` before anything else. */
export const normalizeLineBreaks = (v: string) => v.replace(/\r\n?/g, '\n')

// Control characters other than newline and tab (U+0000 to U+0008, U+000B to U+001F, U+007F to U+009F).
// NUL is among them: Postgres text cannot hold it.
const CONTROL = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/

/**
 * Plain multi-line text: line breaks turned into `\n`, ends trimmed, inner line breaks and spaces kept.
 * 1 to `max` characters when `required`, else 0 to `max`. Length is counted in code points like Postgres.
 */
export function plainText(opts: { max: number; required?: string }) {
  let s = z
    .string({ error: opts.required ?? 'Enter text' })
    .transform((v) => normalizeLineBreaks(v).trim())
    .refine(isWellFormed, 'Remove the invalid characters')
    .refine((v) => !CONTROL.test(v), 'Remove the control characters')
  if (opts.required) s = s.refine((v) => v.length > 0, opts.required)
  return s.refine((v) => !tooLong(v, opts.max), `Use ${opts.max} characters or fewer`)
}

const orEmpty = (v: unknown) => (v === undefined || v === null ? '' : v)
const asRecord = (v: unknown) => (typeof v === 'object' && v !== null ? (v as Record<string, unknown>) : {})

function fieldErrors(error: z.ZodError, known: readonly FieldName[]): FieldErrors {
  const fields: FieldErrors = {}
  for (const issue of error.issues) {
    const key = issue.path[0] as FieldName
    if (known.includes(key) && !fields[key]) fields[key] = issue.message
  }
  return fields
}

function run<T>(schema: z.ZodType<T>, raw: unknown, known: readonly FieldName[]): Parsed<T> {
  const result = schema.safeParse(raw)
  return result.success ? { ok: true, data: result.data } : { ok: false, fields: fieldErrors(result.error, known) }
}

// ---------------------------------------------------------------- identifiers

/** A card or criterion number from an address or a form: a positive integer, or a string of digits. Else null. */
export function parseNumber(value: unknown): number | null {
  const n = typeof value === 'string' && /^[0-9]{1,10}$/.test(value) ? Number(value) : value
  return typeof n === 'number' && Number.isInteger(n) && n >= 1 && n <= VERSION_MAX ? n : null
}

export const BASE_VERSION_ERROR = 'The version is missing or not valid'

/** The version a change is based on: a positive integer (a number, or digits from a form). */
export function parseBaseVersion(value: unknown): Parsed<number> {
  const n = parseNumber(value)
  return n === null ? { ok: false, fields: { baseVersion: BASE_VERSION_ERROR } } : { ok: true, data: n }
}

// ---------------------------------------------------------------- the card's content

const title = visibleText({ max: TITLE_MAX, empty: 'Enter a title', noun: 'title' })
const type = z.enum(CARD_TYPES, { error: 'Choose a type' })
const priority = z
  .enum(PRIORITIES, { error: 'Choose a priority' })
  .transform((p): Priority => (p === 'none' ? null : p))
const longText = plainText({ max: LONG_TEXT_MAX })

/** A checkbox: an unchecked one posts nothing, a checked one `on` (or `true`). */
export const flag = z.preprocess(
  (v) => {
    if (v === undefined || v === null || v === '' || v === false || v === 'false' || v === 'off' || v === '0') return false
    if (v === true || v === 'true' || v === 'on' || v === '1') return true
    return v
  },
  z.boolean({ error: 'Choose yes or no' }),
)

const cardSchema = z.object({
  title,
  type,
  priority,
  problem: longText,
  technicalApproach: longText,
  testPlan: longText,
  qaPlan: longText,
  releaseNotes: longText,
  designNotes: longText,
  touchesUi: flag,
  securityRelevant: flag,
})
export type CardFields = z.infer<typeof cardSchema>
const CARD_KEYS = Object.keys(cardSchema.shape) as FieldName[]

/**
 * What the create and the edit form send. Both take the same set: a title and a type are
 * required; a missing priority is none, a missing text is empty, a missing checkbox is off.
 */
export function parseCardInput(raw: unknown): Parsed<CardFields> {
  const i = asRecord(raw)
  return run(
    cardSchema,
    {
      title: i.title,
      type: i.type,
      priority: orEmpty(i.priority) === '' ? 'none' : i.priority,
      problem: orEmpty(i.problem),
      technicalApproach: orEmpty(i.technicalApproach),
      testPlan: orEmpty(i.testPlan),
      qaPlan: orEmpty(i.qaPlan),
      releaseNotes: orEmpty(i.releaseNotes),
      designNotes: orEmpty(i.designNotes),
      touchesUi: i.touchesUi,
      securityRelevant: i.securityRelevant,
    },
    CARD_KEYS,
  )
}

/** The eleven content fields of a card, in one list (the edit, the partial edit and the freeze rule all use it). */
export const CONTENT_FIELDS = [
  'title',
  'type',
  'priority',
  'problem',
  'technicalApproach',
  'testPlan',
  'qaPlan',
  'releaseNotes',
  'designNotes',
  'touchesUi',
  'securityRelevant',
] as const satisfies readonly (keyof CardFields)[]

const patchSchema = cardSchema.partial()

/**
 * What a partial edit sends: only the content fields present in `raw`, each checked with the same rule as `parseCardInput`.
 * A field that is absent (or `undefined`) is absent from the result. `priority: null` or `''` means none, a null text is empty,
 * as in `parseCardInput`. Unknown keys are ignored (the API's strict schema refuses them at the edge).
 */
export function parseCardPatch(raw: unknown): Parsed<Partial<CardFields>> {
  const i = asRecord(raw)
  const present: Record<string, unknown> = {}
  for (const f of CONTENT_FIELDS) {
    if (!Object.hasOwn(i, f) || i[f] === undefined) continue
    if (f === 'priority') present[f] = orEmpty(i[f]) === '' ? 'none' : i[f]
    else if ((LONG_TEXT_FIELDS as readonly string[]).includes(f)) present[f] = orEmpty(i[f])
    else present[f] = i[f]
  }
  return run(patchSchema, present, CARD_KEYS) as Parsed<Partial<CardFields>>
}

// ---------------------------------------------------------------- links

/** Empty (after trimming) means null. */
const optional = (inner: z.ZodType<string>) =>
  z.preprocess((v) => (v === undefined || v === null || (typeof v === 'string' && v.trim() === '') ? null : v), inner.nullable())

const branch = optional(
  z
    .string({ error: 'Enter a branch name' })
    .trim()
    .refine(isWellFormed, 'Remove the invalid characters')
    .refine((v) => !/[\s\p{Cc}]/u.test(v), 'A branch name has no spaces or line breaks')
    .refine((v) => !tooLong(v, BRANCH_MAX), `Use ${BRANCH_MAX} characters or fewer`),
)

// Stricter than cards_*_url_check (`^https?://[^[:space:]]+$`): no whitespace of any kind and no control
// characters, so what passes here always passes there.
const url = optional(
  z
    .string({ error: 'Enter a web address' })
    .trim()
    .refine(isWellFormed, 'Remove the invalid characters')
    .refine((v) => !tooLong(v, URL_MAX), `Use ${URL_MAX} characters or fewer`)
    .refine((v) => /^https?:\/\/[^\s\p{Cc}]+$/u.test(v), 'Enter a web address that starts with http:// or https:// and has no spaces'),
)

const lowerAscii = (v: string) => v.replace(/[A-Z]/g, (c) => c.toLowerCase())
const commitSha = optional(
  z
    .string({ error: 'Enter a commit' })
    .trim()
    .transform(lowerAscii)
    .refine(
      (v) => new RegExp(`^[0-9a-f]{${COMMIT_SHA_MIN},${COMMIT_SHA_MAX}}$`).test(v),
      `Use ${COMMIT_SHA_MIN} to ${COMMIT_SHA_MAX} letters a to f and numbers`,
    ),
)

const linksSchema = z.object({ branch, prUrl: url, stagingUrl: url, commitSha })
export type LinkFields = z.infer<typeof linksSchema>
const LINK_KEYS = Object.keys(linksSchema.shape) as FieldName[]

/** Branch, pull request, staging URL and commit. Empty means null. */
export function parseLinksInput(raw: unknown): Parsed<LinkFields> {
  const i = asRecord(raw)
  return run(linksSchema, { branch: i.branch, prUrl: i.prUrl, stagingUrl: i.stagingUrl, commitSha: i.commitSha }, LINK_KEYS)
}

// ---------------------------------------------------------------- criteria and blocking

const criterionSchema = z.object({ text: plainText({ max: CRITERION_TEXT_MAX, required: 'Enter the criterion' }) })
/** The text of an acceptance criterion: 1 to 2000 characters. */
export function parseCriterionInput(raw: unknown): Parsed<{ text: string }> {
  return run(criterionSchema, { text: asRecord(raw).text }, ['text'])
}

const blockSchema = z.object({ reason: plainText({ max: BLOCK_REASON_MAX, required: 'Enter a reason' }) })
/** The reason a card is blocked: 1 to 2000 characters. */
export function parseBlockInput(raw: unknown): Parsed<{ reason: string }> {
  return run(blockSchema, { reason: asRecord(raw).reason }, ['reason'])
}

// ---------------------------------------------------------------- workflow

const STAGE_KEY = /^[a-z0-9]+(-[a-z0-9]+)*$/

/** Optional plain text of at most `max` characters; empty, white space or invisible characters only means null. */
const optionalText = (max: number) =>
  z.preprocess(
    (v) => (v === undefined || v === null || (typeof v === 'string' && !hasVisibleCharacter(v)) ? null : v),
    plainText({ max }).nullable(),
  )

const moveSchema = z.object({
  from: z
    .string({ error: 'The stage the card was in is missing' })
    .trim()
    .refine((v) => v.length <= 40 && STAGE_KEY.test(v), 'The stage the card was in is missing'),
  to: z
    .string({ error: 'Choose a stage' })
    .trim()
    .refine((v) => v.length <= 40 && STAGE_KEY.test(v), 'Choose a stage'),
  note: optionalText(BLOCK_REASON_MAX),
  verified: optionalText(HANDOFF_TEXT_MAX),
  notVerified: optionalText(HANDOFF_TEXT_MAX),
  changesMade: optionalText(HANDOFF_TEXT_MAX),
  nextStep: optionalText(HANDOFF_TEXT_MAX),
})
export type MoveFields = {
  from: string
  to: string
  /** The handoff's summary. */
  note: string | null
  verified: string | null
  notVerified: string | null
  changesMade: string | null
  nextStep: string | null
}
/**
 * A hand move: the key of the stage the caller saw the card in (`from`), the key of the target stage and the handoff
 * texts. All five texts are optional plain text, empty (or only white space) meaning none: the summary `note` is 1 to
 * 2000 characters, and `verified`, `notVerified`, `changesMade` and `nextStep` 1 to 5000. Whether an agent's move needs
 * them is not decided here (`missingHandoffFields`).
 */
export function parseMoveInput(raw: unknown): Parsed<MoveFields> {
  const i = asRecord(raw)
  return run(
    moveSchema,
    { from: i.from, to: i.to, note: i.note, verified: i.verified, notVerified: i.notVerified, changesMade: i.changesMade, nextStep: i.nextStep },
    ['from', 'to', 'note', 'verified', 'notVerified', 'changesMade', 'nextStep'],
  )
}

/** The reason a card is sent back: the same rule as the block reason, stored as the history note. */
export function parseSendBackInput(raw: unknown): Parsed<{ reason: string }> {
  return parseBlockInput(raw)
}

const confirmSchema = z.object({ confirmReturn: flag })
/** The caller's confirmation that a change may send an approved card back to Refining. Missing means no. */
export function parseConfirmReturn(raw: unknown): Parsed<boolean> {
  const r = run(confirmSchema, { confirmReturn: asRecord(raw).confirmReturn }, ['confirmReturn'])
  return r.ok ? { ok: true, data: r.data.confirmReturn } : r
}
