import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'

// The app shell reads the header's count of Decisions to pick. A count that cannot be read must leave the shell working: the link is
// there without a badge, and the failure is logged once, redacted. A sign-in redirect is never swallowed. The data function is the only
// thing replaced; the layout and the loaders are the real ones.
const count = vi.hoisted(() => ({ run: vi.fn() }))
vi.mock('@/lib/threads/data', async (importOriginal) => ({ ...(await importOriginal<Record<string, unknown>>()), countDecisionsToPick: count.run }))
// The Inbox count is the second one the shell reads (task A9); its data function is replaced the same way.
const inbox = vi.hoisted(() => ({ run: vi.fn() }))
vi.mock('@/lib/notifications/data', async (importOriginal) => ({ ...(await importOriginal<Record<string, unknown>>()), countInboxAll: inbox.run }))
vi.mock('@/lib/auth/dal', () => ({ requireUser: vi.fn(async () => ({ id: '11111111-1111-4111-8111-111111111111', displayName: 'Ana', handle: 'ana', isOwner: true })) }))
vi.mock('@/lib/projects/loaders', () => ({ loadProjectsOrEmpty: vi.fn(async () => []) }))
vi.mock('@/lib/db/client', () => ({ getDb: () => ({}) }))
vi.mock('@/lib/db/read-timeout', () => ({ withReadTimeout: async (db: unknown, _ms: number, run: (db: unknown) => Promise<unknown>) => run(db) }))
vi.mock('@/lib/auth/actions', () => ({ signOut: async () => {} }))
const described = vi.hoisted(() => ({ run: vi.fn((e: unknown, _secrets: unknown) => `redacted ${(e as Error).name}`) }))
vi.mock('@/lib/db/connection', () => ({ describeDbError: described.run, secretsFromUrl: () => [] }))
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
const { loadInboxCountOrZero } = await import('@/lib/notifications/loaders')

const render = async () => renderToStaticMarkup(await AppLayout({ children: <p>page</p> }))
const header = (html: string) => html.split('</header>')[0]!

beforeEach(() => {
  vi.clearAllMocks()
  vi.spyOn(console, 'error').mockImplementation(() => {})
  inbox.run.mockResolvedValue({ count: 0, capped: false })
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

  it('logs the name and code of a failed count only, never a message (describeDbError is given no secrets to strip)', async () => {
    count.run.mockRejectedValue(new Error('boom'))
    await expect(loadDecisionCountOrZero()).resolves.toBe(0)
    expect(described.run).toHaveBeenCalledWith(expect.any(Error), null)
  })

  it('loadDecisionCountOrZero is 0 for a failure, and rethrows a redirect instead of swallowing it', async () => {
    count.run.mockRejectedValue(new Error('boom'))
    await expect(loadDecisionCountOrZero()).resolves.toBe(0)
    count.run.mockRejectedValue(new Error('NEXT_REDIRECT /sign-in'))
    await expect(loadDecisionCountOrZero()).rejects.toThrow('NEXT_REDIRECT /sign-in')
  })
})

describe('the shell and the count of Inbox items', () => {
  beforeEach(() => {
    count.run.mockResolvedValue(0)
  })

  it('shows the Inbox link before the Decisions link, in one group, with the count as a badge when something is open', async () => {
    inbox.run.mockResolvedValue({ count: 3, capped: false })
    const html = header(await render())
    expect(html).toContain('href="/inbox"')
    expect(html).toContain('aria-label="Inbox, 3 open items"')
    expect(html.indexOf('href="/inbox"')).toBeLessThan(html.indexOf('href="/decisions"'))
    expect(html).toMatch(/<div class="ao-foryou [^"]*"><a [^>]*href="\/inbox"/)
  })

  it('says 1 open item, and 1000+ when there are more than a thousand', async () => {
    inbox.run.mockResolvedValue({ count: 1, capped: false })
    expect(header(await render())).toContain('aria-label="Inbox, 1 open item"')
    inbox.run.mockResolvedValue({ count: 1000, capped: true })
    const html = header(await render())
    expect(html).toContain('aria-label="Inbox, more than 1,000 open items"')
    expect(html).toContain('>1000+<')
  })

  it('shows the link with no badge and no extra name when nothing is open', async () => {
    const html = header(await render())
    expect(html).toContain('href="/inbox"')
    expect(html).not.toContain('ao-badge')
    expect(html).not.toContain('aria-label="Inbox')
  })

  it('a count that cannot be read leaves the shell working: the link, no badge, the Decisions link, and one redacted line in the log', async () => {
    inbox.run.mockRejectedValue(new Error('connection to postgres://user:secret@host failed'))
    count.run.mockResolvedValue(2)
    const html = await render()
    expect(header(html)).toContain('href="/inbox"')
    expect(header(html)).not.toContain('aria-label="Inbox')
    expect(header(html)).toContain('aria-label="Decisions, 2 for you to pick"')
    expect(html).toContain('<p>page</p>')
    expect(console.error).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(vi.mocked(console.error).mock.calls)).toContain('inbox count failed')
    expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toContain('secret')
  })

  it('loadInboxCountOrZero is no count for a failure, and rethrows a redirect instead of swallowing it', async () => {
    inbox.run.mockRejectedValue(new Error('boom'))
    await expect(loadInboxCountOrZero()).resolves.toEqual({ count: 0, capped: false })
    inbox.run.mockRejectedValue(new Error('NEXT_REDIRECT /sign-in'))
    await expect(loadInboxCountOrZero()).rejects.toThrow('NEXT_REDIRECT /sign-in')
  })
})
