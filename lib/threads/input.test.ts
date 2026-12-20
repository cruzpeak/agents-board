import { describe, expect, it } from 'vitest'
import { DECISION_CONTEXT_MAX, ENTRY_BODY_MAX, OPTION_LABEL_MAX, OPTION_TRADE_OFF_MAX } from '@/lib/cards/limits'
import {
  BODY_EMPTY,
  CONTEXT_EMPTY,
  DECISION_MISSING,
  ENTRY_MISSING,
  OPTIONS_COUNT,
  OPTION_MISSING,
  RECOMMENDED_MISSING,
  QUESTION_MISSING,
  TO_MISSING,
  parseAnswerInput,
  parseCommentInput,
  parseDecisionInput,
  parseEntryNumber,
  parsePickInput,
  parseQuestionInput,
  parseQuestionToInput,
} from './input'

const U = '3f1c9a52-5b1e-4d0c-9a4e-0b7f6d2a1c11'
const R = '8a7d4c11-0f3e-4b52-8c3d-9e5a6b7c8d22'

describe('parseCommentInput', () => {
  it('trims, turns CRLF into LF and keeps inner line breaks', () => {
    expect(parseCommentInput({ body: '  hello\r\nworld  ' })).toEqual({ ok: true, data: { body: 'hello\nworld' } })
  })

  it('refuses a missing, empty or whitespace-only body', () => {
    for (const raw of [undefined, null, {}, { body: '' }, { body: '   \n\t ' }, { body: null }, { body: 3 }]) {
      expect(parseCommentInput(raw)).toMatchObject({ ok: false })
    }
    expect(parseCommentInput({ body: ' ' })).toEqual({ ok: false, fields: { body: BODY_EMPTY } })
  })

  it('refuses text with no visible character', () => {
    expect(parseCommentInput({ body: '\u200B\u200D⁠' })).toEqual({ ok: false, fields: { body: BODY_EMPTY } })
  })

  it('accepts exactly 10,000 characters and refuses one more, counting code points', () => {
    expect(parseCommentInput({ body: 'x'.repeat(ENTRY_BODY_MAX) }).ok).toBe(true)
    expect(parseCommentInput({ body: 'x'.repeat(ENTRY_BODY_MAX + 1) })).toMatchObject({ ok: false, fields: { body: expect.stringContaining('10000') } })
    expect(parseCommentInput({ body: '\u{1F600}'.repeat(ENTRY_BODY_MAX) }).ok).toBe(true)
    expect(parseCommentInput({ body: '\u{1F600}'.repeat(ENTRY_BODY_MAX + 1) }).ok).toBe(false)
  })

  it('refuses control characters and a lone surrogate', () => {
    expect(parseCommentInput({ body: 'a\u0000b' }).ok).toBe(false)
    expect(parseCommentInput({ body: 'a\uD800' }).ok).toBe(false)
    expect(parseCommentInput({ body: 'tab\tok' }).ok).toBe(true)
  })
})

describe('parseQuestionInput', () => {
  it('takes a user or a role, and blocking as a checkbox', () => {
    expect(parseQuestionInput({ body: 'Why?', toUserId: U })).toEqual({ ok: true, data: { body: 'Why?', blocking: false, to: { kind: 'user', id: U } } })
    expect(parseQuestionInput({ body: 'Why?', toRoleId: R, blocking: 'on' })).toEqual({ ok: true, data: { body: 'Why?', blocking: true, to: { kind: 'role', id: R } } })
    expect(parseQuestionInput({ body: 'Why?', toUserId: U, toRoleId: '' }).ok).toBe(true)
    expect(parseQuestionInput({ body: 'Why?', toUserId: U.toUpperCase() })).toMatchObject({ ok: true, data: { to: { id: U } } })
  })

  it('needs exactly one addressee', () => {
    for (const to of [{}, { toUserId: '', toRoleId: '' }, { toUserId: U, toRoleId: R }, { toUserId: 'nobody' }, { toRoleId: 7 }, { toUserId: U, toRoleId: 'x' }]) {
      expect(parseQuestionInput({ body: 'Why?', ...to })).toEqual({ ok: false, fields: { to: TO_MISSING } })
    }
  })

  it('reports the body and the addressee together', () => {
    expect(parseQuestionInput({ body: ' ' })).toEqual({ ok: false, fields: { body: BODY_EMPTY, to: TO_MISSING } })
  })

  it('refuses a blocking value that is neither yes nor no', () => {
    expect(parseQuestionInput({ body: 'Why?', toUserId: U, blocking: 'maybe' })).toMatchObject({ ok: false, fields: { blocking: expect.any(String) } })
  })
})

