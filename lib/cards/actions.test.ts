import { beforeEach, describe, expect, it, vi } from 'vitest'

// The commands are mocked: these tests are about what each action does with the command's answer.
const commands = vi.hoisted(() => ({ submitCreateCard: vi.fn(), submitMoveCard: vi.fn() }))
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

const { createCardAction, moveCardAction } = await import('./actions')

const none = { values: { title: '', type: '', priority: '' }, fields: {} }
const form = (entries: Record<string, string> = {}) => {
  const fd = new FormData()
  for (const [k, v] of Object.entries(entries)) fd.append(k, v)
  return fd
}
const refusal = (reason: string, extra: object = {}) => ({ ok: false, reason, ...extra })

beforeEach(() => {
  vi.clearAllMocks()
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

describe('createCardAction', () => {
  it('hands the command the form as it arrived and redirects to the board with the new card as the target', async () => {
    commands.submitCreateCard.mockResolvedValue({ ok: true, value: { number: 12, version: 1, changed: true } })
    await expect(createCardAction('p', none, form({ title: 'A', type: 'bug', priority: '' }))).rejects.toThrow('NEXT_REDIRECT /projects/p/board?card=12')
    expect(commands.submitCreateCard).toHaveBeenCalledWith('p', { title: 'A', type: 'bug', priority: '' })
    expect(revalidatePath).toHaveBeenCalledWith('/projects/[slug]/board', 'page')
  })

  it('keeps what was typed and shows the field errors of an invalid answer, and never redirects', async () => {
    commands.submitCreateCard.mockResolvedValue(refusal('invalid', { fields: { title: 'Enter a title' } }))
    const state = await createCardAction('p', none, form({ title: '', type: 'bug', priority: 'high' }))
    expect(state.fields).toEqual({ title: 'Enter a title' })
    expect(state.values).toEqual({ title: '', type: 'bug', priority: 'high' })
    expect(state.form).toBeUndefined()
    expect(revalidatePath).not.toHaveBeenCalled()
  })

  it('turns no-stage and forbidden into form messages', async () => {
    commands.submitCreateCard.mockResolvedValue(refusal('no-stage'))
    expect((await createCardAction('p', none, form({ title: 'A', type: 'bug' }))).form).toBe("This project has no Backlog stage, so a card can't be created.")
    commands.submitCreateCard.mockResolvedValue(refusal('forbidden'))
    expect((await createCardAction('p', none, form({ title: 'A', type: 'bug' }))).form).toBe('Only the owner can do this.')
    expect(revalidatePath).not.toHaveBeenCalled()
  })

  it('shows the not-found page, and a message for an unexpected error', async () => {
    commands.submitCreateCard.mockResolvedValue(refusal('not-found'))
    await expect(createCardAction('p', none, form())).rejects.toThrow('NEXT_NOT_FOUND')
    commands.submitCreateCard.mockRejectedValue(new Error('boom'))
    expect((await createCardAction('p', none, form({ title: 'A', type: 'bug' }))).form).toBe('Could not save. Try again.')
  })

  it('treats a non-text form entry as empty', async () => {
    commands.submitCreateCard.mockResolvedValue(refusal('invalid', { fields: { title: 'Enter a title' } }))
    const fd = new FormData()
    fd.append('title', new File(['x'], 'x.txt'))
    expect((await createCardAction('p', none, fd)).values.title).toBe('')
  })
})

describe('moveCardAction', () => {
  it('passes the slug, the card number and the chosen stage, then redirects to the board with the card as the target', async () => {
    commands.submitMoveCard.mockResolvedValue({ ok: true, value: { number: 7, version: 3, changed: true } })
    await expect(moveCardAction('p', 7, { to: '' }, form({ from: 'backlog', to: 'refining' }))).rejects.toThrow('NEXT_REDIRECT /projects/p/board?card=7')
    expect(commands.submitMoveCard).toHaveBeenCalledWith('p', 7, { from: 'backlog', to: 'refining' })
    expect(revalidatePath).toHaveBeenCalledWith('/projects/[slug]/board', 'page')
    // A move closes the handoff items of the owner's inbox: the signed-in shell, which counts them, is re-rendered too.
    expect(revalidatePath).toHaveBeenCalledWith('/', 'layout')
  })

  it('shows the sentence of each refusal and keeps the choice', async () => {
    commands.submitMoveCard.mockResolvedValue(refusal('refining-full', { limit: 3, count: 3 }))
    const full = await moveCardAction('p', 7, { to: '' }, form({ to: 'refining' }))
    expect(full).toEqual({ to: 'refining', form: 'Refining holds 3 cards and its limit is 3. Move one on or back before pulling in another.' })
    commands.submitMoveCard.mockResolvedValue(refusal('not-ready', { missing: ['problem', 'criteria'] }))
    expect((await moveCardAction('p', 7, { to: '' }, form({ to: 'awaiting-approval' }))).form).toContain('Still missing: Problem, At least one acceptance criterion.')
    commands.submitMoveCard.mockResolvedValue(refusal('forbidden'))
    expect((await moveCardAction('p', 7, { to: '' }, form({ to: 'refining' }))).form).toBe('Only the owner can do this.')
    commands.submitMoveCard.mockResolvedValue(refusal('not-allowed', { from: 'backlog', to: 'ready', fromName: 'Backlog', toName: 'Ready' }))
    expect((await moveCardAction('p', 7, { to: '' }, form({ to: 'ready' }))).form).toContain('only by being approved')
    expect(revalidatePath).not.toHaveBeenCalled()
  })

  it('shows the sentence of a stale board, naming both stages, and keeps the choice', async () => {
    commands.submitMoveCard.mockResolvedValue(
      refusal('stage-changed', { from: 'awaiting-approval', fromName: 'Awaiting approval', current: 'in-review', currentName: 'In review' }),
    )
    expect(await moveCardAction('p', 7, { to: '' }, form({ from: 'awaiting-approval', to: 'backlog' }))).toEqual({
      to: 'backlog',
      form: 'This card is no longer in Awaiting approval. It is now in In review. Reload the board to see it.',
    })
    expect(revalidatePath).not.toHaveBeenCalled()
  })

  it('answers a card archived since the page was drawn at board level, with the card as `gone`, not in a control that is not there', async () => {
    commands.submitMoveCard.mockResolvedValue(refusal('archived'))
    await expect(moveCardAction('p', 7, { to: '' }, form({ from: 'backlog', to: 'refining' }))).rejects.toThrow('NEXT_REDIRECT /projects/p/board?gone=7')
  })

  it('does not blame the person for a `from` the page sent wrong, and does not echo one that is no stage', async () => {
    commands.submitMoveCard.mockResolvedValue(refusal('invalid', { fields: { from: 'The stage the card was in is missing' } }))
    expect((await moveCardAction('p', 7, { to: '' }, form({ to: 'refining' }))).form).toBe('Reload the board and try again.')
    commands.submitMoveCard.mockResolvedValue(refusal('stage-changed', { from: 'ghost', fromName: null, current: 'in-review', currentName: 'In review' }))
    const state = await moveCardAction('p', 7, { to: '' }, form({ from: 'ghost', to: 'refining' }))
    expect(state.form).toBe('This card is not where this page shows it. It is now in In review. Reload the board to see it.')
    expect(state.form).not.toContain('ghost')
  })

  it('gives a missing stage and an invalid choice their own sentences, and a message for an unexpected error', async () => {
    commands.submitMoveCard.mockResolvedValue(refusal('no-stage'))
    expect((await moveCardAction('p', 7, { to: '' }, form({ to: 'x' }))).form).toMatch(/no longer on this board/)
    commands.submitMoveCard.mockResolvedValue(refusal('invalid', { fields: { to: 'Choose a stage' } }))
    expect((await moveCardAction('p', 7, { to: '' }, form())).form).toBe('Choose a stage to move the card to.')
    commands.submitMoveCard.mockRejectedValue(new Error('boom'))
    expect((await moveCardAction('p', 7, { to: '' }, form({ to: 'refining' }))).form).toBe('Could not save. Try again.')
  })

  it('shows the not-found page when the card is gone', async () => {
    commands.submitMoveCard.mockResolvedValue(refusal('not-found'))
    await expect(moveCardAction('p', 7, { to: '' }, form({ to: 'refining' }))).rejects.toThrow('NEXT_NOT_FOUND')
  })
})
