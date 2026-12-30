import { describe, expect, it } from 'vitest'
import { QUERY, parseQuery } from '../input'
import { encodeCardsCursor, encodeCriteriaCursor, encodeCursor } from '../cursor'
import { decodeAfter, parseReadArguments, type ReadArgsSpec } from './read-args'

const CARDS: ReadArgsSpec = { query: 'cards', names: ['stage', 'waitingOnMe', 'after', 'limit'], card: false, field: false }
const CARD: ReadArgsSpec = { query: 'card', names: [], card: true, field: false }
const MESSAGES: ReadArgsSpec = { query: 'entries', names: ['since', 'limit'], card: true, field: false }
const TEXT: ReadArgsSpec = { query: 'card', names: [], card: true, field: true }

const fieldsOf = (r: ReturnType<typeof parseReadArguments>) => (r.ok || r.reason !== 'invalid' ? null : r.fields)

describe('the card argument', () => {
  it.each([[1], [12], [2147483647]])('takes the number %i', (card) => {
    const r = parseReadArguments({ card }, CARD)
    expect(r.ok && r.args.card).toBe(card)
  })

  it.each([['12'], [12.5], [0], [-1], [2147483648], [1e21], [Number.MAX_SAFE_INTEGER], [NaN], [null], [true], [[1]], [{}], ['007'], [' 1']])(
    'refuses %j as a malformed path number is refused: not-found',
    (card) => {
      expect(parseReadArguments({ card }, CARD)).toEqual({ ok: false, reason: 'not-found' })
    },
  )

  it('refuses a missing card the same way', () => {
    expect(parseReadArguments({}, CARD)).toEqual({ ok: false, reason: 'not-found' })
    expect(parseReadArguments(undefined, CARD)).toEqual({ ok: false, reason: 'not-found' })
  })

  it('checks the query before the card, as REST does (a bad limit with a bad card is the 400)', () => {
    expect(fieldsOf(parseReadArguments({ card: 'x', limit: 0 }, MESSAGES))).toEqual({ limit: 'Give a number from 1 to 100.' })
  })
})

describe('the list arguments follow the REST query rules', () => {
  it('maps waitingOnMe true to waiting=me and false to nothing', () => {
    const on = parseReadArguments({ waitingOnMe: true }, CARDS)
    expect(on.ok && on.args.waitingOnMe).toBe(true)
    expect(on.ok && on.args.values).toEqual({ waiting: 'me' })
    const off = parseReadArguments({ waitingOnMe: false }, CARDS)
    expect(off.ok && off.args.waitingOnMe).toBe(false)
    expect(off.ok && off.args.values).toEqual({})
  })

  it('gives the same fields and messages as parseQuery for the same values', () => {
    const bad = { stage: 'Not A Key', after: 'garbage', limit: 101 }
    const rest = parseQuery(new URLSearchParams({ stage: 'Not A Key', after: 'garbage', limit: '101' }), QUERY.cards)
    expect(rest.ok).toBe(false)
    expect(fieldsOf(parseReadArguments(bad, CARDS))).toEqual(rest.ok ? null : rest.fields)
  })

  it('takes a cursor of the right kind and no other', () => {
    expect(parseReadArguments({ after: encodeCardsCursor(5) }, CARDS).ok).toBe(true)
    expect(fieldsOf(parseReadArguments({ after: encodeCriteriaCursor({ position: 1, number: 2 }) }, CARDS))).toHaveProperty('after')
    expect(fieldsOf(parseReadArguments({ after: encodeCursor({ at: new Date(0).toISOString(), card: 1, entry: 1 }) }, CARDS))).toHaveProperty('after')
  })

  it('takes limit and since only as JSON integers, and stage and after only as strings', () => {
    for (const limit of ['5', 5.5, null, true, [5], {}]) expect(fieldsOf(parseReadArguments({ limit }, CARDS))).toHaveProperty('limit')
    for (const since of ['0', -1, 0.5, null]) expect(fieldsOf(parseReadArguments({ card: 1, since }, MESSAGES))).toHaveProperty('since')
    for (const stage of [1, null, true, {}]) expect(fieldsOf(parseReadArguments({ stage }, CARDS))).toHaveProperty('stage')
    expect(parseReadArguments({ card: 1, since: 0, limit: 100 }, MESSAGES).ok).toBe(true)
    expect(parseReadArguments({ card: 1, since: 2147483647 }, MESSAGES).ok).toBe(true)
  })

  it('refuses waitingOnMe that is not a boolean under its own name', () => {
    expect(fieldsOf(parseReadArguments({ waitingOnMe: 'me' }, CARDS))).toEqual({ waitingOnMe: 'Give true or false.' })
  })
})

