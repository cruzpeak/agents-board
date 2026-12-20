'use server'

import { cookies } from 'next/headers'
import { redirect } from 'next/navigation'
import { hardenCookie } from '@/lib/supabase/cookie-options'
import { createSupabaseServerClient } from '@/lib/supabase/server'
import { safeRedirectPath } from './safe-redirect'
import { signInSchema } from './sign-in-input'

// These two actions are the only ones that do not call requireUser(): one
// signs a person in, the other must work for an account that has no access.

// Auth only hashes the password when the account exists, so a wrong password
// takes far longer than an unknown email. Every failed attempt therefore waits
// until this much time has passed since the action started.
const MIN_FAILURE_MS = 500

function failedUrl(next: string): string {
  const q = new URLSearchParams({ error: '1' })
  if (next !== '/') q.set('next', next)
  return `/sign-in?${q.toString()}`
}

export async function signIn(formData: FormData): Promise<void> {
  const started = performance.now()
  const next = safeRedirectPath(formData.get('next'))
  const parsed = signInSchema.safeParse({ email: formData.get('email'), password: formData.get('password') })
  let ok = false
  if (parsed.success) {
    try {
      const supabase = await createSupabaseServerClient()
      const { error } = await supabase.auth.signInWithPassword(parsed.data)
      ok = !error
    } catch {
      ok = false
    }
  }
  if (!ok) {
    const wait = MIN_FAILURE_MS - (performance.now() - started)
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait))
    // One answer for every failure: bad input, wrong email, wrong password, Auth down.
    redirect(failedUrl(next))
  }
  redirect(next)
}

export async function signOut(): Promise<void> {
  const cookieStore = await cookies()
  try {
    const supabase = await createSupabaseServerClient()
    await supabase.auth.signOut({ scope: 'local' })
  } catch {
    // Fall through: the cookies are removed below either way.
  }
  // If Auth was unreachable the library keeps the local session; expire it here
  // with the same attributes it was set with.
  for (const { name } of cookieStore.getAll()) {
    if (name.startsWith('sb-')) cookieStore.set(name, '', hardenCookie({ maxAge: 0, path: '/' }))
  }
  redirect('/sign-in')
}
