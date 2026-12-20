import { beforeEach, describe, expect, it, vi } from 'vitest'

// The commands and the card loader are mocked: these tests are about what the edit and criterion actions do with the answer.
const commands = vi.hoisted(() => ({
  submitEditCard: vi.fn(),
  submitAddCriterion: vi.fn(),
  submitEditCriterion: vi.fn(),
  submitRemoveCriterion: vi.fn(),
}))
vi.mock('./commands', () => commands)
const loadCard = vi.hoisted(() => vi.fn())
vi.mock('./loaders', () => ({ loadCard }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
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

const { editCardAction, addCriterionAction, editCriterionAction, removeCriterionAction } = await import('./actions')

const form = (entries: Record<string, string> = {}) => {
  const fd = new FormData()
  for (const [k, v] of Object.entries(entries)) fd.append(k, v)
  return fd
}
const blank = { values: {} as never, fields: {} }
const ok = (over: object = {}) => ({ ok: true, value: { number: 3, version: 5, changed: true, returned: false, criterionNumber: 2, ...over } })

beforeEach(() => vi.clearAllMocks())

describe('editCardAction', () => {
  it('says nothing changed in place, keeping what was typed, instead of redirecting like a save', async () => {
    commands.submitEditCard.mockResolvedValue(ok({ changed: false }))
    const state = await editCardAction('p', 3, blank, form({ title: 'T', type: 'bug', problem: 'kept', version: '5' }))
    expect(state.saved).toBe('Nothing changed, so nothing was saved.')
    expect(state.values.problem).toBe('kept')
  })

  it('redirects to the card with the new version after a real change', async () => {
    commands.submitEditCard.mockResolvedValue(ok())
    await expect(editCardAction('p', 3, blank, form({ title: 'T', type: 'bug', version: '4' }))).rejects.toThrow('NEXT_REDIRECT /projects/p/cards/3?saved=5#card-status')
  })

  it('shows needs-confirmation at the checkbox, with a sentence that ends with what to do', async () => {
    commands.submitEditCard.mockResolvedValue({ ok: false, reason: 'needs-confirmation' })
    const state = await editCardAction('p', 3, blank, form({ title: 'T', type: 'bug', version: '4' }))
    expect(state.fields.confirmReturn).toMatch(/removes the approval\. Tick the box above to save the change\.$/)
  })
})

describe('the sentence when a criterion change sent the card back', () => {
  it('mentions the approval only when the card was in an approved stage', async () => {
    commands.submitAddCriterion.mockResolvedValue(ok({ returned: true, criterionNumber: 4 }))
    const approved = await addCriterionAction('p', 3, blank, form({ text: 'x', version: '4', stage: 'ready' }))
    expect(approved.saved).toBe('AC4 added. The card went back to Refining and its approval was removed.')
    const awaiting = await addCriterionAction('p', 3, blank, form({ text: 'x', version: '4', stage: 'awaiting-approval' }))
    expect(awaiting.saved).toBe('AC4 added. The card went back to Refining because the checklist was no longer complete.')
    expect(awaiting.saved).not.toContain('approval was removed')
    const missing = await addCriterionAction('p', 3, blank, form({ text: 'x', version: '4' }))
    expect(missing.saved).not.toContain('approval was removed')
  })
})

describe('a criterion that was not found', () => {
  it('is the not-found page when the card or project is gone too', async () => {
    loadCard.mockResolvedValue({ ok: false, reason: 'not-found' })
    commands.submitEditCriterion.mockResolvedValue({ ok: false, reason: 'not-found' })
    await expect(editCriterionAction('p', 3, 1, blank, form({ text: 'x', version: '4' }))).rejects.toThrow('NEXT_NOT_FOUND')
    commands.submitRemoveCriterion.mockResolvedValue({ ok: false, reason: 'not-found' })
    await expect(removeCriterionAction('p', 3, 1, blank, form({ version: '4' }))).rejects.toThrow('NEXT_NOT_FOUND')
  })

  it('is a sentence at the form when only the criterion is gone', async () => {
    loadCard.mockResolvedValue({ ok: true, value: {}, canManage: true, canApprove: false })
    commands.submitEditCriterion.mockResolvedValue({ ok: false, reason: 'not-found' })
    const edit = await editCriterionAction('p', 3, 1, blank, form({ text: 'kept', version: '4' }))
    expect(edit.form).toBe('Could not find AC1 on this card. Reload the page to see the current list.')
    expect(edit.values.text).toBe('kept')
    commands.submitRemoveCriterion.mockResolvedValue({ ok: false, reason: 'not-found' })
    expect((await removeCriterionAction('p', 3, 2, blank, form({ version: '4' }))).form).toContain('Could not find AC2')
  })
})

describe('the version a refused post carried', () => {
  const stale = { ok: false, reason: 'stale', currentVersion: 9 }
  const refusals = [
    stale,
    { ok: false, reason: 'invalid', fields: { title: 'Enter a title' } },
    { ok: false, reason: 'needs-confirmation' },
    { ok: false, reason: 'archived' },
    { ok: false, reason: 'forbidden' },
    { ok: false, reason: 'no-stage' },
  ]
  const calls = [
    ['editCardAction', commands.submitEditCard, (v: string) => editCardAction('p', 3, blank, form({ title: 'T', type: 'bug', version: v }))],
    ['addCriterionAction', commands.submitAddCriterion, (v: string) => addCriterionAction('p', 3, blank, form({ text: 'x', version: v }))],
    ['editCriterionAction', commands.submitEditCriterion, (v: string) => editCriterionAction('p', 3, 1, blank, form({ text: 'x', version: v }))],
    ['removeCriterionAction', commands.submitRemoveCriterion, (v: string) => removeCriterionAction('p', 3, 1, blank, form({ version: v }))],
  ] as const

  it.each(calls)('%s: every refused state carries the posted version, not the current one', async (_name, command, run) => {
    for (const refusal of refusals) {
      command.mockResolvedValue(refusal)
      const state = (await run('4')) as { version?: number }
      expect(state.version, String(refusal.reason)).toBe(4)
    }
  })

  it.each(['editCriterionAction', 'removeCriterionAction'] as const)('%s: a criterion that is gone is a refusal that carries it too', async (name) => {
    loadCard.mockResolvedValue({ ok: true, value: {}, canManage: true, canApprove: false })
    const command = name === 'editCriterionAction' ? commands.submitEditCriterion : commands.submitRemoveCriterion
    command.mockResolvedValue({ ok: false, reason: 'not-found' })
    const state =
      name === 'editCriterionAction'
        ? await editCriterionAction('p', 3, 1, blank, form({ text: 'x', version: '4' }))
        : await removeCriterionAction('p', 3, 1, blank, form({ version: '4' }))
    expect(state.version).toBe(4)
  })

  it.each(calls)('%s: a version that cannot be read is not echoed', async (_name, command, run) => {
    command.mockResolvedValue(stale)
    for (const bad of ['', 'abc', '0', '-1', '1.5']) expect(((await run(bad)) as { version?: number }).version, bad).toBeUndefined()
  })

  it('successful in-place answers carry no version, so a save never makes the next one stale', async () => {
    commands.submitEditCard.mockResolvedValue(ok({ changed: false }))
    expect((await editCardAction('p', 3, blank, form({ title: 'T', type: 'bug', version: '4' }))).version).toBeUndefined()
    commands.submitAddCriterion.mockResolvedValue(ok())
    expect((await addCriterionAction('p', 3, blank, form({ text: 'x', version: '4' }))).version).toBeUndefined()
    commands.submitEditCriterion.mockResolvedValue(ok())
    expect((await editCriterionAction('p', 3, 1, blank, form({ text: 'x', version: '4' }))).version).toBeUndefined()
  })
})
