import { beforeEach, describe, expect, it, vi } from 'vitest'
import { FORBIDDEN_MESSAGE } from '@/lib/members/messages'

// The commands are mocked: these tests are about what each action of the thread does with the command's answer.
const commands = vi.hoisted(() => ({
  submitComment: vi.fn(),
  submitQuestion: vi.fn(),
  submitAnswer: vi.fn(),
  submitWithdraw: vi.fn(),
  submitRemoveText: vi.fn(),
  submitDecision: vi.fn(),
  submitPick: vi.fn(),
  submitWithdrawDecision: vi.fn(),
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
const { emptyComposerState, emptyDecisionState, emptyEntryFormState, emptyPickState } = await import('./form-state')
const { decisionFieldErrors, decisionRows } = await import('./decision-rows')
const { BAD_ADDRESSEE_MESSAGE } = await import('./messages')

const form = (entries: Record<string, string> = {}) => {
  const fd = new FormData()
  for (const [k, v] of Object.entries(entries)) fd.append(k, v)
  return fd
}
const ROLE = '8a7d4c11-0f3e-4b52-8c3d-9e5a6b7c8d22'
const USER = '3f1c9a52-5b1e-4d0c-9a4e-0b7f6d2a1c11'
const posted = (entry = 14, users: string[] = [], roles: string[] = []) => ({ ok: true, value: { entry, tagged: { users, roles } } })
const refusal = (reason: string, extra: object = {}) => ({ ok: false, reason, ...extra })
const post = (fd: FormData) => actions.postToThreadAction('p', 3, emptyComposerState, fd)
const redirectOf = async (run: () => Promise<unknown>) => {
  const error = await run().then(
    () => null,
    (e: Error) => e,
  )
  return error?.message
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

describe('postToThreadAction', () => {
  it('a comment ignores to and blocking', async () => {
    commands.submitComment.mockResolvedValue(posted())
    await post(form({ kind: 'comment', body: 'hi', to: `role:${ROLE}`, blocking: 'on' }))
    expect(commands.submitComment).toHaveBeenCalledWith('p', 3, { body: 'hi' })
    expect(commands.submitQuestion).not.toHaveBeenCalled()
  })

  it('anything but exactly "question" is a comment', async () => {
    commands.submitComment.mockResolvedValue(posted())
    for (const kind of ['Question', 'question ', '', 'comment']) await post(form({ kind, body: 'hi' }))
    await post(form({ body: 'hi' }))
    expect(commands.submitComment).toHaveBeenCalledTimes(5)
    expect(commands.submitQuestion).not.toHaveBeenCalled()
  })

  it('a question splits user: and role:, and anything else is the missing-addressee error', async () => {
    commands.submitQuestion.mockResolvedValue(posted())
    await post(form({ kind: 'question', body: 'q', to: `user:${USER}`, blocking: 'on' }))
    expect(commands.submitQuestion).toHaveBeenLastCalledWith('p', 3, { body: 'q', blocking: 'on', toUserId: USER })
    await post(form({ kind: 'question', body: 'q', to: `role:${ROLE}` }))
    expect(commands.submitQuestion).toHaveBeenLastCalledWith('p', 3, { body: 'q', blocking: null, toRoleId: ROLE })
    for (const to of ['', 'x', `team:${ROLE}`, ROLE, `:${ROLE}`, 'user']) {
      await post(form({ kind: 'question', body: 'q', to }))
      expect(commands.submitQuestion.mock.lastCall?.[2], to).toEqual({ body: 'q', blocking: null })
    }
    // The first colon splits: what follows is the id as sent, and the data layer refuses it.
    await post(form({ kind: 'question', body: 'q', to: `user:${USER}:extra` }))
    expect(commands.submitQuestion.mock.lastCall?.[2]).toEqual({ body: 'q', blocking: null, toUserId: `${USER}:extra` })
  })

  it('a success answers in place with Posted as mN and the tags, clears the values, and revalidates the card and the board', async () => {
    commands.submitQuestion.mockResolvedValue(posted(14, ['ana'], ['qa']))
    const state = await post(form({ kind: 'question', body: 'q @ana @qa', to: `role:${ROLE}`, blocking: 'on' }))
    expect(state).toEqual({ values: emptyComposerState.values, fields: {}, saved: 'Posted as m14. Tagged @ana, @qa.', posted: 14 })
    expect(revalidatePath).toHaveBeenCalledWith('/projects/[slug]/cards/[number]', 'page')
    expect(revalidatePath).toHaveBeenCalledWith('/projects/[slug]/board', 'page')
    commands.submitComment.mockResolvedValue(posted(15))
    expect((await post(form({ body: 'plain' }))).saved).toBe('Posted as m15.')
  })

  it('bad-addressee is shown at the select', async () => {
    commands.submitQuestion.mockResolvedValue(refusal('bad-addressee'))
    const state = await post(form({ kind: 'question', body: 'q', to: `user:${USER}` }))
    expect(state.fields).toEqual({ to: BAD_ADDRESSEE_MESSAGE })
    expect(state.form).toBeUndefined()
  })

  it('invalid fields go on their fields, and the ones the box does not have are not shown', async () => {
    commands.submitQuestion.mockResolvedValue(refusal('invalid', { fields: { body: 'Write something', to: 'Choose who the question is for', blocking: 'Nope' } }))
    expect((await post(form({ kind: 'question', body: '', to: '' }))).fields).toEqual({ body: 'Write something', to: 'Choose who the question is for', blocking: 'Nope' })
    commands.submitComment.mockResolvedValue(refusal('invalid', { fields: { question: 'x' } }))
    expect(await post(form({ body: 'x' }))).toMatchObject({ fields: {}, form: 'Could not save. Try again.' })
  })

  it('every refusal keeps what was typed', async () => {
    const typed = { kind: 'question', body: 'My  text\nwith lines', to: `role:${ROLE}`, blocking: 'on' }
    const kept = { kind: 'question' as const, body: 'My  text\nwith lines', to: `role:${ROLE}`, blocking: true }
    for (const answer of [
      refusal('invalid', { fields: { body: 'Write something' } }),
      refusal('bad-addressee'),
      refusal('archived'),
      refusal('forbidden'),
      new Error('db down'),
    ]) {
      if (answer instanceof Error) commands.submitQuestion.mockRejectedValue(answer)
      else commands.submitQuestion.mockResolvedValue(answer)
      expect((await post(form(typed))).values).toEqual(kept)
    }
    commands.submitComment.mockResolvedValue(refusal('archived'))
    expect((await post(form({ body: 'keep me', to: `role:${ROLE}` }))).values).toEqual({ kind: 'comment', body: 'keep me', to: `role:${ROLE}`, blocking: false })
  })

  it('forbidden and archived are form messages', async () => {
    commands.submitComment.mockResolvedValue(refusal('forbidden'))
    expect((await post(form({ body: 'x' }))).form).toBe(FORBIDDEN_MESSAGE)
    commands.submitComment.mockResolvedValue(refusal('archived'))
    expect((await post(form({ body: 'x' }))).form).toMatch(/archived/i)
  })

  it('not-found is the not-found page', async () => {
    commands.submitComment.mockResolvedValue(refusal('not-found'))
    await expect(post(form({ body: 'x' }))).rejects.toThrow('NEXT_NOT_FOUND')
  })

  it('an unexpected failure is the plain message, logged once and redacted', async () => {
    commands.submitComment.mockRejectedValue(new Error('connection to postgres://user:secret@host failed'))
    const state = await post(form({ body: 'x' }))
    expect(state).toMatchObject({ form: 'Could not save. Try again.', values: { body: 'x' } })
    expect(console.error).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toContain('secret')
  })
})

describe('answer, withdraw and remove', () => {
  it('redirect to the checked note with the bound number, never a number from the form', async () => {
    commands.submitAnswer.mockResolvedValue(posted(14))
    const evil = form({ body: 'the answer', question: '99', entry: '98' })
    expect(await redirectOf(() => actions.answerQuestionAction('p', 3, 5, emptyEntryFormState, evil))).toBe('NEXT_REDIRECT /projects/p/cards/3?done=answered&entry=5#thread-status')
    expect(commands.submitAnswer).toHaveBeenCalledWith('p', 3, { question: 5, body: 'the answer' })

    commands.submitWithdraw.mockResolvedValue({ ok: true, value: { question: 6 } })
    expect(await redirectOf(() => actions.withdrawQuestionAction('p', 3, 6, emptyEntryFormState, evil))).toBe('NEXT_REDIRECT /projects/p/cards/3?done=withdrawn&entry=6#thread-status')
    expect(commands.submitWithdraw).toHaveBeenCalledWith('p', 3, 6)

    commands.submitRemoveText.mockResolvedValue({ ok: true, value: { entry: 7, withdrew: false } })
    expect(await redirectOf(() => actions.removeEntryTextAction('p', 3, 7, emptyEntryFormState, evil))).toBe('NEXT_REDIRECT /projects/p/cards/3?done=removed&entry=7#thread-status')
    expect(commands.submitRemoveText).toHaveBeenCalledWith('p', 3, 7)
    expect(revalidatePath).toHaveBeenCalledWith('/projects/[slug]/cards/[number]', 'page')
    // An answer, a withdrawal and a removed text close items of the owner's inbox: the signed-in shell, which counts them, is re-rendered.
    expect(revalidatePath).toHaveBeenCalledWith('/', 'layout')
  })

  it('every success that can close an item of the owner\'s inbox re-renders the shell: the answer, the withdrawal, the removed text and the posts', async () => {
    const evil = form({ question: '9' })
    for (const [name, run] of [
      ['answer', async () => { commands.submitAnswer.mockResolvedValue({ ok: true, value: { entry: 8, tagged: { users: [], roles: [] } } }); return redirectOf(() => actions.answerQuestionAction('p', 3, 6, emptyEntryFormState, evil)) }],
      ['withdraw', async () => { commands.submitWithdraw.mockResolvedValue({ ok: true, value: { question: 6 } }); return redirectOf(() => actions.withdrawQuestionAction('p', 3, 6, emptyEntryFormState, evil)) }],
      ['remove text', async () => { commands.submitRemoveText.mockResolvedValue({ ok: true, value: { entry: 7, withdrew: true } }); return redirectOf(() => actions.removeEntryTextAction('p', 3, 7, emptyEntryFormState, evil)) }],
      ['post', async () => { commands.submitComment.mockResolvedValue(posted(15)); await post(form({ kind: 'comment', body: 'hi' })); return 'in place' }],
    ] as const) {
      revalidatePath.mockClear()
      await run()
      expect(revalidatePath, name).toHaveBeenCalledWith('/', 'layout')
    }
  })

  it('refusals are form messages, and a refused answer keeps its text', async () => {
    const closed = refusal('already-closed', { how: 'answered' })
    for (const answer of [closed, refusal('not-a-question'), refusal('archived'), refusal('forbidden'), refusal('already-removed'), refusal('nothing-to-remove')]) {
      commands.submitAnswer.mockResolvedValue(answer)
      const state = await actions.answerQuestionAction('p', 3, 5, emptyEntryFormState, form({ body: 'my answer' }))
      expect(state.form, answer.reason).toBeTruthy()
      expect(state.values).toEqual({ body: 'my answer' })
    }
    commands.submitAnswer.mockResolvedValue(closed)
    expect((await actions.answerQuestionAction('p', 3, 5, emptyEntryFormState, form({ body: 'x' }))).form).toBe('This question was already answered. Reload the page to see the answer.')
    expect(revalidatePath).not.toHaveBeenCalled()
  })

  it('an invalid body is shown at the field', async () => {
    commands.submitAnswer.mockResolvedValue(refusal('invalid', { fields: { body: 'Write something' } }))
    expect(await actions.answerQuestionAction('p', 3, 5, emptyEntryFormState, form({ body: ' ' }))).toEqual({ values: { body: ' ' }, fields: { body: 'Write something' } })
  })

  it('an invalid bound number says to reload', async () => {
    commands.submitAnswer.mockResolvedValue(refusal('invalid', { fields: { question: 'Choose the question to answer' } }))
    expect((await actions.answerQuestionAction('p', 3, 0, emptyEntryFormState, form({ body: 'x' }))).form).toBe('Reload the page and try again.')
    commands.submitWithdraw.mockResolvedValue(refusal('invalid', { fields: { question: 'Choose the question to answer' } }))
    expect((await actions.withdrawQuestionAction('p', 3, 0, emptyEntryFormState, form())).form).toBe('Reload the page and try again.')
    commands.submitRemoveText.mockResolvedValue(refusal('invalid', { fields: { entry: 'Choose an entry' } }))
    expect((await actions.removeEntryTextAction('p', 3, 0, emptyEntryFormState, form())).form).toBe('Reload the page and try again.')
  })

  it('not-found is the not-found page', async () => {
    commands.submitWithdraw.mockResolvedValue(refusal('not-found'))
    await expect(actions.withdrawQuestionAction('p', 3, 5, emptyEntryFormState, form())).rejects.toThrow('NEXT_NOT_FOUND')
  })

  it('an unexpected failure is the plain message', async () => {
    commands.submitRemoveText.mockRejectedValue(new Error('boom'))
    expect((await actions.removeEntryTextAction('p', 3, 7, emptyEntryFormState, form())).form).toBe('Could not save. Try again.')
    commands.submitAnswer.mockRejectedValue(new Error('boom'))
    expect(await actions.answerQuestionAction('p', 3, 5, emptyEntryFormState, form({ body: 'keep' }))).toEqual({ values: { body: 'keep' }, fields: {}, form: 'Could not save. Try again.' })
  })
})

describe('decisionRows, the two rules that belong to the form', () => {
  const values = (over: Record<string, string | boolean> = {}) => ({ ...emptyDecisionState.values, option1: 'A', option1TradeOff: 'a', option2: 'B', option2TradeOff: 'b', recommended: '1', ...over })
  it('drops a third or fourth row that is fully empty, and keeps rows 1 and 2 as typed', () => {
    expect(decisionRows(values())).toEqual({ kept: [1, 2], options: [{ label: 'A', tradeOff: 'a' }, { label: 'B', tradeOff: 'b' }], recommended: 1 })
    expect(decisionRows(values({ option1: '', option1TradeOff: '' })).kept).toEqual([1, 2])
    expect(decisionRows(values({ option3: '  ', option3TradeOff: '\n' })).kept).toEqual([1, 2])
  })
  it('keeps a row with only one of its two fields, so the data layer refuses the empty one', () => {
    expect(decisionRows(values({ option3: 'C' })).options[2]).toEqual({ label: 'C', tradeOff: '' })
    expect(decisionRows(values({ option4TradeOff: 'd' })).options[2]).toEqual({ label: '', tradeOff: 'd' })
  })
  it('turns the radio into the position among the rows kept', () => {
    expect(decisionRows(values({ option4: 'D', option4TradeOff: 'd', recommended: '4' }))).toMatchObject({ kept: [1, 2, 4], recommended: 3 })
    expect(decisionRows(values({ option3: 'C', option3TradeOff: 'c', recommended: '3' })).recommended).toBe(3)
  })
  it('a radio on a dropped row, on none, or on nothing sensible is no choice', () => {
    for (const recommended of ['3', '4', '', '0', '5', 'x', '1 ', '01']) expect(decisionRows(values({ recommended })).recommended, recommended).toBeNull()
  })
  it('errors come back on the form rows, whatever the position among the kept ones', () => {
    expect(
      decisionFieldErrors([1, 2, 4], { option3: 'Write the option', option3TradeOff: 'Write its trade-off', recommended: 'Choose the recommended option', context: 'Write the context', question: 'x' }),
    ).toEqual({
      option4: 'Write the option',
      option4TradeOff: 'Write its trade-off',
      recommended: 'Choose the recommended option',
      context: 'Write the context',
    })
  })
})

describe('askDecisionAction', () => {
  const ask = (fd: FormData) => actions.askDecisionAction('p', 3, emptyDecisionState, fd)
  const typed = { context: 'Which?', blocking: 'on', option1: 'Queue', option1TradeOff: 'Slow', option2: 'Call', option2TradeOff: 'Coupled', option4: 'Cron', option4TradeOff: 'Late', recommended: '4' }

  it('sends the rows kept and the recommended position, and the flag as posted', async () => {
    commands.submitDecision.mockResolvedValue(posted(9))
    await ask(form(typed))
    expect(commands.submitDecision).toHaveBeenCalledWith('p', 3, {
      context: 'Which?',
      blocking: 'on',
      options: [
        { label: 'Queue', tradeOff: 'Slow' },
        { label: 'Call', tradeOff: 'Coupled' },
        { label: 'Cron', tradeOff: 'Late' },
      ],
      recommended: 3,
    })
  })

  it('a success empties the form, says Asked as m9, and revalidates the whole layout', async () => {
    commands.submitDecision.mockResolvedValue(posted(9))
    expect(await ask(form(typed))).toEqual({ values: emptyDecisionState.values, fields: {}, saved: 'Asked as m9.', posted: 9 })
    expect(revalidatePath).toHaveBeenCalledWith('/', 'layout')
  })

  it('an invalid answer goes on the form rows and keeps every typed value', async () => {
    commands.submitDecision.mockResolvedValue(refusal('invalid', { fields: { option3: 'Write the option', option3TradeOff: 'Write its trade-off' } }))
    const state = await ask(form(typed))
    expect(state.fields).toEqual({ option4: 'Write the option', option4TradeOff: 'Write its trade-off' })
    expect(state.values).toMatchObject({ context: 'Which?', blocking: true, option4: 'Cron', option4TradeOff: 'Late', recommended: '4', option3: '' })
    expect(revalidatePath).not.toHaveBeenCalled()
  })

  it('a radio on a dropped row reaches the data layer as no recommended option', async () => {
    commands.submitDecision.mockResolvedValue(refusal('invalid', { fields: { recommended: 'Choose the recommended option' } }))
    const state = await ask(form({ ...typed, recommended: '3' }))
    expect(commands.submitDecision.mock.lastCall?.[2].recommended).toBeNull()
    expect(state.fields).toEqual({ recommended: 'Choose the recommended option' })
  })

  it('no-approver-role, archived and forbidden are form messages; not-found is the not-found page', async () => {
    for (const reason of ['no-approver-role', 'archived', 'forbidden']) {
      commands.submitDecision.mockResolvedValue(refusal(reason))
      const state = await ask(form(typed))
      expect(state.form, reason).toBeTruthy()
      expect(state.values.context).toBe('Which?')
    }
    commands.submitDecision.mockResolvedValue(refusal('not-found'))
    await expect(ask(form(typed))).rejects.toThrow('NEXT_NOT_FOUND')
  })

  it('an unexpected failure is the plain message', async () => {
    commands.submitDecision.mockRejectedValue(new Error('boom'))
    expect(await ask(form(typed))).toMatchObject({ form: 'Could not save. Try again.', values: { context: 'Which?' } })
  })
})

describe('pick and withdraw a Decision', () => {
  it('the pick reads only the option from the form: the Decision and everything else come from the bound number', async () => {
    commands.submitPick.mockResolvedValue({ ok: true, value: { decision: 9, option: 2 } })
    const evil = form({ option: '2', decision: '99', entry: '98', question: '97', project: 'other', card: '5', recommended: '1' })
    expect(await redirectOf(() => actions.pickOptionAction('p', 3, 9, emptyPickState, evil))).toBe('NEXT_REDIRECT /projects/p/cards/3?done=picked&entry=9#thread-status')
    expect(commands.submitPick).toHaveBeenCalledWith('p', 3, { decision: 9, option: '2' })
    expect(revalidatePath).toHaveBeenCalledWith('/', 'layout')
  })

  it('a pick without an option sends none, and the refusal is shown at the options with the bound Decision untouched', async () => {
    commands.submitPick.mockResolvedValue(refusal('invalid', { fields: { option: 'Choose an option' } }))
    expect(await actions.pickOptionAction('p', 3, 9, emptyPickState, form({ decision: '4' }))).toEqual({ values: { option: '' }, fields: { option: 'Choose an option' } })
    expect(commands.submitPick).toHaveBeenCalledWith('p', 3, { decision: 9, option: null })
  })

  it('from the inbox the same command, and back to the page naming the project, card and Decision', async () => {
    commands.submitPick.mockResolvedValue({ ok: true, value: { decision: 9, option: 1 } })
    expect(await redirectOf(() => actions.pickFromInboxAction('my project', 12, 9, emptyPickState, form({ option: '1', decision: '5' })))).toBe(
      'NEXT_REDIRECT /decisions?project=my%20project&card=12&entry=9#decisions-status',
    )
    expect(commands.submitPick).toHaveBeenCalledWith('my project', 12, { decision: 9, option: '1' })
    expect(revalidatePath).toHaveBeenCalledWith('/', 'layout')
  })

  it('refusals are form messages that keep the chosen option; a missing card is a page on the card and a sentence on the inbox', async () => {
    for (const answer of [refusal('not-approver'), refusal('already-closed', { what: 'decision', how: 'picked' }), refusal('archived'), refusal('not-a-decision'), refusal('forbidden')]) {
      commands.submitPick.mockResolvedValue(answer)
      for (const run of [actions.pickOptionAction, actions.pickFromInboxAction]) {
        const state = await run('p', 3, 9, emptyPickState, form({ option: '2' }))
        expect(state.form, answer.reason).toBeTruthy()
        expect(state.values).toEqual({ option: '2' })
      }
    }
    commands.submitPick.mockResolvedValue(refusal('already-closed', { what: 'decision', how: 'picked' }))
    expect((await actions.pickOptionAction('p', 3, 9, emptyPickState, form({ option: '2' }))).form).toBe('This Decision was already decided. Reload the page to see the option picked.')
    commands.submitPick.mockResolvedValue(refusal('not-found'))
    await expect(actions.pickOptionAction('p', 3, 9, emptyPickState, form({ option: '2' }))).rejects.toThrow('NEXT_NOT_FOUND')
    expect((await actions.pickFromInboxAction('p', 3, 9, emptyPickState, form({ option: '2' }))).form).toBe('Reload the page and try again.')
    expect(revalidatePath).not.toHaveBeenCalled()
  })

  it('withdrawing redirects to the checked note, and a refusal is a form message', async () => {
    commands.submitWithdrawDecision.mockResolvedValue({ ok: true, value: { decision: 9 } })
    expect(await redirectOf(() => actions.withdrawDecisionAction('p', 3, 9, emptyEntryFormState, form({ decision: '1' })))).toBe('NEXT_REDIRECT /projects/p/cards/3?done=withdrawn&entry=9#thread-status')
    expect(commands.submitWithdrawDecision).toHaveBeenCalledWith('p', 3, 9)
    expect(revalidatePath).toHaveBeenCalledWith('/', 'layout')
    commands.submitWithdrawDecision.mockResolvedValue(refusal('forbidden'))
    expect((await actions.withdrawDecisionAction('p', 3, 9, emptyEntryFormState, form())).form).toBe(FORBIDDEN_MESSAGE)
    commands.submitWithdrawDecision.mockResolvedValue(refusal('invalid', { fields: { decision: 'Choose the Decision' } }))
    expect((await actions.withdrawDecisionAction('p', 3, 0, emptyEntryFormState, form())).form).toBe('Reload the page and try again.')
  })

  it('an unexpected failure is the plain message and keeps the option', async () => {
    commands.submitPick.mockRejectedValue(new Error('boom'))
    expect(await actions.pickOptionAction('p', 3, 9, emptyPickState, form({ option: '3' }))).toEqual({ values: { option: '3' }, fields: {}, form: 'Could not save. Try again.' })
  })
})
