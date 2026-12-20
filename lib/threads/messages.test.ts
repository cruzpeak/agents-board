import { describe, expect, it } from 'vitest'
import { ARCHIVED_MESSAGE } from '@/lib/cards/messages'
import { FORBIDDEN_MESSAGE } from '@/lib/members/messages'
import { refusalFromDbError, type ThreadRefusal } from './data'
import { threadRefusalMessage } from './messages'

/** What postgres.js throws, wrapped the way Drizzle wraps it. */
const dbError = (code: string, extra: { constraint_name?: string; message?: string } = {}) =>
  Object.assign(new Error('Failed query'), { cause: Object.assign(new Error(extra.message ?? 'db'), { code, ...extra }) })

describe('the Decision sentences', () => {
  it('say exactly what the brief says', () => {
    expect(threadRefusalMessage({ ok: false, reason: 'not-a-decision' })).toBe('That entry is not a Decision, so no option can be picked for it.')
    expect(threadRefusalMessage({ ok: false, reason: 'not-approver' })).toBe('Picking an option needs the Approver role in this project.')
    expect(threadRefusalMessage({ ok: false, reason: 'no-approver-role' })).toBe("This project has no Approver role, so a Decision can't be asked.")
    expect(threadRefusalMessage({ ok: false, reason: 'already-closed', what: 'decision', how: 'picked' })).toBe('This Decision was already decided. Reload the page to see the option picked.')
    expect(threadRefusalMessage({ ok: false, reason: 'already-closed', what: 'decision', how: 'withdrawn' })).toBe('This Decision was withdrawn. Reload the page to see it.')
  })
})

describe('threadRefusalMessage', () => {
  it('says something for every refusal that is not shown elsewhere', () => {
    const refusals: ThreadRefusal[] = [
      { ok: false, reason: 'forbidden' },
      { ok: false, reason: 'archived' },
      { ok: false, reason: 'bad-addressee' },
      { ok: false, reason: 'not-a-question' },
      { ok: false, reason: 'already-closed', what: 'question', how: 'answered' },
      { ok: false, reason: 'already-closed', what: 'question', how: 'withdrawn' },
      { ok: false, reason: 'already-closed', what: 'question', how: null },
      { ok: false, reason: 'already-closed', what: 'decision', how: 'picked' },
      { ok: false, reason: 'already-closed', what: 'decision', how: 'withdrawn' },
      { ok: false, reason: 'already-closed', what: 'decision', how: null },
      { ok: false, reason: 'not-a-decision' },
      { ok: false, reason: 'not-approver' },
      { ok: false, reason: 'no-approver-role' },
      { ok: false, reason: 'already-removed' },
      { ok: false, reason: 'nothing-to-remove' },
    ]
    const texts = refusals.map((r) => threadRefusalMessage(r))
    for (const t of texts) expect(t).toEqual(expect.any(String))
    expect(new Set(texts).size).toBe(texts.length)
  })

  it('uses the card messages for forbidden and archived', () => {
    expect(threadRefusalMessage({ ok: false, reason: 'forbidden' })).toBe(FORBIDDEN_MESSAGE)
    expect(threadRefusalMessage({ ok: false, reason: 'archived' }, 'board')).toBe(ARCHIVED_MESSAGE)
    expect(threadRefusalMessage({ ok: false, reason: 'archived' }, 'page')).toContain('Reload the page')
  })

  it('leaves invalid and not-found to the page', () => {
    expect(threadRefusalMessage({ ok: false, reason: 'not-found' })).toBeUndefined()
    expect(threadRefusalMessage({ ok: false, reason: 'invalid', fields: { body: 'x' } })).toBeUndefined()
  })

  it('names how a closed question was closed', () => {
    expect(threadRefusalMessage({ ok: false, reason: 'already-closed', what: 'question', how: 'answered' })).toContain('answered')
    expect(threadRefusalMessage({ ok: false, reason: 'already-closed', what: 'question', how: 'withdrawn' })).toContain('withdrawn')
  })
})

