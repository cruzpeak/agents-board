import { describe, expect, it } from 'vitest'
import { encodeCardsCursor, encodeCriteriaCursor, encodeCursor } from './cursor'
import { QUERY, parseCardNumber, parseQuery } from './input'

const q = (s: string, allowed: Parameters<typeof parseQuery>[1]) => parseQuery(new URLSearchParams(s), allowed)

describe('parseQuery: every endpoint', () => {
  it('accepts no parameters at all', () => {
    for (const allowed of [QUERY.me, QUERY.cards, QUERY.card, QUERY.entries, QUERY.inbox]) expect(q('', allowed)).toEqual({ ok: true, values: {} })
  })

  it('refuses an unknown parameter, echoing a plain name only', () => {
    expect(q('waitng=me', QUERY.cards)).toEqual({ ok: false, fields: { query: 'Unknown parameter "waitng". This path takes: stage, waiting, limit, after.' } })
    expect(q('x=1', QUERY.me)).toEqual({ ok: false, fields: { query: 'This path takes no parameters.' } })
    expect(q('project=other', QUERY.card)).toEqual({ ok: false, fields: { query: 'This path takes no parameters.' } })
    expect(q('slug=other', QUERY.entries)).toEqual({ ok: false, fields: { query: 'Unknown parameter "slug". This path takes: since, limit.' } })
    expect(q(`${encodeURIComponent('<script>')}=1`, QUERY.cards)).toEqual({ ok: false, fields: { query: 'Unknown parameter. This path takes: stage, waiting, limit, after.' } })
    expect(q(`${'a'.repeat(41)}=1`, QUERY.cards).ok).toBe(false)
    expect(JSON.stringify(q(`${'a'.repeat(41)}=1`, QUERY.cards))).not.toContain('aaaa')
  })

  it('treats names as case-sensitive, and decodes an encoded name', () => {
    expect(q('Stage=a', QUERY.cards).ok).toBe(false)
    expect(q('sta%67e=a', QUERY.cards)).toEqual({ ok: true, values: { stage: 'a' } })
  })

  it.each(['__proto__=1', 'constructor=1', 'toString=1', 'hasOwnProperty=1'])('refuses %s as unknown without building anything from it', (s) => {
    const r = q(s, QUERY.cards)
    expect(r.ok).toBe(false)
    expect(Object.keys((r as { fields: object }).fields)).toEqual(['query'])
  })

  it('refuses a repeated parameter, even with the same value', () => {
    expect(q('stage=a&stage=b', QUERY.cards)).toEqual({ ok: false, fields: { stage: 'Give this parameter once.' } })
    expect(q('since=1&since=1', QUERY.entries)).toEqual({ ok: false, fields: { since: 'Give this parameter once.' } })
  })

  it('refuses an empty value with the schema message', () => {
    expect(q('stage=', QUERY.cards)).toEqual({ ok: false, fields: { stage: 'Give a stage key, such as in-development.' } })
    expect(q('waiting=', QUERY.cards)).toEqual({ ok: false, fields: { waiting: 'The only value is me.' } })
  })

  it('reports every problem together', () => {
    expect(q('stage=In-Dev&waiting=you&nope=1&stage=x', QUERY.cards)).toEqual({
      ok: false,
      fields: { query: 'Unknown parameter "nope". This path takes: stage, waiting, limit, after.', stage: 'Give this parameter once.', waiting: 'The only value is me.' },
    })
  })
})

