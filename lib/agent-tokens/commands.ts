import 'server-only'
import { requireUser } from '@/lib/auth/dal'
import { getDb } from '@/lib/db/client'
import { createAgentToken, revokeAgentToken } from './data'

// Thin wrappers for the writing functions: sign-in check first (the browser's cookie session), then the pure function,
// which enforces the owner-only rule itself. The Members screen's server actions call these (task A4); API routes never
// do (eslint.config.mjs keeps them apart).

export async function submitCreateAgentToken(slug: string, memberId: string, raw: unknown) {
  const user = await requireUser()
  return createAgentToken(getDb(), user, slug, memberId, raw)
}

export async function submitRevokeAgentToken(slug: string, tokenId: string) {
  const user = await requireUser()
  return revokeAgentToken(getDb(), user, slug, tokenId)
}
