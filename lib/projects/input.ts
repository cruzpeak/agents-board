import { z } from 'zod'
import { tooLong, visibleText } from '@/lib/visible-text'
import { DESCRIPTION_MAX, NAME_MAX, RESERVED_SLUGS, SLUG_MAX } from './limits'
import { suggestSlug } from './slug'

export type FieldName = 'name' | 'slug' | 'description'
export type FieldErrors = Partial<Record<FieldName, string>>

const name = visibleText({ max: NAME_MAX, empty: 'Enter a name' })

const slug = z
  .string({ error: 'Enter a slug' })
  .trim()
  .min(1, 'Enter a slug')
  .refine((v) => !tooLong(v, SLUG_MAX), `Use ${SLUG_MAX} characters or fewer`)
  .regex(/^[a-z0-9]+(-[a-z0-9]+)*$/, 'Use lowercase letters, numbers and single hyphens, for example my-project')
  .refine((v) => !(RESERVED_SLUGS as readonly string[]).includes(v), 'That slug is reserved')

// Browsers submit the new lines of a textarea as \r\n while `maxLength` counts them as one,
// so they are stored and counted as \n.
const lineBreaks = (v: string) => v.replace(/\r\n?/g, '\n')

const description = z
  .string({ error: 'Enter a description' })
  .transform((v) => lineBreaks(v).trim())
  .refine((v) => !tooLong(v, DESCRIPTION_MAX), `Use ${DESCRIPTION_MAX} characters or fewer`)
  // Postgres text cannot hold a NUL character.
  .refine((v) => !v.includes('\u0000'), 'Remove the null character')

export type Parsed<T> = { ok: true; data: T } | { ok: false; fields: FieldErrors }

function run<T>(schema: z.ZodType<T>, raw: unknown): Parsed<T> {
  const result = schema.safeParse(raw)
  if (result.success) return { ok: true, data: result.data }
  const fields: FieldErrors = {}
  for (const issue of result.error.issues) {
    const key = issue.path[0]
    if ((key === 'name' || key === 'slug' || key === 'description') && !fields[key]) fields[key] = issue.message
  }
  return { ok: false, fields }
}

const createSchema = z.object({ name, slug, description })
const renameSchema = z.object({ name, description })

export type CreateInput = z.infer<typeof createSchema>
export type RenameInput = z.infer<typeof renameSchema>

const text = (v: unknown) => (typeof v === 'string' ? v : '')
const asRecord = (v: unknown) => (typeof v === 'object' && v !== null ? (v as Record<string, unknown>) : {})

/**
 * Checks what the create form sends. An empty slug is filled in from the name
 * (so the form also works without JavaScript, where the suggestion is not
 * shown); a missing description becomes empty. Anything that is not a string is refused.
 */
export function parseCreateInput(raw: unknown): Parsed<CreateInput> {
  const input = asRecord(raw)
  const blankSlug = input.slug === undefined || (typeof input.slug === 'string' && input.slug.trim() === '')
  return run(createSchema, {
    name: input.name,
    slug: blankSlug ? suggestSlug(text(input.name).trim()) : input.slug,
    description: input.description ?? '',
  })
}

/** Checks what the rename form sends. A slug in the input is ignored: it never changes. */
export function parseRenameInput(raw: unknown): Parsed<RenameInput> {
  const input = asRecord(raw)
  return run(renameSchema, { name: input.name, description: input.description ?? '' })
}
