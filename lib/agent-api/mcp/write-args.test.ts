import { describe, expect, it } from 'vitest'
import { KEY_MESSAGE } from '../idempotency'
import {
  CARD_ARGUMENT,
  CRITERION_ARGUMENT,
  DECISION_ARGUMENT,
  ENTRY_ARGUMENT,
  QUESTION_ARGUMENT,
  splitWriteArguments,
} from './write-args'

// The split of a write tool's arguments: numbers like path numbers, the key like the header, the rest as the body. Pure.

const KEY = '0f9a2c1e-8d7b-4a6f-9e5d-3c2b1a0f9e8d'

describe('the numbers', () => {
  it.each([1, 12, 2147483647])('takes the JSON integer %s as REST takes the path number', (n) => {
    expect(splitWriteArguments({ card: n, idempotencyKey: KEY }, [CARD_ARGUMENT])).toMatchObject({ ok: true, args: { card: n } })
  })

  it.each([
    ['a string of digits', '12'],
    ['a fraction', 12.5],
    ['zero', 0],
    ['a negative', -3],
    ['over the largest', 2147483648],
    ['beyond safe integers', 2 ** 60],
    ['a float that is whole in JSON but unsafe', 1e300],
    ['null', null],
    ['a boolean', true],
    ['an object', {}],
    ['an array', [3]],
    ['absent', undefined],
  ])('refuses %s as REST refuses a malformed path number, before looking at the key', (_name, value) => {
    const args: Record<string, unknown> = { idempotencyKey: 'short' }
    if (value !== undefined) args.card = value
    expect(splitWriteArguments(args, [CARD_ARGUMENT])).toEqual({ ok: false, reason: 'miss', miss: 'not-found' })
  })

  it('names what REST names for each kind: the card, a criterion and an inbox item are 404s; a question and a Decision are the data layer\'s 422s', () => {
    const miss = (spec: Parameters<typeof splitWriteArguments>[1]) => (splitWriteArguments({ card: 1, idempotencyKey: KEY }, spec) as { miss: string }).miss
    expect(miss([CARD_ARGUMENT, CRITERION_ARGUMENT])).toBe('not-found')
    expect(miss([CARD_ARGUMENT, ENTRY_ARGUMENT])).toBe('not-found')
    expect(miss([CARD_ARGUMENT, QUESTION_ARGUMENT])).toBe('not-a-question')
    expect(miss([CARD_ARGUMENT, DECISION_ARGUMENT])).toBe('not-a-decision')
  })

  it('checks the card before the second number, as REST checks {n} before {m}', () => {
    expect(splitWriteArguments({ card: 'x', question: 'y', idempotencyKey: KEY }, [CARD_ARGUMENT, QUESTION_ARGUMENT])).toMatchObject({ miss: 'not-found' })
    expect(splitWriteArguments({ card: 1, question: 'y', idempotencyKey: KEY }, [CARD_ARGUMENT, QUESTION_ARGUMENT])).toMatchObject({ miss: 'not-a-question' })
  })

  it('puts each number in the slot of the request hash REST uses: card, criterion or entry', () => {
    const r = splitWriteArguments({ card: 3, criterion: 4, idempotencyKey: KEY }, [CARD_ARGUMENT, CRITERION_ARGUMENT])
    expect(r).toMatchObject({ ok: true, args: { card: 3, criterion: 4 } })
    expect((r as { args: object }).args).not.toHaveProperty('entry')
    for (const spec of [QUESTION_ARGUMENT, DECISION_ARGUMENT, ENTRY_ARGUMENT]) {
      const e = splitWriteArguments({ card: 3, [spec.name]: 9, idempotencyKey: KEY }, [CARD_ARGUMENT, spec])
      expect(e).toMatchObject({ ok: true, args: { card: 3, entry: 9 } })
    }
  })

  it('leaves card null for a write with no number (create_card) and then hands `card` to the body, where it is an unknown field', () => {
    const r = splitWriteArguments({ title: 'T', card: 3, idempotencyKey: KEY }, [])
    expect(r).toMatchObject({ ok: true, args: { card: null, rest: { title: 'T', card: 3 } } })
  })

  it('ignores a number the tool does not take (it is body, and REST\'s parser refuses it)', () => {
    const r = splitWriteArguments({ card: 3, criterion: 4, idempotencyKey: KEY }, [CARD_ARGUMENT])
    expect(r).toMatchObject({ ok: true, args: { rest: { criterion: 4 } } })
  })

  it('does not take a number from the prototype chain', () => {
    const inherited = Object.create({ card: 3 }) as Record<string, unknown>
    inherited.idempotencyKey = KEY
    expect(splitWriteArguments(inherited, [CARD_ARGUMENT])).toMatchObject({ ok: false, reason: 'miss' })
  })
})

