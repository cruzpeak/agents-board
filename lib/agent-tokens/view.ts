import { formatWhen } from '@/lib/cards/card-page'
import type { TokenSummary } from './data'

// What the Members screen is given about an agent's tokens: only what it shows, already in words, so the page passes no
// user id, no hash (it is never selected) and nothing about a revoked token. Pure, so it is tested without a database.

export type TokenRowInfo = {
  tokenId: string
  label: string
  /** The first 12 characters. Not secret: the list and the audit log show it. */
  prefix: string
  /** "10 Dec 2026, 14:03 UTC": UTC, so the server and every browser print the same text. */
  created: string
  lastUsed: string | null
  /** The expiry has passed. Such a token still holds its place until it is revoked, and can be revoked. */
  expired: boolean
}

/** The tokens that are not revoked, grouped by the membership that holds them, in the order they came (newest first). */
export function tokensByMember(summaries: readonly TokenSummary[], now: Date): Record<string, TokenRowInfo[]> {
  const grouped: Record<string, TokenRowInfo[]> = {}
  for (const t of summaries) {
    if (t.revokedAt !== null) continue
    ;(grouped[t.memberId] ??= []).push({
      tokenId: t.tokenId,
      label: t.label,
      prefix: t.prefix,
      created: formatWhen(t.createdAt),
      lastUsed: t.lastUsedAt ? formatWhen(t.lastUsedAt) : null,
      expired: t.expiresAt !== null && t.expiresAt.getTime() <= now.getTime(),
    })
  }
  return grouped
}
