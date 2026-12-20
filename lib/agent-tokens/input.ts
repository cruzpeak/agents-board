import { z } from 'zod'
import { parseId, parseSlug } from '@/lib/members/input'
import { visibleText } from '@/lib/visible-text'
import { LABEL_MAX } from './limits'

// Input rules for the owner's token functions. The label is a name a person reads, so it uses the shared visible-text
// rule (the one display names use). Identifiers that come from a form are checked for shape by the members parsers.

// The limit is in limits.ts (no imports) so the screen can read it in the browser; it is re-exported here.
export { LABEL_MAX }

export type FieldName = 'label'
export type FieldErrors = Partial<Record<FieldName, string>>

export { parseId, parseSlug }

const label = visibleText({ max: LABEL_MAX, empty: 'Give the token a label', noun: 'label' })

export type Parsed<T> = { ok: true; data: T } | { ok: false; fields: FieldErrors }

/** The label of a new token, trimmed and checked. Anything that is not an object with a string `label` is a field error. */
export function parseCreateTokenFields(raw: unknown): Parsed<{ label: string }> {
  const input = typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : {}
  const result = z.object({ label }).safeParse({ label: input.label })
  if (result.success) return { ok: true, data: result.data }
  const message = result.error.issues[0]?.message ?? 'Give the token a label'
  return { ok: false, fields: { label: message } }
}