describe('parseQuery: the cards list and the criteria list (task A8d)', () => {
  const message = 'Give the next value of an earlier answer, unchanged.'
  const cardsNext = encodeCardsCursor(12)
  const critNext = encodeCriteriaCursor({ position: 0, number: 3 })

  it('takes stage, waiting, limit and after on the cards list, and limit and after on the criteria list, and nothing else', () => {
    expect(q(`stage=a&waiting=me&limit=100&after=${cardsNext}`, QUERY.cards)).toEqual({ ok: true, values: { stage: 'a', waiting: 'me', limit: '100', after: cardsNext } })
    expect(q(`limit=1&after=${critNext}`, QUERY.criteria)).toEqual({ ok: true, values: { limit: '1', after: critNext } })
    expect(q('since=1', QUERY.criteria)).toEqual({ ok: false, fields: { query: 'Unknown parameter "since". This path takes: limit, after.' } })
    expect(q('stage=a', QUERY.criteria).ok).toBe(false)
  })

  it('keeps limit 1 to 100 with its message on both lists', () => {
    for (const path of [QUERY.cards, QUERY.criteria]) {
      for (const v of ['0', '101', '01', '-1', '1.5', 'x', '']) expect(q(`limit=${v}`, path), v).toEqual({ ok: false, fields: { limit: 'Give a number from 1 to 100.' } })
      for (const v of ['1', '99', '100']) expect(q(`limit=${v}`, path).ok, v).toBe(true)
    }
  })

  it('refuses, with ONE message and the same bytes, every after that is not a cursor of its own read', () => {
    const inboxNext = encodeCursor({ at: '2026-12-11T10:00:00.000000Z', card: 1, entry: 2 })
    const raw = (_what: string, text: string) => Buffer.from(text, 'utf8').toString('base64url')
    const bad = [
      ['not base64url', 'a+b/'],
      ['padded', `${cardsNext}=`],
      ['a trailing character', `${cardsNext}A`],
      ['65 characters', 'A'.repeat(65)],
      ['empty', ''],
      ['an inbox cursor', inboxNext],
      ['a criteria cursor', critNext],
      ['another version', raw('', 'cards2|1')],
      ['no number', raw('', 'cards1|')],
      ['a leading zero', raw('', 'cards1|01')],
      ['zero', raw('', 'cards1|0')],
      ['over int4', raw('', 'cards1|2147483648')],
      ['a negative', raw('', 'cards1|-1')],
      ['a space', raw('', 'cards1| 1')],
      ['a trailing newline', raw('', 'cards1|1\n')],
      ['unicode digits', raw('', 'cards1|١')],
    ] as const
    for (const [what, v] of bad) expect(q(`after=${encodeURIComponent(v)}`, QUERY.cards), what).toEqual({ ok: false, fields: { after: message } })
    const badCrit = [
      ['a cards cursor', cardsNext],
      ['an inbox cursor', inboxNext],
      ['no number', raw('', 'crit1|1')],
      ['a leading zero position', raw('', 'crit1|01|1')],
      ['zero number', raw('', 'crit1|1|0')],
      ['over int4', raw('', 'crit1|1|2147483648')],
      ['a negative position', raw('', 'crit1|-1|1')],
      ['an extra part', raw('', 'crit1|1|1|1')],
    ] as const
    for (const [what, v] of badCrit) expect(q(`after=${encodeURIComponent(v)}`, QUERY.criteria), what).toEqual({ ok: false, fields: { after: message } })
    // Position 0 is a criterion's own position, and is accepted.
    expect(q(`after=${critNext}`, QUERY.criteria)).toEqual({ ok: true, values: { after: critNext } })
    expect(q(`after=${cardsNext}&after=${cardsNext}`, QUERY.cards)).toEqual({ ok: false, fields: { after: 'Give this parameter once.' } })
  })
})

describe('parseQuery: values', () => {
  it('stage: a key up to 40 characters', () => {
    expect(q(`stage=${'a'.repeat(40)}`, QUERY.cards).ok).toBe(true)
    expect(q(`stage=${'a'.repeat(41)}`, QUERY.cards).ok).toBe(false)
    for (const bad of ['In-Dev', 'a--b', '-a', 'a-', 'a b', 'a_b', 'a%20b']) expect(q(`stage=${bad}`, QUERY.cards).ok, bad).toBe(false)
    expect(q('stage=in-development', QUERY.cards)).toEqual({ ok: true, values: { stage: 'in-development' } })
  })

  it('waiting: only me', () => {
    expect(q('waiting=me', QUERY.cards)).toEqual({ ok: true, values: { waiting: 'me' } })
    for (const bad of ['ME', 'you', 'me ', 'me%20']) expect(q(`waiting=${bad}`, QUERY.cards).ok, bad).toBe(false)
  })

  it.each(['0', '1', '2147483647'])('since=%s is accepted', (v) => expect(q(`since=${v}`, QUERY.entries)).toEqual({ ok: true, values: { since: v } }))
  it.each(['-1', '01', '1.5', '1e3', '2147483648', 'abc', '%201', '+1', '', '٣'])('since=%s is refused', (v) => {
    expect(q(`since=${encodeURIComponent(v)}`, QUERY.entries)).toEqual({ ok: false, fields: { since: 'Give an entry number, 0 or more.' } })
  })
  it('a plus in a value is a space and is refused', () => {
    expect(q('since=+1', QUERY.entries).ok).toBe(false)
  })

  it.each(['1', '100', '99'])('limit=%s is accepted', (v) => expect(q(`limit=${v}`, QUERY.entries)).toEqual({ ok: true, values: { limit: v } }))
  it.each(['0', '101', '010', '-1', '1.0', 'x', ''])('limit=%s is refused', (v) => {
    expect(q(`limit=${v}`, QUERY.entries)).toEqual({ ok: false, fields: { limit: 'Give a number from 1 to 100.' } })
  })
})