describe('parseAnswerInput', () => {
  it('takes the number of the question and the text', () => {
    expect(parseAnswerInput({ question: 5, body: 'Because' })).toEqual({ ok: true, data: { question: 5, body: 'Because' } })
    expect(parseAnswerInput({ question: '12', body: 'Because' })).toMatchObject({ ok: true, data: { question: 12 } })
  })

  it('refuses a question number that is not a positive integer', () => {
    for (const question of [undefined, 0, -1, 1.5, 'm5', '', null, 2 ** 31]) {
      expect(parseAnswerInput({ question, body: 'x' })).toEqual({ ok: false, fields: { question: QUESTION_MISSING } })
    }
  })

  it('refuses an empty answer', () => {
    expect(parseAnswerInput({ question: 1, body: ' ' })).toEqual({ ok: false, fields: { body: BODY_EMPTY } })
  })
})

describe('parseEntryNumber', () => {
  it('is a positive integer', () => {
    expect(parseEntryNumber('3')).toEqual({ ok: true, data: 3 })
    expect(parseEntryNumber(0)).toEqual({ ok: false, fields: { entry: ENTRY_MISSING } })
    expect(parseEntryNumber('x', 'question')).toEqual({ ok: false, fields: { question: QUESTION_MISSING } })
  })
})

describe('the blank fillers', () => {
  // The braille blank, the two Hangul fillers (leading and vowel), the Hangul filler and the halfwidth one: not white space and not
  // format characters, so a plain `[^\s\p{Cf}]` lets them pass, but nobody can see them. The same rule as the handoff texts.
  const FILLERS = ['\u2800', '\u3164', '\u115F', '\u1160', '\uFFA0']
  const blank = [...FILLERS, ...FILLERS.map((f) => ` ${f}\u200B ${f}\n`), FILLERS.join(''), `\u200B${FILLERS[0]}\u200D`]

  it('refuses a body of only U+2800, U+3164, U+115F, U+1160 or U+FFA0, alone or with spaces and zero-width characters, for a comment, a question and an answer', () => {
    for (const body of blank) {
      expect(parseCommentInput({ body }), JSON.stringify(body)).toEqual({ ok: false, fields: { body: BODY_EMPTY } })
      expect(parseQuestionInput({ body, toRoleId: R }), JSON.stringify(body)).toEqual({ ok: false, fields: { body: BODY_EMPTY } })
      expect(parseAnswerInput({ question: 2, body }), JSON.stringify(body)).toEqual({ ok: false, fields: { body: BODY_EMPTY } })
    }
  })

  it('accepts a filler beside a letter', () => {
    for (const f of FILLERS) {
      expect(parseCommentInput({ body: `${f}a${f}` })).toMatchObject({ ok: true })
      expect(parseQuestionInput({ body: `${f}?`, toRoleId: R })).toMatchObject({ ok: true })
      expect(parseAnswerInput({ question: 2, body: `ok ${f}` })).toMatchObject({ ok: true })
    }
  })
})

