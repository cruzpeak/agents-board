import 'server-only'
import { cache } from 'react'
import { requireUser } from '@/lib/auth/dal'
import { getDb } from '@/lib/db/client'
import { getCard, isCardArchived, listBoard } from './data'

// Page loaders: check the signed-in user first, then call the data function.
// Cached for one request, so a page and what it renders share one set of queries.

export const loadBoard = cache(async (slug: string) => {
  const user = await requireUser()
  return listBoard(getDb(), user, slug)
})

/** Whether card `number` of the project is archived, read with the viewer's access. Only asked when the address names one. */
export const loadCardArchived = cache(async (slug: string, number: unknown) => {
  const user = await requireUser()
  return isCardArchived(getDb(), user, slug, number)
})

/** One card with everything the card page shows. */
export const loadCard = cache(async (slug: string, number: unknown) => {
  const user = await requireUser()
  return getCard(getDb(), user, slug, number)
})