describe('refusalFromDbError: the database refuses by trigger (23001) or by a check (23514)', () => {
  it('the trigger of the closing fields and of the removal fields', () => {
    expect(refusalFromDbError(dbError('23001', { message: 'card_entries closing fields are set once' }))).toEqual({ ok: false, reason: 'already-closed', what: 'question', how: null })
    expect(refusalFromDbError(dbError('23001', { message: 'card_entries removal fields are set once' }))).toEqual({ ok: false, reason: 'already-removed' })
  })

  it('the checks on the text, the removal and the closing', () => {
    expect(refusalFromDbError(dbError('23514', { constraint_name: 'card_entries_body_check' }))).toMatchObject({ reason: 'invalid', fields: { body: expect.any(String) } })
    expect(refusalFromDbError(dbError('23514', { constraint_name: 'card_entries_body_required_check' }))).toMatchObject({ reason: 'invalid' })
    expect(refusalFromDbError(dbError('23514', { constraint_name: 'card_entries_removed_check' }))).toEqual({ ok: false, reason: 'already-removed' })
    expect(refusalFromDbError(dbError('23514', { constraint_name: 'card_entries_removed_body_check' }))).toEqual({ ok: false, reason: 'already-removed' })
    expect(refusalFromDbError(dbError('23514', { constraint_name: 'card_entries_closed_check' }))).toEqual({ ok: false, reason: 'already-closed', what: 'question', how: null })
    expect(refusalFromDbError(dbError('23514', { constraint_name: 'card_entries_closed_answer_check' }))).toEqual({ ok: false, reason: 'already-closed', what: 'question', how: null })
  })

  it('the checks and triggers of a Decision', () => {
    expect(refusalFromDbError(dbError('23514', { constraint_name: 'card_entries_closed_option_check' }))).toEqual({ ok: false, reason: 'already-closed', what: 'decision', how: null })
    expect(refusalFromDbError(dbError('23514', { constraint_name: 'card_entries_decision_body_check' }))).toMatchObject({ reason: 'invalid', fields: { context: expect.any(String) } })
    for (const constraint_name of [
      'card_decision_options_position_check',
      'card_decision_options_label_check',
      'card_decision_options_trade_off_check',
      'card_decision_options_removed_check',
    ]) {
      expect(refusalFromDbError(dbError('23514', { constraint_name }))).toMatchObject({ reason: 'invalid', fields: { options: expect.any(String) } })
    }
    for (const message of ['a decision has 2 to 4 options and exactly one recommended', 'card_decision_options belong to a decision entry']) {
      expect(refusalFromDbError(dbError('23514', { message }))).toMatchObject({ reason: 'invalid', fields: { options: 'Give 2 to 4 options' } })
    }
    for (const constraint_name of ['card_decision_options_entry_position_key', 'card_decision_options_one_recommended_idx']) {
      expect(refusalFromDbError(dbError('23505', { constraint_name }))).toMatchObject({ reason: 'invalid', fields: { options: expect.any(String) } })
    }
  })

  it('the second answer to a question', () => {
    expect(refusalFromDbError(dbError('23505', { constraint_name: 'card_entries_answers_entry_id_key' }))).toEqual({ ok: false, reason: 'already-closed', what: 'question', how: 'answered' })
  })

  it('anything else is not ours: null, so it is rethrown', () => {
    expect(refusalFromDbError(dbError('23001', { message: 'card_entries.number cannot be changed' }))).toBeNull()
    expect(refusalFromDbError(dbError('23514', { constraint_name: 'card_entries_kind_check' }))).toBeNull()
    expect(refusalFromDbError(dbError('23505', { constraint_name: 'card_entries_card_number_key' }))).toBeNull()
    expect(refusalFromDbError(dbError('40P01'))).toBeNull()
    expect(refusalFromDbError(new Error('boom'))).toBeNull()
    expect(refusalFromDbError(undefined)).toBeNull()
  })
})