describe('the idempotency key', () => {
  it.each([
    ['missing', undefined],
    ['empty', ''],
    ['seven characters', '1234567'],
    ['129 characters', 'a'.repeat(129)],
    ['with a space', 'abcd efgh'],
    ['with a comma', 'abcdefgh,abcdefgh'],
    ['a number', 12345678],
    ['null', null],
    ['an array', [KEY]],
  ])('refuses a key that is %s with REST\'s field and message', (_name, key) => {
    const args: Record<string, unknown> = {}
    if (key !== undefined) args.idempotencyKey = key
    expect(splitWriteArguments(args, [])).toEqual({ ok: false, reason: 'invalid', fields: { idempotencyKey: KEY_MESSAGE } })
  })

  it.each(['abcdefgh', 'a'.repeat(128), KEY, 'A_b.c:d-e1'])('takes %s', (key) => {
    expect(splitWriteArguments({ idempotencyKey: key }, [])).toMatchObject({ ok: true, args: { key } })
  })

  it('is never part of the body', () => {
    const r = splitWriteArguments({ title: 'T', idempotencyKey: KEY }, []) as { args: { rest: object } }
    expect(r.args.rest).toEqual({ title: 'T' })
  })
})

describe('the rest', () => {
  it('is a fresh object holding the other arguments unchanged, and nothing else', () => {
    const nested = { to: { user: 'grok' } }
    const given = { card: 3, body: 'hi', blocking: true, to: nested.to, idempotencyKey: KEY }
    const r = splitWriteArguments(given, [CARD_ARGUMENT]) as { args: { rest: Record<string, unknown> } }
    expect(r.args.rest).toEqual({ body: 'hi', blocking: true, to: { user: 'grok' } })
    expect(r.args.rest).not.toBe(given)
    expect(r.args.rest.to).toBe(nested.to)
  })

  it('keeps an own `__proto__`, `constructor` or `prototype` as a plain key, so the REST parser refuses it, and never reaches the prototype', () => {
    for (const key of ['__proto__', 'constructor', 'prototype']) {
      const given = JSON.parse(`{"body":"x","${key}":{"admin":true}}`) as Record<string, unknown>
      given.card = 3
      given.idempotencyKey = KEY
      const r = splitWriteArguments(given, [CARD_ARGUMENT]) as { args: { rest: Record<string, unknown> } }
      expect(Object.keys(r.args.rest).sort(), key).toEqual([key, 'body'].sort())
      expect(Object.getPrototypeOf(r.args.rest), key).toBe(Object.prototype)
      expect((r.args.rest as { admin?: unknown }).admin, key).toBeUndefined()
      expect(({} as { admin?: unknown }).admin).toBeUndefined()
    }
  })

  it('treats arguments that are not an object as none', () => {
    for (const bad of [undefined, null, 'x', 7, [1, 2]]) expect(splitWriteArguments(bad, [])).toMatchObject({ ok: false, reason: 'invalid' })
  })
})
