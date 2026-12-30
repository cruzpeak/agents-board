import { redirect, notFound } from 'next/navigation'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { liveAnswer } from './answer'

// `liveAnswer` with the REAL `next/navigation` (nothing here mocks `unstable_rethrow` or `redirect`): the redirect a loader throws (the
// sign-in check sends a user without a row to /no-access) must leave `liveAnswer` as the redirect it is, and log nothing. The route tests
// (routes.test.ts) replace `unstable_rethrow` with a stand-in; this one proves Next's own error is recognised.

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

describe('liveAnswer with the real next/navigation', () => {
  it('lets redirect(\'/no-access\') through as a redirect, and logs nothing', async () => {
    const thrown = await liveAnswer('card', async () => redirect('/no-access')).then(
      () => null,
      (error: unknown) => error,
    )
    expect(thrown).not.toBeNull()
    expect((thrown as { digest?: string }).digest).toMatch(/^NEXT_REDIRECT;[a-z]+;\/no-access;/)
    expect(console.error).not.toHaveBeenCalled()
  })

  it('lets notFound() through too, and logs nothing', async () => {
    const thrown = await liveAnswer('card', async () => notFound()).then(
      () => null,
      (error: unknown) => error,
    )
    expect((thrown as { digest?: string } | null)?.digest).toMatch(/NEXT_(HTTP_ERROR_FALLBACK|NOT_FOUND)/)
    expect(console.error).not.toHaveBeenCalled()
  })

  it('still answers 503 {} for a plain error, with the one redacted line', async () => {
    const response = await liveAnswer('card', async () => {
      throw new Error('boom')
    })
    expect(response.status).toBe(503)
    expect(await response.text()).toBe('{}')
    expect(console.error).toHaveBeenCalledTimes(1)
  })
})
