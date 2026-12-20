import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'

// The app shell reads the header's count of Decisions to pick. A count that cannot be read must leave the shell working: the link is
// there without a badge, and the failure is logged once, redacted. A sign-in redirect is never swallowed. The data function is the only
// thing replaced; the layout and the loaders are the real ones.
const count = vi.hoisted(() => ({ run: vi.fn() }))
vi.mock('@/lib/threads/data', async (importOriginal) => ({ ...(await importOriginal<Record<string, unknown>>()), countDecisionsToPick: count.run }))
vi.mock('@/lib/auth/dal', () => ({ requireUser: vi.fn(async () => ({ id: '11111111-1111-4111-8111-111111111111', displayName: 'Ana', handle: 'ana', isOwner: true })) }))
vi.mock('@/lib/projects/loaders', () => ({ loadProjectsOrEmpty: vi.fn(async () => []) }))
vi.mock('@/lib/db/client', () => ({ getDb: () => ({}) }))
vi.mock('@/lib/auth/actions', () => ({ signOut: async () => {} }))
vi.mock('@/lib/db/connection', () => ({ describeDbError: (e: unknown) => `redacted ${(e as Error).name}`, secretsFromUrl: () => [] }))
vi.mock('@/lib/env', () => ({ peekDatabaseUrl: () => undefined }))
vi.mock('next/navigation', () => ({
  usePathname: () => '/projects',
  useParams: () => ({}),
  redirect: (url: string) => {
    throw new Error(`NEXT_REDIRECT ${url}`)
  },
  unstable_rethrow: (error: unknown) => {
    if (error instanceof Error && error.message.startsWith('NEXT_')) throw error
  },
}))

const { default: AppLayout } = await import('./layout')
const { loadDecisionCountOrZero } = await import('@/lib/threads/loaders')

const render = async () => renderToStaticMarkup(await AppLayout({ children: <p>page</p> }))
const header = (html: string) => html.split('</header>')[0]!

beforeEach(() => {
  vi.clearAllMocks()
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

describe('the shell and the count of Decisions', () => {
  it('shows the Decisions link with the count as a badge when there is something to pick', async () => {
    count.run.mockResolvedValue(3)
    const html = header(await render())
    expect(html).toContain('href="/decisions"')
    expect(html).toContain('aria-label="Decisions, 3 for you to pick"')
    expect(html).toContain('ao-badge')
  })

  it('shows the link with no badge and no extra name when the count is 0', async () => {
    count.run.mockResolvedValue(0)
    const html = header(await render())
    expect(html).toContain('href="/decisions"')
    expect(html).not.toContain('ao-badge')
    expect(html).not.toContain('aria-label="Decisions')
  })

  it('a count that cannot be read leaves the shell working: the link, no badge, the page below, and one redacted line in the log', async () => {
    count.run.mockRejectedValue(new Error('connection to postgres://user:secret@host failed'))
    const html = await render()
    expect(header(html)).toContain('href="/decisions"')
    expect(header(html)).not.toContain('ao-badge')
    expect(header(html)).toContain('Sign out')
    expect(html).toContain('<p>page</p>')
    expect(console.error).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toContain('secret')
  })

  it('loadDecisionCountOrZero is 0 for a failure, and rethrows a redirect instead of swallowing it', async () => {
    count.run.mockRejectedValue(new Error('boom'))
    await expect(loadDecisionCountOrZero()).resolves.toBe(0)
    count.run.mockRejectedValue(new Error('NEXT_REDIRECT /sign-in'))
    await expect(loadDecisionCountOrZero()).rejects.toThrow('NEXT_REDIRECT /sign-in')
  })
})