describe('parseDecisionInput', () => {
  const o = (n: number) => ({ label: `Option ${n}`, tradeOff: `Trade-off ${n}` })
  const ok = (over: Record<string, unknown> = {}) => ({ context: 'Which way?', blocking: false, options: [o(1), o(2)], recommended: 1, ...over })

  it('accepts 2 to 4 options and keeps the recommended position', () => {
    expect(parseDecisionInput(ok())).toEqual({ ok: true, data: { context: 'Which way?', blocking: false, options: [o(1), o(2)], recommended: 1 } })
    expect(parseDecisionInput(ok({ options: [o(1), o(2), o(3), o(4)], recommended: 4, blocking: 'on' }))).toMatchObject({ ok: true, data: { recommended: 4, blocking: true } })
  })

  it('trims and normalises the context but keeps its line breaks and Markdown', () => {
    expect(parseDecisionInput(ok({ context: '  # Why\r\nBecause  ' }))).toMatchObject({ ok: true, data: { context: '# Why\nBecause' } })
  })

  it('refuses a missing, blank or invisible context, and one over the limit on its boundary', () => {
    for (const context of [undefined, '', '  \n ', '\u200B\u2800', 3]) expect(parseDecisionInput(ok({ context }))).toEqual({ ok: false, fields: { context: CONTEXT_EMPTY } })
    expect(parseDecisionInput(ok({ context: 'x'.repeat(DECISION_CONTEXT_MAX) })).ok).toBe(true)
    expect(parseDecisionInput(ok({ context: 'x'.repeat(DECISION_CONTEXT_MAX + 1) }))).toEqual({ ok: false, fields: { context: `Use ${DECISION_CONTEXT_MAX} characters or fewer` } })
  })

  it('refuses fewer than 2 and more than 4 options, and anything that is not a list', () => {
    for (const options of [undefined, null, 'x', {}, [], [o(1)], [o(1), o(2), o(3), o(4), o(5)]]) {
      expect(parseDecisionInput(ok({ options }))).toMatchObject({ ok: false, fields: { options: OPTIONS_COUNT } })
    }
  })

  it('keys the errors of an option by its position', () => {
    const r = parseDecisionInput(ok({ options: [{ label: '', tradeOff: 'a' }, { label: 'b', tradeOff: '' }, { label: 'c\nd', tradeOff: 'e' }] }))
    expect(r).toEqual({ ok: false, fields: { option1: 'Write the option', option2TradeOff: 'Write its trade-off', option3: 'Use a option without line breaks or control characters' } })
  })

  it('refuses invisible labels and direction-changing characters in an option', () => {
    for (const label of ['\u200B', '\u2800', 'a\u202Eb']) expect(parseDecisionInput(ok({ options: [{ label, tradeOff: 'x' }, o(2)] })).ok).toBe(false)
  })

  it('checks both sides of the label and trade-off limits', () => {
    const two = (label: string, tradeOff: string) => parseDecisionInput(ok({ options: [{ label, tradeOff }, o(2)] }))
    expect(two('x'.repeat(OPTION_LABEL_MAX), 'y'.repeat(OPTION_TRADE_OFF_MAX)).ok).toBe(true)
    expect(two('x'.repeat(OPTION_LABEL_MAX + 1), 'y')).toMatchObject({ ok: false, fields: { option1: `Use ${OPTION_LABEL_MAX} characters or fewer` } })
    expect(two('x', 'y'.repeat(OPTION_TRADE_OFF_MAX + 1))).toMatchObject({ ok: false, fields: { option1TradeOff: `Use ${OPTION_TRADE_OFF_MAX} characters or fewer` } })
  })

  it('needs a recommended position from 1 to the number of options', () => {
    for (const recommended of [undefined, null, 0, -1, 3, 1.5, 'x', '']) {
      expect(parseDecisionInput(ok({ recommended }))).toEqual({ ok: false, fields: { recommended: RECOMMENDED_MISSING } })
    }
    expect(parseDecisionInput(ok({ recommended: '2' }))).toMatchObject({ ok: true, data: { recommended: 2 } })
  })

  it('reports every wrong field at once', () => {
    expect(parseDecisionInput({})).toEqual({ ok: false, fields: { context: CONTEXT_EMPTY, options: OPTIONS_COUNT, recommended: RECOMMENDED_MISSING } })
  })

  it('refuses a blocking value that is not a flag', () => {
    expect(parseDecisionInput(ok({ blocking: 'maybe' }))).toMatchObject({ ok: false, fields: { blocking: 'Choose yes or no' } })
  })
})