describe('arguments nobody declared', () => {
  it('refuses them, echoing a plain name only', () => {
    expect(fieldsOf(parseReadArguments({ card: 1, project: 'other' }, CARD))).toEqual({ query: 'Unknown argument "project". This tool takes: card.' })
    expect(fieldsOf(parseReadArguments({ card: 1, 'a b<script>': 1 }, CARD))).toEqual({ query: 'Unknown argument. This tool takes: card.' })
    expect(fieldsOf(parseReadArguments({ x: 1 }, { query: 'me', names: [], card: false, field: false }))).toEqual({ query: 'This tool takes no arguments.' })
  })

  it('refuses a REST name the tool does not use (waiting, project, slug)', () => {
    expect(fieldsOf(parseReadArguments({ waiting: 'me' }, CARDS))).toHaveProperty('query')
    expect(fieldsOf(parseReadArguments({ slug: 's' }, CARDS))).toHaveProperty('query')
  })

  // The SDK drops a `__proto__` key before a tool sees its arguments, so this is the parser's own defence only; `handleMcp` refuses the
  // key (and `constructor`, `prototype`) before the SDK, and `handle.test.ts` tests that, on both legs.
  it('refuses a __proto__ key that JSON.parse made an own property, without touching the prototype (the parser alone)', () => {
    const args = JSON.parse('{"card":1,"__proto__":{"slug":"other"}}') as Record<string, unknown>
    expect(fieldsOf(parseReadArguments(args, CARD))).toHaveProperty('query')
    expect(({} as Record<string, unknown>).slug).toBeUndefined()
  })

  it('treats a non-object (null, a string, an array) as no arguments', () => {
    for (const raw of [null, 'x', [1], 3]) expect(parseReadArguments(raw, CARD)).toEqual({ ok: false, reason: 'not-found' })
  })
})

describe('the field argument of get_card_text', () => {
  it.each(['problem', 'technicalApproach', 'testPlan', 'qaPlan', 'releaseNotes', 'designNotes'])('takes %s', (field) => {
    const r = parseReadArguments({ card: 3, field }, TEXT)
    expect(r.ok && r.args.field).toBe(field)
  })

  it.each([['title'], ['Problem'], [''], [3], [null], ['problem '], ['__proto__']])('refuses %j', (field) => {
    expect(fieldsOf(parseReadArguments({ card: 3, field }, TEXT))).toEqual({
      field: 'Give one of: problem, technicalApproach, testPlan, qaPlan, releaseNotes, designNotes.',
    })
  })

  it('refuses a missing field', () => {
    expect(fieldsOf(parseReadArguments({ card: 3 }, TEXT))).toHaveProperty('field')
  })
})

describe('decodeAfter', () => {
  it('passes no cursor, decodes a good one and refuses one that does not decode', () => {
    expect(decodeAfter('cards', undefined)).toEqual({ ok: true, cursor: undefined })
    expect(decodeAfter('cards', encodeCardsCursor(7))).toEqual({ ok: true, cursor: 7 })
    expect(decodeAfter('cards', 'garbage')).toEqual({ ok: false, fields: { after: 'Give the next value of an earlier answer, unchanged.' } })
  })
})
