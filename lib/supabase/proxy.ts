import { createServerClient, type CookieOptions } from '@supabase/ssr'
import { NextResponse, type NextRequest } from 'next/server'
import { getSupabaseAuthEnv } from '@/lib/env'
import { isPublicPath } from '@/lib/auth/public-paths'
import { hardenCookie } from './cookie-options'
import { fetchWithTimeout } from './fetch'
import { readVerifiedClaims } from '@/lib/auth/claims'

type Cookie = { name: string; value: string; options: CookieOptions }

/**
 * Refreshes the session on each request, writes refreshed cookies (and the
 * cache headers the library hands over) onto the response, and sends
 * signed-out requests for protected pages to /sign-in. This is a convenience:
 * pages, server actions and data functions check the user themselves.
 */
export async function updateSession(request: NextRequest): Promise<NextResponse> {
  const pendingCookies: Cookie[] = []
  let pendingHeaders: Record<string, string> = {}
  let response = NextResponse.next({ request })

  let signedIn = false
  try {
    const env = getSupabaseAuthEnv()
    const supabase = createServerClient(env.NEXT_PUBLIC_SUPABASE_URL, env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY, {
      global: { fetch: fetchWithTimeout },
      cookies: {
        getAll: () => request.cookies.getAll(),
        setAll(cookiesToSet, headers) {
          // Update the request too, so the page render sees the refreshed session.
          for (const { name, value } of cookiesToSet) request.cookies.set(name, value)
          response = NextResponse.next({ request })
          pendingCookies.push(...cookiesToSet)
          pendingHeaders = { ...pendingHeaders, ...headers }
          for (const { name, value, options } of cookiesToSet) response.cookies.set(name, value, hardenCookie(options))
          for (const [key, value] of Object.entries(pendingHeaders)) response.headers.set(key, value)
        },
      },
    })
    signedIn = (await readVerifiedClaims(supabase)) !== null
  } catch {
    // Auth unreachable or misconfigured: treat as signed out (fail closed).
    signedIn = false
  }

  const { pathname, search } = request.nextUrl
  if (!signedIn && !isPublicPath(pathname)) {
    let denied: NextResponse
    if (pathname.startsWith('/api/')) {
      denied = NextResponse.json({ error: 'unauthorized' }, { status: 401 })
    } else {
      const url = request.nextUrl.clone()
      url.pathname = '/sign-in'
      url.search = ''
      url.searchParams.set('next', `${pathname}${search}`)
      denied = NextResponse.redirect(url)
    }
    // Carry cookie changes (for example a cleared bad session) onto the redirect.
    for (const { name, value, options } of pendingCookies) denied.cookies.set(name, value, hardenCookie(options))
    for (const [key, value] of Object.entries(pendingHeaders)) denied.headers.set(key, value)
    return denied
  }
  return response
}
