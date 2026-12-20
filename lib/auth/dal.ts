import 'server-only'
import { cache } from 'react'
import { redirect } from 'next/navigation'
import { z } from 'zod'
import { getDb } from '@/lib/db/client'
import { createSupabaseServerClient } from '@/lib/supabase/server'
import { readVerifiedClaims } from './claims'
import { lookupUserByAuthId, type CurrentUser } from './lookup'

export type { CurrentUser }

export type Access =
  | { status: 'signed-out' }
  | { status: 'no-access' }
  | { status: 'ok'; user: CurrentUser }

const claimsSchema = z.object({
  sub: z.uuid(),
  role: z.literal('authenticated'),
  is_anonymous: z.boolean().optional(),
})

/**
 * Who is asking, decided on the server. `getClaims()` verifies the token
 * (never `getSession()`), then the app's own `users` row decides access.
 * Cached for one request. Any failure to verify counts as signed out.
 */
export const getAccess = cache(async (): Promise<Access> => {
  let authUserId: string
  try {
    const supabase = await createSupabaseServerClient()
    // Verified claims only, and only from a token signed with an asymmetric key.
    const claims = claimsSchema.safeParse(await readVerifiedClaims(supabase))
    if (!claims.success || claims.data.is_anonymous) return { status: 'signed-out' }
    authUserId = claims.data.sub
  } catch {
    return { status: 'signed-out' }
  }
  return lookupUserByAuthId(getDb(), authUserId)
})

/** The signed-in, enabled user, or null. */
export async function getCurrentUser(): Promise<CurrentUser | null> {
  const access = await getAccess()
  return access.status === 'ok' ? access.user : null
}

/**
 * Every page, server action and data function calls this itself; the route
 * guard in proxy.ts is only a convenience. Signed out goes to /sign-in, no
 * `users` row or a disabled one goes to /no-access.
 */
export async function requireUser(): Promise<CurrentUser> {
  const access = await getAccess()
  if (access.status === 'signed-out') redirect('/sign-in')
  if (access.status === 'no-access') redirect('/no-access')
  return access.user
}
