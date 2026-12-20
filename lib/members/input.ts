import { z } from 'zod'
import { parseUuid } from '@/lib/uuid'
import { visibleText } from '@/lib/visible-text'
import { AGENT_KIND_MAX, DISPLAY_NAME_MAX, HANDLE_PATTERN, RESERVED_HANDLES, ROLE_IDS_MAX, SLUG_MAX } from './limits'

export type FieldName = 'displayName' | 'handle' | 'agentKind' | 'roleIds'
export type FieldErrors = Partial<Record<FieldName, string>>

export const HANDLE_TAKEN = 'That handle is already taken'
export const HANDLE_IS_ROLE_KEY = 'That handle is the key of a role, so a tag would be ambiguous'
export const ROLES_REQUIRED = 'Choose at least one role'
export const ROLES_NOT_ALLOWED = 'Choose roles of this project that are not archived'

// Identifiers that will come from a form are untrusted: shape first, then the query.
const SLUG = /^[a-z0-9]+(-[a-z0-9]+)*$/

/** The id in canonical lowercase, or null when it is not a UUID. */
export const parseId = parseUuid

/** The slug, or null when it could not be a project slug (so no query is needed). */
export function parseSlug(value: unknown): string | null {
  return typeof value === 'string' && value.length <= SLUG_MAX && SLUG.test(value) ? value : null
}

/**
 * A list of role ids: an array of 1 to ROLE_IDS_MAX UUIDs, duplicates removed.
 * `malformed` (not an array, too many, or an entry that is not a UUID) is treated as
 * "not found" by the callers; `empty` is a field error.
 */
export function parseRoleIds(value: unknown): { ok: true; ids: string[] } | { ok: false; reason: 'malformed' | 'empty' } {
  if (!Array.isArray(value) || value.length > ROLE_IDS_MAX) return { ok: false, reason: 'malformed' }
  const ids: string[] = []
  for (const entry of value) {
    const id = parseId(entry)
    if (!id) return { ok: false, reason: 'malformed' }
    if (!ids.includes(id)) ids.push(id)
  }
  return ids.length === 0 ? { ok: false, reason: 'empty' } : { ok: true, ids }
}

/** Only A to Z are lowercased: `toLowerCase` would also turn the Kelvin sign into a plain k. */
const lowerAscii = (v: string) => v.replace(/[A-Z]/g, (c) => c.toLowerCase())

const displayName = visibleText({ max: DISPLAY_NAME_MAX, empty: 'Enter a name' })
const agentKind = visibleText({ max: AGENT_KIND_MAX, empty: 'Enter a kind, for example grok or claude-code', noun: 'kind' })

export const handleSchema = z
  .string({ error: 'Enter a handle' })
  .trim()
  .min(1, 'Enter a handle')
  .transform(lowerAscii)
  .refine((v) => HANDLE_PATTERN.test(v), 'Use 2 to 32 lowercase letters, numbers, hyphens or underscores, starting and ending with a letter or number')
  .refine((v) => !(RESERVED_HANDLES as readonly string[]).includes(v), 'That handle is reserved')

const addAgentSchema = z.object({ displayName, handle: handleSchema, agentKind })
export type AddAgentFields = z.infer<typeof addAgentSchema>

export type Parsed<T> = { ok: true; data: T } | { ok: false; fields: FieldErrors }

const asRecord = (v: unknown) => (typeof v === 'object' && v !== null ? (v as Record<string, unknown>) : {})

/** Checks the name, handle and kind of a new agent. The role ids are checked by `parseRoleIds`. */
export function parseAddAgentFields(raw: unknown): Parsed<AddAgentFields> {
  const input = asRecord(raw)
  const result = addAgentSchema.safeParse({
    displayName: input.displayName,
    handle: input.handle,
    agentKind: input.agentKind,
  })
  if (result.success) return { ok: true, data: result.data }
  const fields: FieldErrors = {}
  for (const issue of result.error.issues) {
    const key = issue.path[0]
    if ((key === 'displayName' || key === 'handle' || key === 'agentKind') && !fields[key]) fields[key] = issue.message
  }
  return { ok: false, fields }
}