describe('parseQuery: the inbox', () => {
  const next = encodeCursor({ at: '2026-12-12T10:00:00.123456Z', card: 12, entry: 41 })

  it('takes after and limit, and nothing else', () => {
    expect(q('', QUERY.inbox)).toEqual({ ok: true, values: {} })
    expect(q(`after=${next}&limit=100`, QUERY.inbox)).toEqual({ ok: true, values: { after: next, limit: '100' } })
    expect(q('since=1', QUERY.inbox)).toEqual({ ok: false, fields: { query: 'Unknown parameter "since". This path takes: after, limit.' } })
    expect(q('project=other', QUERY.inbox).ok).toBe(false)
    expect(q('slug=other', QUERY.inbox).ok).toBe(false)
    expect(q('user=someone', QUERY.inbox).ok).toBe(false)
  })

  it('limit is a whole number from 1 to 100 with no leading zero', () => {
    for (const v of ['1', '50', '100']) expect(q(`limit=${v}`, QUERY.inbox)).toEqual({ ok: true, values: { limit: v } })
    for (const v of ['0', '101', '010', '-1', '1.0', '1e1', 'x', '', '%201', '1000'])
      expect(q(`limit=${encodeURIComponent(v)}`, QUERY.inbox), v).toEqual({ ok: false, fields: { limit: 'Give a number from 1 to 100.' } })
  })

  it('after is refused, with one message, for anything that is not a cursor an earlier answer gave', () => {
    const message = 'Give the next value of an earlier answer, unchanged.'
    for (const v of ['', 'x', next.slice(1), `${next}A`, `${next}=`, 'A'.repeat(121), 'A'.repeat(100_000), 'v1|2026-12-12T10:00:00.123456Z|1|1', '%00'])
      expect(q(`after=${encodeURIComponent(v)}`, QUERY.inbox), v.slice(0, 20)).toEqual({ ok: false, fields: { after: message } })
    expect(q(`after=${next}&after=${next}`, QUERY.inbox)).toEqual({ ok: false, fields: { after: 'Give this parameter once.' } })
    expect(q('after=%ff%fe', QUERY.inbox).ok).toBe(false)
  })

  it('reports after and limit together', () => {
    expect(q('after=x&limit=0&zzz=1', QUERY.inbox)).toEqual({
      ok: false,
      fields: { query: 'Unknown parameter "zzz". This path takes: after, limit.', after: 'Give the next value of an earlier answer, unchanged.', limit: 'Give a number from 1 to 100.' },
    })
  })
})

describe('parseCardNumber', () => {
  it.each([
    ['1', 1],
    ['12', 12],
    ['2147483647', 2147483647],
  ])('%s is %i', (raw, n) => expect(parseCardNumber(raw)).toBe(n))
  it.each(['0', '007', '-1', '+1', '1.0', '1e3', ' 1', '1 ', 'abc', '٣', '2147483648', '99999999999', '', '1%2F', '0x1'])('%j names no card', (raw) => {
    expect(parseCardNumber(raw)).toBeNull()
  })
  it('names no card for a missing value', () => expect(parseCardNumber(undefined)).toBeNull())
})