describe('parsePickInput', () => {
  it('reads the Decision number and an option position from 1 to 4', () => {
    expect(parsePickInput({ decision: 9, option: '2' })).toEqual({ ok: true, data: { decision: 9, option: 2 } })
    expect(parsePickInput({ decision: '9', option: 4 })).toMatchObject({ ok: true })
  })

  it('names what is missing', () => {
    expect(parsePickInput({})).toEqual({ ok: false, fields: { decision: DECISION_MISSING, option: OPTION_MISSING } })
    for (const option of [0, 5, 1.5, 'x', null]) expect(parsePickInput({ decision: 1, option })).toEqual({ ok: false, fields: { option: OPTION_MISSING } })
    expect(parsePickInput({ decision: 0, option: 1 })).toEqual({ ok: false, fields: { decision: DECISION_MISSING } })
  })
})

describe('parseQuestionToInput', () => {
  const ok = { body: 'Is this ready?', blocking: true }

  it('reads a handle or a role key, as the database stores them', () => {
    expect(parseQuestionToInput({ ...ok, to: { kind: 'user', handle: 'grok-qa' } })).toEqual({ ok: true, data: { body: 'Is this ready?', blocking: true, to: { kind: 'user', handle: 'grok-qa' } } })
    expect(parseQuestionToInput({ ...ok, to: { kind: 'role', key: 'tech-lead' } })).toMatchObject({ ok: true, data: { to: { kind: 'role', key: 'tech-lead' } } })
    expect(parseQuestionToInput({ body: 'x', to: { kind: 'role', key: 'qa' } })).toMatchObject({ ok: true, data: { blocking: false } })
  })

  it.each([
    ['a capital in a handle', { kind: 'user', handle: 'Grok' }],
    ['a handle that is too short', { kind: 'user', handle: 'a' }],
    ['a handle with @', { kind: 'user', handle: '@grok' }],
    ['a handle with a space', { kind: 'user', handle: 'gr ok' }],
    ['a handle ending with a separator', { kind: 'user', handle: 'grok-' }],
    ['a handle that is too long', { kind: 'user', handle: 'a'.repeat(33) }],
    ['a capital in a key', { kind: 'role', key: 'QA' }],
    ['a key with a double hyphen', { kind: 'role', key: 'tech--lead' }],
    ['a key that is too long', { kind: 'role', key: 'a'.repeat(41) }],
    ['both a handle and a key', { kind: 'user', handle: 'grok', key: 'qa' }],
    ['an unknown kind', { kind: 'team', handle: 'grok' }],
    ['no kind', { handle: 'grok' }],
    ['nothing', undefined],
    ['a string', 'grok'],
  ])('refuses %s as `to`', (_name, to) => {
    expect(parseQuestionToInput({ ...ok, to })).toEqual({ ok: false, fields: { to: TO_MISSING } })
  })

  it('reports the body and the addressee together', () => {
    expect(parseQuestionToInput({ body: '  ', to: 5 })).toEqual({ ok: false, fields: { body: BODY_EMPTY, to: TO_MISSING } })
  })
})

describe('parseEntryNumber for a Decision', () => {
  it('names the Decision in the error', () => {
    expect(parseEntryNumber('x', 'decision')).toEqual({ ok: false, fields: { decision: DECISION_MISSING } })
  })
})
