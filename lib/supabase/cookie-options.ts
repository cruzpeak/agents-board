import 'server-only'
import type { CookieOptions } from '@supabase/ssr'
import { isProduction } from '@/lib/env'

/**
 * Auth cookies are only ever read on the server (there is no browser Supabase
 * client), so the browser's scripts never need them: HttpOnly. Secure in
 * production; localhost over http keeps working in development.
 */
export function hardenCookie(options: CookieOptions | undefined): CookieOptions {
  return { ...options, httpOnly: true, sameSite: 'lax', secure: isProduction() }
}
