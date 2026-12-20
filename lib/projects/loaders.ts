import 'server-only'
import { unstable_rethrow } from 'next/navigation'
import { cache } from 'react'
import { requireUser } from '@/lib/auth/dal'
import { getDb } from '@/lib/db/client'
import { describeDbError, secretsFromUrl } from '@/lib/db/connection'
import { peekDatabaseUrl } from '@/lib/env'
import { getProject, listProjects } from './data'

// Page loaders: check the signed-in user first, then call the data function.
// Cached for one request, so the layout and the page share one query.

export const loadProjects = cache(async () => {
  const user = await requireUser()
  return listProjects(getDb(), user)
})

export const loadProject = cache(async (slug: string) => {
  const user = await requireUser()
  return getProject(getDb(), user, slug)
})

/**
 * For the shell's switcher. If the list cannot be read the header still renders (with
 * only the "All projects" link) and the page below shows its own error.
 */
export async function loadProjectsOrEmpty() {
  try {
    return await loadProjects()
  } catch (error) {
    unstable_rethrow(error)
    console.error(`project list failed: ${describeDbError(error, secretsFromUrl(peekDatabaseUrl()))}`)
    return []
  }
}
