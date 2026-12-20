import { describeDbError, secretsFromUrl } from '@/lib/db/connection'
import { peekDatabaseUrl } from '@/lib/env'

/**
 * One log line for a token action that threw. A failed insert can carry the token's hash and prefix in the database's
 * detail (the driver's message, or the parameters of the failed query), so the line goes through `describeDbError` and
 * is never the error itself.
 *
 * The three replacements below repeat the ones `describeAuthFailure` (lib/agent-auth/authenticate.ts) applies, for two
 * reasons: this code runs in a server action and lint keeps it from importing anything under `agent-auth`, and the action
 * never holds the hash (`createAgentToken` makes the token and hashes it inside its own transaction), so the hash cannot
 * be handed to `describeDbError` as a secret the way the API does. The scrub is by shape instead: a token (`aoa_`), a
 * SHA-256 in hex, and any long run of token characters.
 */
export function describeTokenFailure(error: unknown): string {
  return describeDbError(error, secretsFromUrl(peekDatabaseUrl()))
    .replace(/aoa_[A-Za-z0-9_-]+/g, '[token]')
    .replace(/\b[0-9a-f]{64}\b/gi, '[hash]')
    .replace(/[A-Za-z0-9_-]{40,}/g, '[secret]')
}
