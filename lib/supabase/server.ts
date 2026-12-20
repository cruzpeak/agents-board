import 'server-only'
import { createServerClient } from '@supabase/ssr'
import { cookies } from 'next/headers'
import { getSupabaseAuthEnv } from '@/lib/env'
import { hardenCookie } from './cookie-options'
import { fetchWithTimeout } from './fetch'

/**
 * A Supabase client for Auth only, created per request (never shared).
 * Never use it for `.from()`: all app data goes through Drizzle.
 * Cookie handling follows the `getAll` / `setAll` contract of @supabase/ssr.
 */
export async function createSupabaseServerClient() {
  const cookieStore = await cookies()
  const env = getSupabaseAuthEnv()
  return createServerClient(env.NEXT_PUBLIC_SUPABASE_URL, env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY, {
    global: { fetch: fetchWithTimeout },
    cookies: {
      getAll() {
        return cookieStore.getAll()
      },
      setAll(cookiesToSet) {
        // Server Components cannot write cookies; the proxy has already
        // refreshed the session for them. Server actions can.
        try {
          for (const { name, value, options } of cookiesToSet) cookieStore.set(name, value, hardenCookie(options))
        } catch {
          // Called from a Server Component: ignore.
        }
      },
    },
  })
}
