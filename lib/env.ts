import 'server-only'
import { z } from 'zod'
import { parseTlsSwitch, TLS_SWITCH_MESSAGE } from './db/connection.ts'

// The one module that reads environment variables. Values are validated when
// first needed (not at import), so build, lint, typecheck and unit tests run
// with no variables set. Error messages name variables, never values.

// DB_TLS_VERIFY: unset, "" or "0" is off, "1" is on, anything else is an error that names the
// variable and not the value (docs/tech/database.md, Certificate check).
const tlsSwitch = z
  .string()
  .optional()
  .refine((v) => parseTlsSwitch(v) !== 'invalid', { message: TLS_SWITCH_MESSAGE })
  .transform((v) => parseTlsSwitch(v) === true)

const databaseSchema = z.object({
  POSTGRES_URL: z.string().min(1),
  DB_TLS_VERIFY: tlsSwitch,
})

// Sign-in needs only the project URL and the publishable key.
const supabaseAuthSchema = z.object({
  NEXT_PUBLIC_SUPABASE_URL: z.url(),
  // The new key format only. A legacy anon key (a JWT) is not accepted.
  NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: z
    .string()
    .min(1)
    .refine((v) => v.startsWith('sb_publishable_'), {
      message: 'must be a publishable key starting with sb_publishable_ (a legacy anon key is not accepted)',
    }),
})

// The secret key stays out of the app: only the owner script uses it.
const ownerScriptSchema = z.object({
  NEXT_PUBLIC_SUPABASE_URL: z.url(),
  SUPABASE_SECRET_KEY: z.string().min(1),
  POSTGRES_URL_NON_POOLING: z.string().min(1),
  DB_TLS_VERIFY: tlsSwitch,
})

function load<T extends z.ZodType>(schema: T, group: string): z.infer<T> {
  const result = schema.safeParse(process.env)
  if (!result.success) {
    // Issue messages are fixed texts from the schemas and never contain the value.
    const problems = [...new Set(result.error.issues.map((i) => (i.code === 'custom' ? `${i.path.join('.')} ${i.message}` : i.path.join('.'))))]
    throw new Error(`Invalid or missing environment variables (${group}): ${problems.join(', ')}`)
  }
  return result.data
}

const cache = new Map<string, unknown>()
function memo<T>(key: string, make: () => T): T {
  if (!cache.has(key)) cache.set(key, make())
  return cache.get(key) as T
}

/** App database connection (transaction pooler). */
export const getDatabaseEnv = () => memo('database', () => load(databaseSchema, 'database'))

/**
 * The raw URL, unvalidated, for building a redaction list when a failure is
 * logged. Never log or return the value itself.
 */
export const peekDatabaseUrl = (): string | undefined => process.env.POSTGRES_URL

/** Supabase Auth settings for sign-in (URL and publishable key). */
export const getSupabaseAuthEnv = () => memo('supabase-auth', () => load(supabaseAuthSchema, 'supabase auth'))

/** Settings for scripts/create-user.ts: Auth admin API and the direct database URL. */
export const getOwnerScriptEnv = () => memo('owner-script', () => load(ownerScriptSchema, 'owner script'))

/** True in a production build. Decides whether auth cookies are Secure. */
export const isProduction = (): boolean => process.env.NODE_ENV === 'production'

/**
 * The raw values scripts/migrate-production.ts decides on (the production build step). Unvalidated
 * on purpose: `decideMigration` (lib/db/production-migrate.ts) checks them and names what is wrong.
 * Never log the values.
 */
export const peekMigrationEnv = () => ({
  VERCEL_ENV: process.env.VERCEL_ENV,
  VERCEL_GIT_COMMIT_REF: process.env.VERCEL_GIT_COMMIT_REF,
  VERCEL_GIT_COMMIT_SHA: process.env.VERCEL_GIT_COMMIT_SHA,
  POSTGRES_URL_NON_POOLING: process.env.POSTGRES_URL_NON_POOLING,
  NEXT_PUBLIC_SUPABASE_URL: process.env.NEXT_PUBLIC_SUPABASE_URL,
  POSTGRES_URL: process.env.POSTGRES_URL,
  DB_TLS_VERIFY: process.env.DB_TLS_VERIFY,
})

/**
 * The raw database URLs for scripts/db-tls-check.ts, unvalidated. Never log the values.
 */
export const peekTlsCheckEnv = () => ({
  POSTGRES_URL: process.env.POSTGRES_URL,
  POSTGRES_URL_NON_POOLING: process.env.POSTGRES_URL_NON_POOLING,
})
