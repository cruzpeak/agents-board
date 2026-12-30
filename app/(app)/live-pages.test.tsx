import type { ReactElement as AnyElement } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

// What the views are given, as far as these tests look.
type ReactElement = AnyElement<{ live?: unknown; older?: boolean }>

// A stamp read that fails while a page renders (task A9b, fix round 1, B5): a statement cancelled by its 2 s bound, or any other error that is
// not a redirect or a not-found. The page must still render, without a poller (`live` is null: the view says so with the quiet "stopped"
// line), and a redirect or a not-found must still go through. The views are replaced by stubs that hand back what they were given; the
// views' own tests (components/live/page-live.test.tsx) draw the line. Everything else on the page is the real code.
const mocks = vi.hoisted(() => ({
  boardStamp: vi.fn(),
  decisionsStamp: vi.fn(),
  inboxStamp: vi.fn(),
  cardStamp: vi.fn(),
  forYou: vi.fn(),
}))

class Timeout extends Error {
  code = '57014'
  constructor() {
    super('canceling statement due to statement timeout')
    this.name = 'PostgresError'
  }
}

vi.mock('next/navigation', () => ({
  notFound: () => {
    throw new Error('NEXT_NOT_FOUND')
  },
  redirect: (url: string) => {
    throw new Error(`NEXT_REDIRECT ${url}`)
  },
  unstable_rethrow: (error: unknown) => {
    if (error instanceof Error && error.message.startsWith('NEXT_')) throw error
  },
}))
vi.mock('@/lib/db/connection', () => ({ describeDbError: (e: unknown) => `redacted ${(e as Error).name} ${(e as { code?: string }).code ?? ''}` }))
vi.mock('@/lib/auth/dal', () => ({ requireUser: vi.fn(async () => ({ id: '11111111-1111-4111-8111-111111111111', isOwner: true })) }))
vi.mock('@/lib/live/loaders', () => ({ loadForYou: mocks.forYou }))
vi.mock('@/lib/projects/loaders', () => ({ loadProject: vi.fn(async () => ({ name: 'Alpha' })) }))
vi.mock('@/lib/cards/loaders', () => ({
  loadBoard: vi.fn(async () => ({ ok: true, value: [], canManage: false })),
  loadCardArchived: vi.fn(async () => false),
  loadCard: vi.fn(async () => ({ ok: true, value: { number: 7, title: 'T' }, canManage: false, canApprove: false })),
}))
vi.mock('@/lib/cards/card-page', () => ({ doneNote: () => null, removedNote: () => null, returnedNote: () => null, savedNote: () => null }))
vi.mock('@/lib/threads/loaders', () => ({
  loadProjectStamp: mocks.boardStamp,
  loadDecisionsStamp: mocks.decisionsStamp,
  loadCardStamp: mocks.cardStamp,
  loadOpenDecisions: vi.fn(async () => ({ items: [], hasMore: false })),
  loadThreadEntry: vi.fn(async () => null),
  loadThreadPage: vi.fn(async () => ({ ok: true, value: { entries: [] }, canWrite: false, canRemove: false, canPick: false, hasApproverRole: false })),
  loadAddressees: vi.fn(async () => ({ ok: false })),
  loadOpenHolds: vi.fn(async () => ({ ok: false })),
}))
vi.mock('@/lib/notifications/loaders', () => ({
  loadInboxStamp: mocks.inboxStamp,
  loadInboxPage: vi.fn(async () => ({ items: [], openCount: 0, openCountCapped: false, hasMore: false })),
  loadInboxItem: vi.fn(async () => null),
}))
// The views hand back what the page gave them.
vi.mock('@/components/board/board-view', () => ({ BoardView: () => null }))
vi.mock('@/components/decisions/decisions-view', () => ({ DecisionsView: () => null }))
vi.mock('@/components/inbox/inbox-view', () => ({ InboxView: () => null }))
vi.mock('@/components/card/card-view', () => ({ CardView: () => null }))

const { inboxBeforeParam } = await import('@/lib/notifications/inbox-cursor')
const { default: BoardPage } = await import('./projects/[slug]/board/page')
const { default: DecisionsPage } = await import('./decisions/page')
const { default: InboxPage } = await import('./inbox/page')
const { default: CardPage } = await import('./projects/[slug]/cards/[number]/page')

