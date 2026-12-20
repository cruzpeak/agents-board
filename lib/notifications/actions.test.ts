import { beforeEach, describe, expect, it, vi } from 'vitest'

// The command is mocked: these tests are about what the Dismiss action does with its answer.
const commands = vi.hoisted(() => ({ submitDismiss: vi.fn() }))
vi.mock('./commands', () => commands)
const revalidatePath = vi.hoisted(() => vi.fn())
vi.mock('next/cache', () => ({ revalidatePath }))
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
vi.mock('@/lib/db/connection', () => ({ describeDbError: () => 'redacted', secretsFromUrl: () => [] }))
vi.mock('@/lib/env', () => ({ peekDatabaseUrl: () => undefined }))

const { dismissInboxItemAction } = await import('./actions')
const { emptyDismissState, inboxDismissedUrl } = await import('./form-state')

const run = (fd = new FormData()) => dismissInboxItemAction('alpha', 12, 41, emptyDismissState, fd)
const outcome = async (fd?: FormData) => run(fd).then(
  (state) => ({ state }),
  (error: Error) => ({ error: error.message }),
)

beforeEach(() => {
  vi.clearAllMocks()
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

describe('dismissInboxItemAction', () => {
  it('dismisses what is bound, re-renders the shell and goes to the newest page naming the item', async () => {
    commands.submitDismiss.mockResolvedValue({ ok: true, value: { card: 12, entry: 41, changed: true, closedHow: 'dismissed' } })
    expect(await outcome()).toEqual({ error: 'NEXT_REDIRECT /inbox?dismissed=alpha.12.41#inbox-status' })
    expect(commands.submitDismiss).toHaveBeenCalledWith('alpha', 12, 41)
    expect(revalidatePath).toHaveBeenCalledWith('/', 'layout')
    expect(inboxDismissedUrl('alpha', 12, 41)).toBe('/inbox?dismissed=alpha.12.41#inbox-status')
  })

  it('does the same for an item that was already closed', async () => {
    commands.submitDismiss.mockResolvedValue({ ok: true, value: { card: 12, entry: 41, changed: false, closedHow: 'acted' } })
    expect(await outcome()).toEqual({ error: 'NEXT_REDIRECT /inbox?dismissed=alpha.12.41#inbox-status' })
    expect(revalidatePath).toHaveBeenCalledWith('/', 'layout')
  })

  it('does the same for an item that is gone, hidden or never was: the page says what it reads', async () => {
    commands.submitDismiss.mockResolvedValue({ ok: false, reason: 'not-found' })
    expect(await outcome()).toEqual({ error: 'NEXT_REDIRECT /inbox?dismissed=alpha.12.41#inbox-status' })
    expect(revalidatePath).toHaveBeenCalledWith('/', 'layout')
  })

  it('says so, in the form, for a person who cannot change the project', async () => {
    commands.submitDismiss.mockResolvedValue({ ok: false, reason: 'forbidden' })
    expect(await outcome()).toEqual({ state: { message: "You can't change anything in this project." } })
    expect(revalidatePath).not.toHaveBeenCalled()
  })

  it('logs one redacted line and says it failed, for an unexpected failure', async () => {
    commands.submitDismiss.mockRejectedValue(new Error('connection refused to postgres://user:secret@host/db'))
    expect(await outcome()).toEqual({ state: { message: 'Could not dismiss. Try again.' } })
    expect(console.error).toHaveBeenCalledTimes(1)
    expect(String(vi.mocked(console.error).mock.calls[0]![0])).toBe('dismiss notification failed: redacted')
    expect(revalidatePath).not.toHaveBeenCalled()
  })

  it('rethrows a redirect (nobody is signed in) and never turns it into a form message', async () => {
    commands.submitDismiss.mockRejectedValue(new Error('NEXT_REDIRECT /sign-in'))
    expect(await outcome()).toEqual({ error: 'NEXT_REDIRECT /sign-in' })
  })

  it('reads nothing from the form: the item is the bound one, whatever the form carries', async () => {
    commands.submitDismiss.mockResolvedValue({ ok: true, value: { card: 12, entry: 41, changed: true, closedHow: 'dismissed' } })
    const fd = new FormData()
    for (const [k, v] of Object.entries({ slug: 'other', card: '1', entry: '2', userId: 'x', notification: 'y' })) fd.append(k, v)
    await outcome(fd)
    expect(commands.submitDismiss).toHaveBeenCalledWith('alpha', 12, 41)
  })
})
