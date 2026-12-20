import 'server-only'
import { cache } from 'react'
import { requireUser } from '@/lib/auth/dal'
import { getDb } from '@/lib/db/client'
import { listAddableUsers, listMembers, listRoles } from './data'

// Page loaders: check the signed-in user first, then call the data function.
// Cached for one request, so a layout and a page share one query.

export const loadMembers = cache(async (slug: string) => {
  const user = await requireUser()
  return listMembers(getDb(), user, slug)
})

export const loadRoles = cache(async (slug: string) => {
  const user = await requireUser()
  return listRoles(getDb(), user, slug)
})

/** Owner only: the agents that can still be added to the project. */
export const loadAddableUsers = cache(async (slug: string) => {
  const user = await requireUser()
  return listAddableUsers(getDb(), user, slug)
})
