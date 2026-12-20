import { beforeEach, describe, expect, it, vi } from 'vitest'
import { FORBIDDEN_MESSAGE } from '@/lib/members/messages'

// The commands are mocked: these tests are about what each action of the card page does with the command's answer.
const commands = vi.hoisted(() => ({
  submitMoveCard: vi.fn(),
  submitApproveCard: vi.fn(),
  submitSendBackCard: vi.fn(),
  submitBlockCard: vi.fn(),
  submitUnblockCard: vi.fn(),
  submitArchiveCard: vi.fn(),
  submitUnarchiveCard: vi.fn(),
  submitSetCardLinks: vi.fn(),
}))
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

const actions = await import('./actions')

const form = (entries: Record<string, string> = {}) => {
  const fd = new FormData()
  for (const [k, v] of Object.entries(entries)) fd.append(k, v)
  return fd
}
const move = { to: '' }
const panel = { values: { reason: '' }, fields: {} }
const links = { values: { branch: '', prUrl: '', stagingUrl: '', commitSha: '' }, fields: {} }
const ok = (version = 6, changed = true) => ({ ok: true, value: { number: 3, version, changed } })
const refusal = (reason: string, extra: object = {}) => ({ ok: false, reason, ...extra })

beforeEach(() => {
  vi.clearAllMocks()
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

describe('moveCardOnPageAction', () => {
  it('comes back to the card page with what was done, and keeps the board action going to the board', async () => {
    commands.submitMoveCard.mockResolvedValue(ok(6))
    await expect(actions.moveCardOnPageAction('p', 3, move, form({ from: 'backlog', to: 'refining' }))).rejects.toThrow(
      'NEXT_REDIRECT /projects/p/cards/3?did=stage&v=6#card-status',
    )
    // The card page's move carries the five handoff texts (none posted: null); the board's carries only the two stages.
    expect(commands.submitMoveCard).toHaveBeenCalledWith('p', 3, { from: 'backlog', to: 'refining', note: null, verified: null, notVerified: null, changesMade: null, nextStep: null })
    expect(revalidatePath).toHaveBeenCalledWith('/projects/[slug]/cards/[number]', 'page')
    await expect(actions.moveCardAction('p', 3, move, form({ from: 'backlog', to: 'refining' }))).rejects.toThrow('NEXT_REDIRECT /projects/p/board?card=3')
  })

  const TEXTS = { note: 'Pulled in.', verified: 'It opens.', notVerified: 'Phones.', changesMade: 'The page.', nextStep: 'Review it.' }

  it('the card page\'s move hands over the summary and the four handoff texts', async () => {
    commands.submitMoveCard.mockResolvedValue(ok(6))
    await expect(actions.moveCardOnPageAction('p', 3, move, form({ from: 'backlog', to: 'refining', ...TEXTS }))).rejects.toThrow('NEXT_REDIRECT')
    expect(commands.submitMoveCard).toHaveBeenCalledWith('p', 3, { from: 'backlog', to: 'refining', ...TEXTS })
  })

  it('a refused move keeps the five texts and shows a handoff field error at its field, with no sentence of its own', async () => {
    commands.submitMoveCard.mockResolvedValue(refusal('invalid', { fields: { note: 'Use 2000 characters or fewer' } }))
    const state = await actions.moveCardOnPageAction('p', 3, move, form({ from: 'backlog', to: 'refining', ...TEXTS }))
    expect(state).toEqual({ to: 'refining', values: TEXTS, fields: { note: 'Use 2000 characters or fewer' } })
    // Every other refusal keeps the texts too.
    commands.submitMoveCard.mockResolvedValue(refusal('not-ready', { missing: ['problem'] }))
    const other = await actions.moveCardOnPageAction('p', 3, move, form({ from: 'refining', to: 'awaiting-approval', ...TEXTS }))
    expect(other.values).toEqual(TEXTS)
    expect(other.form).toContain('not ready for approval')
    expect(other.fields).toBeUndefined()
    // A bad stage is not a field of the handoff: it keeps its sentence.
    commands.submitMoveCard.mockResolvedValue(refusal('invalid', { fields: { to: 'Choose a stage' } }))
    expect((await actions.moveCardOnPageAction('p', 3, move, form({ from: 'backlog', to: '', ...TEXTS }))).form).toBe('Choose a stage to move the card to.')
  })

  it('the board\'s move sends no handoff texts, even when the form carries some', async () => {
    commands.submitMoveCard.mockResolvedValue(ok(6))
    await expect(actions.moveCardAction('p', 3, move, form({ from: 'backlog', to: 'refining', ...TEXTS }))).rejects.toThrow('NEXT_REDIRECT /projects/p/board?card=3')
    expect(commands.submitMoveCard).toHaveBeenCalledWith('p', 3, { from: 'backlog', to: 'refining' })
    commands.submitMoveCard.mockResolvedValue(refusal('stage-changed', { from: 'backlog', fromName: 'Backlog', current: 'refining', currentName: 'Refining' }))
    expect(await actions.moveCardAction('p', 3, move, form({ from: 'backlog', to: 'refining', ...TEXTS }))).not.toHaveProperty('values')
  })

  it('never takes the address from the form', async () => {
    commands.submitMoveCard.mockResolvedValue(ok(6))
    await expect(
      actions.moveCardOnPageAction('p', 3, move, form({ from: 'backlog', to: 'refining', next: 'https://evil.test', redirect: '//evil.test', place: 'board' })),
    ).rejects.toThrow('NEXT_REDIRECT /projects/p/cards/3?did=stage&v=6#card-status')
  })

  it('words the board refusals for the page: the limit, the stage that changed, and the checklist', async () => {
    commands.submitMoveCard.mockResolvedValue(refusal('refining-full', { limit: 2, count: 2 }))
    expect((await actions.moveCardOnPageAction('p', 3, move, form({ from: 'backlog', to: 'refining' }))).form).toBe(
      'Refining holds 2 cards and its limit is 2. Move one on or back before pulling in another.',
    )
    commands.submitMoveCard.mockResolvedValue(refusal('stage-changed', { from: 'backlog', fromName: 'Backlog', current: 'refining', currentName: 'Refining' }))
    const stale = await actions.moveCardOnPageAction('p', 3, move, form({ from: 'backlog', to: 'refining' }))
    expect(stale.form).toBe('This card is no longer in Backlog. It is now in Refining. Reload the page to see it.')
    expect(stale.to).toBe('refining')
    commands.submitMoveCard.mockResolvedValue(refusal('not-ready', { missing: ['problem', 'criteria'] }))
    expect((await actions.moveCardOnPageAction('p', 3, move, form({ from: 'refining', to: 'awaiting-approval' }))).form).toBe(
      'This card is not ready for approval. Still missing: Problem, At least one acceptance criterion. Fill them in, then send it for approval again.',
    )
    expect(revalidatePath).not.toHaveBeenCalled()
  })

  it('stays on the card page when the card was archived meanwhile, and the board still redirects', async () => {
    commands.submitMoveCard.mockResolvedValue(refusal('archived'))
    expect((await actions.moveCardOnPageAction('p', 3, move, form({ from: 'backlog', to: 'refining' }))).form).toBe("This card is archived, so it can't be changed. Reload the page to restore it.")
    await expect(actions.moveCardAction('p', 3, move, form({ from: 'backlog', to: 'refining' }))).rejects.toThrow('NEXT_REDIRECT /projects/p/board?gone=3#board-refusal')
  })

  it('is the not-found page when the card or project is gone', async () => {
    commands.submitMoveCard.mockResolvedValue(refusal('not-found'))
    await expect(actions.moveCardOnPageAction('p', 3, move, form({ from: 'a', to: 'b' }))).rejects.toThrow('NEXT_NOT_FOUND')
  })
})

describe('approveCardAction', () => {
  it('posts the base version the page showed and redirects to the card with what was done', async () => {
    commands.submitApproveCard.mockResolvedValue(ok(8))
    await expect(actions.approveCardAction('p', 3, panel, form({ baseVersion: '7' }))).rejects.toThrow('NEXT_REDIRECT /projects/p/cards/3?did=stage&v=8#card-status')
    expect(commands.submitApproveCard).toHaveBeenCalledWith('p', 3, '7')
  })

  it('answers a stale version with the sentence to reload, and nothing is redirected or revalidated', async () => {
    commands.submitApproveCard.mockResolvedValue(refusal('stale', { currentVersion: 9 }))
    const state = await actions.approveCardAction('p', 3, panel, form({ baseVersion: '7' }))
    expect(state.form).toBe('This card changed since you opened it. Reload the page to see the latest version, then make your change again.')
    expect(state.stale).toBe(true)
    expect(revalidatePath).not.toHaveBeenCalled()
  })

  it('words a missing right, a card that is not awaiting approval, and a missing version', async () => {
    commands.submitApproveCard.mockResolvedValue(refusal('not-approver'))
    expect((await actions.approveCardAction('p', 3, panel, form({ baseVersion: '7' }))).form).toBe('Only a member with the Approver role can approve a card or send it back.')
    commands.submitApproveCard.mockResolvedValue(refusal('not-allowed', { action: 'approve', from: 'ready', to: 'ready', fromName: 'Ready', toName: 'Ready' }))
    expect((await actions.approveCardAction('p', 3, panel, form({ baseVersion: '7' }))).form).toBe('Only a card that is awaiting approval can be approved. Reload the page to see where it is now.')
    commands.submitApproveCard.mockResolvedValue(refusal('invalid', { fields: { baseVersion: 'The version is missing or not valid' } }))
    expect((await actions.approveCardAction('p', 3, panel, form())).form).toBe('Reload the page and try again.')
    commands.submitApproveCard.mockResolvedValue(refusal('forbidden'))
    expect((await actions.approveCardAction('p', 3, panel, form({ baseVersion: '7' }))).form).toBe(FORBIDDEN_MESSAGE)
  })
})

describe('sendBackCardAction', () => {
  it('hands over the version and the reason, and keeps the reason when it is refused', async () => {
    commands.submitSendBackCard.mockResolvedValue(refusal('invalid', { fields: { reason: 'Enter a reason' } }))
    const state = await actions.sendBackCardAction('p', 3, panel, form({ baseVersion: '7', reason: '  ' }))
    expect(commands.submitSendBackCard).toHaveBeenCalledWith('p', 3, '7', { reason: '  ' })
    expect(state.fields).toEqual({ reason: 'Enter a reason' })
    expect(state.values.reason).toBe('  ')
    commands.submitSendBackCard.mockResolvedValue(refusal('stale', { currentVersion: 9 }))
    const stale = await actions.sendBackCardAction('p', 3, panel, form({ baseVersion: '7', reason: 'Too vague' }))
    expect(stale.values.reason).toBe('Too vague')
    expect(stale.stale).toBe(true)
  })

  it('redirects to the card after a send back', async () => {
    commands.submitSendBackCard.mockResolvedValue(ok(8))
    await expect(actions.sendBackCardAction('p', 3, panel, form({ baseVersion: '7', reason: 'Too vague' }))).rejects.toThrow('NEXT_REDIRECT /projects/p/cards/3?did=stage&v=8#card-status')
  })
})

describe('block, unblock, archive and restore', () => {
  it('each redirects to the card naming what it did and the version it made', async () => {
    commands.submitBlockCard.mockResolvedValue(ok(5))
    await expect(actions.blockCardAction('p', 3, panel, form({ reason: 'Waiting' }))).rejects.toThrow('NEXT_REDIRECT /projects/p/cards/3?did=blocked&v=5#card-status')
    expect(commands.submitBlockCard).toHaveBeenCalledWith('p', 3, { reason: 'Waiting' })
    commands.submitUnblockCard.mockResolvedValue(ok(6))
    await expect(actions.unblockCardAction('p', 3, panel, form())).rejects.toThrow('did=unblocked&v=6')
    commands.submitArchiveCard.mockResolvedValue(ok(7))
    await expect(actions.archiveCardAction('p', 3, panel, form())).rejects.toThrow('NEXT_REDIRECT /projects/p/cards/3?did=archived&v=7#card-status')
    commands.submitUnarchiveCard.mockResolvedValue(ok(8))
    await expect(actions.unarchiveCardAction('p', 3, panel, form())).rejects.toThrow('did=restored&v=8')
  })

  it('keeps the block reason and shows the field error when it is refused', async () => {
    commands.submitBlockCard.mockResolvedValue(refusal('invalid', { fields: { reason: 'Enter a reason' } }))
    const state = await actions.blockCardAction('p', 3, panel, form({ reason: '' }))
    expect(state.fields.reason).toBe('Enter a reason')
    expect(revalidatePath).not.toHaveBeenCalled()
  })

  it('names the stage that is missing for each action that answers no-stage, and says nothing was changed', async () => {
    commands.submitUnarchiveCard.mockResolvedValue(refusal('no-stage'))
    expect((await actions.unarchiveCardAction('p', 3, panel, form())).form).toBe("This card's stage is no longer on the board, so it can't be restored. Nothing was changed.")
    commands.submitApproveCard.mockResolvedValue(refusal('no-stage'))
    expect((await actions.approveCardAction('p', 3, panel, form({ baseVersion: '7' }))).form).toBe("This project has no Ready stage, so the card can't be approved. Nothing was changed.")
    commands.submitSendBackCard.mockResolvedValue(refusal('no-stage'))
    expect((await actions.sendBackCardAction('p', 3, panel, form({ baseVersion: '7', reason: 'x' }))).form).toBe("This project has no Refining stage, so the card can't be sent back. Nothing was changed.")
    expect((await actions.sendBackCardAction('p', 3, panel, form({ baseVersion: '7', reason: 'x' }))).form).not.toMatch(/restored/)
  })

  it('turns an unexpected failure into the plain message and is not-found for a card that is gone', async () => {
    commands.submitArchiveCard.mockRejectedValue(new Error('boom'))
    expect((await actions.archiveCardAction('p', 3, panel, form())).form).toBeTruthy()
    commands.submitArchiveCard.mockResolvedValue(refusal('not-found'))
    await expect(actions.archiveCardAction('p', 3, panel, form())).rejects.toThrow('NEXT_NOT_FOUND')
  })
})

describe('setLinksAction', () => {
  const typed = { baseVersion: '4', branch: 'feature/x', prUrl: 'https://example.com/1', stagingUrl: '', commitSha: 'ABC1234' }

  it('answers in place with a sentence, keeping what was typed', async () => {
    commands.submitSetCardLinks.mockResolvedValue(ok(5))
    const state = await actions.setLinksAction('p', 3, links, form(typed))
    expect(commands.submitSetCardLinks).toHaveBeenCalledWith('p', 3, '4', { branch: 'feature/x', prUrl: 'https://example.com/1', stagingUrl: '', commitSha: 'ABC1234' })
    expect(state.saved).toBe('Links saved.')
    expect(state.values.commitSha).toBe('ABC1234')
    commands.submitSetCardLinks.mockResolvedValue(ok(4, false))
    expect((await actions.setLinksAction('p', 3, links, form(typed))).saved).toBe('Nothing changed, so nothing was saved.')
  })

  it('shows the field errors of input.ts as they came and keeps everything typed', async () => {
    commands.submitSetCardLinks.mockResolvedValue(refusal('invalid', { fields: { prUrl: 'Enter a web address that starts with http:// or https:// and has no spaces' } }))
    const state = await actions.setLinksAction('p', 3, links, form({ ...typed, prUrl: 'javascript:x' }))
    expect(state.fields.prUrl).toMatch(/^Enter a web address/)
    expect(state.values.prUrl).toBe('javascript:x')
    expect(state.saved).toBeUndefined()
  })

  it('carries the version of every refused post that shows the typed values again, and none on a success', async () => {
    commands.submitSetCardLinks.mockResolvedValue(refusal('stale', { currentVersion: 9 }))
    expect((await actions.setLinksAction('p', 3, links, form(typed))).version).toBe(4)
    commands.submitSetCardLinks.mockResolvedValue(refusal('invalid', { fields: { prUrl: 'x' } }))
    expect((await actions.setLinksAction('p', 3, links, form(typed))).version).toBe(4)
    commands.submitSetCardLinks.mockRejectedValue(new Error('boom'))
    expect((await actions.setLinksAction('p', 3, links, form(typed))).version).toBe(4)
    commands.submitSetCardLinks.mockResolvedValue(ok(5))
    expect((await actions.setLinksAction('p', 3, links, form(typed))).version).toBeUndefined()
    // A version that cannot be read as one is not carried.
    commands.submitSetCardLinks.mockResolvedValue(refusal('stale', { currentVersion: 9 }))
    expect((await actions.setLinksAction('p', 3, links, form({ ...typed, baseVersion: 'abc' }))).version).toBeUndefined()
  })

  it('refuses a stale version and an archived card with their sentences', async () => {
    commands.submitSetCardLinks.mockResolvedValue(refusal('stale', { currentVersion: 9 }))
    expect((await actions.setLinksAction('p', 3, links, form(typed))).stale).toBe(true)
    commands.submitSetCardLinks.mockResolvedValue(refusal('archived'))
    expect((await actions.setLinksAction('p', 3, links, form(typed))).form).toBe("This card is archived, so it can't be changed. Reload the page to restore it.")
  })
})
