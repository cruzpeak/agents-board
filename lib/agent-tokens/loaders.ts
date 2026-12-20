import 'server-only'
import { cache } from 'react'
import { requireUser } from '@/lib/auth/dal'
import { getDb } from '@/lib/db/client'
import { listAgentTokens } from './data'

// Page loader: checks the signed-in user first, then calls the data function. Cached for one request. Owner only.

export const loadAgentTokens = cache(async (slug: string) => {
  const user = await requireUser()
  return listAgentTokens(getDb(), user, slug)
})
