import { z } from 'zod'

// Input rules for scripts/create-user.ts. No `@/` imports: Node runs the
// script directly, without the bundler's path aliases.

// Mirrors users_handle_format_check and users_handle_reserved_check in the migration.
const RESERVED_HANDLES = [
  'product', 'developer', 'qa', 'approver', 'tech-lead', 'security',
  'system', 'owner', 'admin', 'all', 'everyone', 'here', 'me',
]

export const MIN_PASSWORD_LENGTH = 12
// Auth hashes with bcrypt, which only reads the first 72 bytes.
export const MAX_PASSWORD_BYTES = 72

export const ownerFieldSchemas = {
  email: z.string().trim().toLowerCase().pipe(z.email()),
  displayName: z
    .string()
    .trim()
    .min(1, 'Display name is required')
    .max(100, 'Display name is at most 100 characters'),
  handle: z
    .string()
    .trim()
    .regex(/^[a-z0-9][a-z0-9_-]{0,30}[a-z0-9]$/, 'Handle is 2 to 32 characters: a-z, 0-9, - and _, starting and ending with a letter or digit')
    .refine((h) => !RESERVED_HANDLES.includes(h), 'That handle is reserved'),
  password: z
    .string()
    .min(MIN_PASSWORD_LENGTH, `Password must be at least ${MIN_PASSWORD_LENGTH} characters`)
    .refine((p) => new TextEncoder().encode(p).length <= MAX_PASSWORD_BYTES, `Password must be at most ${MAX_PASSWORD_BYTES} bytes`),
}

export type OwnerField = keyof typeof ownerFieldSchemas

/** Returns the cleaned value, or the first problem as plain text (never the value). */
export function checkOwnerField<K extends OwnerField>(
  field: K,
  value: string,
): { ok: true; value: string } | { ok: false; message: string } {
  const result = ownerFieldSchemas[field].safeParse(value)
  if (result.success) return { ok: true, value: result.data }
  const issue = result.error.issues[0]
  return { ok: false, message: issue?.message ?? `Invalid ${field}` }
}

// Values the script needs from the environment. When one is missing on a
// terminal the script asks for it with hidden input, then checks its shape here.
export const SCRIPT_VARIABLES = ['NEXT_PUBLIC_SUPABASE_URL', 'SUPABASE_SECRET_KEY', 'POSTGRES_URL_NON_POOLING'] as const
export type ScriptVariable = (typeof SCRIPT_VARIABLES)[number]

export const SECRET_KEY_PREFIX = 'sb_secret_'
const SECRET_KEY_SHAPE = /^sb_secret_[A-Za-z0-9_-]+$/
const BARE_URL_MESSAGE = 'Paste the bare project URL: https://<project-ref>.supabase.co, with no path, query or fragment'

/** Checks the shape of a script value. The message never contains the value. */
export function checkScriptValue(
  name: ScriptVariable,
  value: string,
): { ok: true } | { ok: false; message: string } {
  const bad = (message: string) => ({ ok: false as const, message })
  if (name === 'SUPABASE_SECRET_KEY') {
    if (value.startsWith(SECRET_KEY_PREFIX) && !SECRET_KEY_SHAPE.test(value)) {
      return bad('The secret key has characters a real key never has. It looks like a masked copy: the dashboard shows the key as dots, so use its copy button instead of selecting the text')
    }
    if (!SECRET_KEY_SHAPE.test(value) || value.length < 20) {
      return bad(`The secret key must start with ${SECRET_KEY_PREFIX} (the new key format, not a legacy service_role key)`)
    }
    return { ok: true }
  }
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return bad(`${name} is not a valid URL`)
  }
  if (name === 'NEXT_PUBLIC_SUPABASE_URL') {
    const local = url.protocol === 'http:' && (url.hostname === '127.0.0.1' || url.hostname === 'localhost') && url.port !== ''
    if (!(url.protocol === 'https:' || local) || !/^[a-z0-9.-]+$/i.test(url.hostname) || url.username !== '' || url.password !== '') {
      return bad('The Supabase URL must look like https://<project-ref>.supabase.co')
    }
    if (/\s/.test(value) || /[?#]/.test(value) || url.pathname !== '/') return bad(BARE_URL_MESSAGE)
    return { ok: true }
  }
  if (url.protocol !== 'postgres:' && url.protocol !== 'postgresql:') return bad('The database URL must start with postgres://')
  if (url.hostname === '') return bad('The database URL has no host')
  if (url.port === '6543') return bad('Port 6543 is the transaction pooler. Use the direct or session connection (port 5432)')
  return { ok: true }
}

/** Host and port of a database URL, and nothing else from it. */
export function databaseTarget(value: string): string {
  const url = new URL(value)
  return `${url.hostname}:${url.port || '5432'}`
}