type Page = { name: string; render: () => Promise<ReactElement>; stamp: ReturnType<typeof vi.fn>; good: unknown }
const pages: Page[] = [
  { name: 'the board', render: () => BoardPage({ params: Promise.resolve({ slug: 'alpha' }), searchParams: Promise.resolve({}) }) as Promise<ReactElement>, stamp: mocks.boardStamp, good: { ok: true, value: { stamp: 'b1' } } },
  { name: 'the Decisions page', render: () => DecisionsPage({ searchParams: Promise.resolve({}) }) as Promise<ReactElement>, stamp: mocks.decisionsStamp, good: { stamp: 'd1' } },
  { name: 'the inbox page', render: () => InboxPage({ searchParams: Promise.resolve({}) }) as Promise<ReactElement>, stamp: mocks.inboxStamp, good: { stamp: 'i1' } },
  { name: 'the card page', render: () => CardPage({ params: Promise.resolve({ slug: 'alpha', number: '7' }), searchParams: Promise.resolve({}) }) as Promise<ReactElement>, stamp: mocks.cardStamp, good: { ok: true, value: { stamp: 'c1', lastEntry: 3 } } },
]

beforeEach(() => {
  vi.clearAllMocks()
  vi.spyOn(console, 'error').mockImplementation(() => {})
  mocks.forYou.mockResolvedValue('1.0')
})

describe.each(pages)('$name', ({ render, stamp, good }) => {
  it('is drawn with a poller when the stamp is read', async () => {
    stamp.mockResolvedValue(good)
    const element = await render()
    expect(element.props.live).toEqual(expect.objectContaining({ forYou: '1.0' }))
  })

  it('is still drawn, with no poller (live is null), when the stamp read is cancelled by its time bound', async () => {
    stamp.mockRejectedValue(new Timeout())
    const element = await render()
    expect(element.props.live).toBeNull()
    expect(console.error).toHaveBeenCalledTimes(1)
    const logged = String(vi.mocked(console.error).mock.calls[0]![0])
    expect(logged).toContain('redacted PostgresError 57014')
    expect(logged).not.toContain('canceling statement')
  })

  it('is still drawn, with no poller, for any other error that is not a redirect', async () => {
    stamp.mockRejectedValue(new Error('connection to postgres://user:secret@host failed'))
    const element = await render()
    expect(element.props.live).toBeNull()
    expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toContain('secret')
  })

  it('lets a redirect through (the sign-in)', async () => {
    stamp.mockRejectedValue(new Error('NEXT_REDIRECT /sign-in'))
    await expect(render()).rejects.toThrow('NEXT_REDIRECT /sign-in')
  })

  it('has no baseline for the header counts when they could not be read (forYou null), and still a poller', async () => {
    stamp.mockResolvedValue(good)
    mocks.forYou.mockResolvedValue(null)
    const element = await render()
    expect(element.props.live).toEqual(expect.objectContaining({ forYou: null }))
  })
})

describe('the board and the card page', () => {
  it('a stamp that says not-found is still a not-found, not a missing poller', async () => {
    mocks.boardStamp.mockResolvedValue({ ok: false, reason: 'not-found' })
    await expect(pages[0]!.render()).rejects.toThrow('NEXT_NOT_FOUND')
    mocks.cardStamp.mockResolvedValue({ ok: false, reason: 'not-found' })
    await expect(pages[3]!.render()).rejects.toThrow('NEXT_NOT_FOUND')
  })
})

describe('an older inbox page', () => {
  it('reads no stamp and has no `live`, not even the stopped line', async () => {
    const before = inboxBeforeParam({ at: '2026-12-01T09:30:00.000000Z', id: '00000000-0000-4000-8000-000000000001' })
    const element = await (InboxPage({ searchParams: Promise.resolve({ before }) }) as Promise<ReactElement>)
    expect(element.props.older).toBe(true)
    expect(element.props.live).toBeUndefined()
    expect(mocks.inboxStamp).not.toHaveBeenCalled()
  })

  it('an address that cannot be read as a position shows the newest page, which asks', async () => {
    mocks.inboxStamp.mockResolvedValue({ stamp: 'i1' })
    const element = await (InboxPage({ searchParams: Promise.resolve({ before: 'not-a-cursor' }) }) as Promise<ReactElement>)
    expect(element.props.older).toBe(false)
    expect(element.props.live).not.toBeUndefined()
  })
})
