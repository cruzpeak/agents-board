import { describe, expect, it } from 'vitest'
import {
  MAX_DEPTH,
  parseAnswerBody,
  parseBlockBody,
  parseCommentBody,
  parseCreateCardBody,
  parseCriterionBody,
  parseDecisionBody,
  parseEditCardBody,
  parseEmptyBody,
  parseLinksBody,
  parseMoveBody,
  parseQuestionBody,
  parseRemoveCriterionBody,
  refuseDangerousKeys,
} from './bodies'

const ok = { title: 't', type: 'bug' }
const create = (extra: Record<string, unknown> = {}, base: Record<string, unknown> = ok) => parseCreateCardBody({ ...base, ...extra })
const fieldsOf = (r: ReturnType<typeof create>) => (r.ok ? null : r.fields)

describe('POST /cards body', () => {
  it('applies the defaults', () => {
    const r = create()
    expect(r).toEqual({
      ok: true,
      value: {
        title: 't', type: 'bug', priority: null, problem: '', technicalApproach: '', testPlan: '', qaPlan: '', releaseNotes: '', designNotes: '',
        touchesUi: false, securityRelevant: false,
      },
    })
  })

  it('treats an absent priority and a null priority as the same request', () => {
    expect(create({ priority: null })).toEqual(create())
  })

  it('keeps what was given', () => {
    const r = create({ priority: 'high', problem: 'p', touchesUi: true, securityRelevant: true })
    expect(r.ok && r.value).toMatchObject({ priority: 'high', problem: 'p', touchesUi: true, securityRelevant: true })
  })

  it.each([
    ['title', 5, 'Give the title as a string.'],
    ['title', null, 'Give the title as a string.'],
    ['title', ['a'], 'Give the title as a string.'],
    ['type', 'epic', 'Give one of feature, bug, chore, content.'],
    ['type', 1, 'Give one of feature, bug, chore, content.'],
    ['priority', 'none', 'Give high, medium, low or null.'],
    ['priority', 'urgent', 'Give high, medium, low or null.'],
    ['priority', 1, 'Give high, medium, low or null.'],
    ['priority', '', 'Give high, medium, low or null.'],
    ['problem', 7, 'Give the text as a string.'],
    ['problem', null, 'Give the text as a string.'],
    ['technicalApproach', {}, 'Give the text as a string.'],
    ['testPlan', true, 'Give the text as a string.'],
    ['qaPlan', [], 'Give the text as a string.'],
    ['releaseNotes', 0, 'Give the text as a string.'],
    ['designNotes', false, 'Give the text as a string.'],
    ['touchesUi', 'on', 'Give true or false.'],
    ['touchesUi', 'true', 'Give true or false.'],
    ['touchesUi', 1, 'Give true or false.'],
    ['touchesUi', null, 'Give true or false.'],
    ['securityRelevant', 'false', 'Give true or false.'],
    ['securityRelevant', 0, 'Give true or false.'],
    ['securityRelevant', 'off', 'Give true or false.'],
  ])('refuses %s = %j with a fixed message', (name, value, message) => {
    expect(fieldsOf(create({ [name]: value }))).toEqual({ [name]: message })
  })

  it('names a missing title and a missing type', () => {
    expect(fieldsOf(parseCreateCardBody({}))).toEqual({ title: 'Give the title as a string.', type: 'Give one of feature, bug, chore, content.' })
    expect(fieldsOf(parseCreateCardBody({ type: 'bug' }))).toEqual({ title: 'Give the title as a string.' })
  })

  it('reports every error together', () => {
    expect(fieldsOf(create({ priority: 3, touchesUi: 'on', zzz: 1 }, { title: 1 }))).toEqual({
      title: 'Give the title as a string.',
      type: 'Give one of feature, bug, chore, content.',
      priority: 'Give high, medium, low or null.',
      touchesUi: 'Give true or false.',
      body: expect.stringContaining('Unknown field "zzz"'),
    })
  })

  it.each(['project', 'slug', 'userId', 'createdBy', 'version', 'createdByUserId'])('refuses the unknown field %s with fields.body, naming it', (name) => {
    const f = fieldsOf(create({ [name]: 'x' }))!
    expect(Object.keys(f)).toEqual(['body'])
    expect(f.body).toBe(`Unknown field "${name}". This path takes: title, type, priority, problem, technicalApproach, testPlan, qaPlan, releaseNotes, designNotes, touchesUi, securityRelevant.`)
  })

  it('does not echo an unsafe field name', () => {
    for (const name of ['<script>alert(1)</script>', 'a b', 'x'.repeat(41), 'é', 'a\nb']) {
      const f = fieldsOf(create({ [name]: 1 }))!
      expect(f.body).toMatch(/^Unknown field\. This path takes: /)
      expect(f.body).not.toContain(name)
    }
  })

  it('refuses __proto__ (as JSON.parse makes it), constructor and prototype, at the top and nested', () => {
    const text = '{"__proto__":{"x":1},"title":"t","type":"bug"}'
    const parsed = JSON.parse(text) as Record<string, unknown>
    expect(Object.keys(parsed)).toContain('__proto__')
    expect(fieldsOf(parseCreateCardBody(parsed))).toEqual({ body: 'This field name is not allowed.' })
    for (const key of ['constructor', 'prototype']) expect(fieldsOf(create({ [key]: 1 }))).toEqual({ body: 'This field name is not allowed.' })
    expect(fieldsOf(create({ problem: [{ a: { constructor: 1 } }] }))).toEqual({ body: 'This field name is not allowed.' })
    expect(fieldsOf(create({ problem: JSON.parse('[[{"__proto__":1}]]') }))).toEqual({ body: 'This field name is not allowed.' })
  })

  it('returns a plain object that holds only the schema keys', () => {
    const r = create({ priority: 'low' })
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(Object.getPrototypeOf(r.value)).toBe(Object.prototype)
    expect(Object.keys(r.value).sort()).toEqual(
      ['title', 'type', 'priority', 'problem', 'technicalApproach', 'testPlan', 'qaPlan', 'releaseNotes', 'designNotes', 'touchesUi', 'securityRelevant'].sort(),
    )
  })

  it('never puts the input text in a message', () => {
    const secret = 'SECRET-INPUT-TEXT-12345'
    const results = [
      create({ title: { a: secret } }),
      create({ type: secret }),
      create({ priority: secret }),
      create({ touchesUi: secret }),
      create({ [`${secret} x`]: secret }),
      create({ problem: [secret] }),
    ]
    for (const r of results) expect(JSON.stringify(fieldsOf(r))).not.toContain(secret)
  })
})

describe('POST /cards/{n}/messages body', () => {
  it('takes a body string', () => {
    expect(parseCommentBody({ body: 'hi' })).toEqual({ ok: true, value: { body: 'hi' } })
  })
  it.each([[undefined], [null], [5], [true], [['a']], [{}]])('refuses body = %j', (value) => {
    const r = parseCommentBody(value === undefined ? {} : { body: value })
    expect(r).toEqual({ ok: false, fields: { body: 'Give the text as a string.' } })
  })
  it('refuses an unknown field, with the list of what the path takes', () => {
    expect(parseCommentBody({ body: 'x', author: 'y' })).toEqual({ ok: false, fields: { body: 'Unknown field "author". This path takes: body.' } })
  })
  it('refuses a dangerous key before anything else', () => {
    expect(parseCommentBody(JSON.parse('{"body":"x","__proto__":{}}'))).toEqual({ ok: false, fields: { body: 'This field name is not allowed.' } })
  })
})

// ---------------------------------------------------------------- the card writes (task A7b1)

const VERSION = 'Give the card version you read, as a whole number.'
const failed = (r: { ok: boolean; fields?: Record<string, string> }) => (r.ok ? null : r.fields!)
const AT_LEAST = { body: 'Send at least one field to change.' }

describe('baseVersion (edit, links, criteria)', () => {
  const parsers: [string, (raw: Record<string, unknown>) => { ok: boolean; fields?: Record<string, string> }, Record<string, unknown>][] = [
    ['edit-card', parseEditCardBody, { title: 't' }],
    ['set-links', parseLinksBody, { branch: null, prUrl: null, stagingUrl: null, commitSha: null }],
    ['add-criterion', parseCriterionBody, { text: 't' }],
    ['remove-criterion', parseRemoveCriterionBody, {}],
  ]
  it.each(parsers)('%s: accepts a whole number from 1 to 2147483647', (_n, parse, rest) => {
    for (const v of [1, 7, 2147483647, 7.0, 70e-1]) expect(parse({ baseVersion: v, ...rest }).ok).toBe(true)
  })
  it.each(parsers)('%s: refuses a missing, string, fractional, zero, negative or too large baseVersion with the fixed message', (_n, parse, rest) => {
    for (const v of [undefined, '7', 7.5, 0, -1, 2147483648, 1e10, true, null, [], {}]) {
      expect(failed(parse(v === undefined ? rest : { baseVersion: v, ...rest })), `baseVersion = ${JSON.stringify(v)}`).toEqual({ baseVersion: VERSION })
    }
  })
  it('refuses 1e400 (JSON.parse makes it Infinity) without hashing it', () => {
    const raw = JSON.parse('{"baseVersion":1e400,"title":"t"}') as Record<string, unknown>
    expect(failed(parseEditCardBody(raw))).toEqual({ baseVersion: VERSION })
  })
})

describe('PATCH /cards/{n} body', () => {
  it('takes only what is sent, with confirmReturn false by default', () => {
    expect(parseEditCardBody({ baseVersion: 3, title: 'T' })).toEqual({ ok: true, value: { baseVersion: 3, title: 'T', confirmReturn: false } })
  })
  it('refuses a body with only baseVersion, or only baseVersion and confirmReturn', () => {
    expect(failed(parseEditCardBody({ baseVersion: 3 }))).toEqual(AT_LEAST)
    expect(failed(parseEditCardBody({ baseVersion: 3, confirmReturn: true }))).toEqual(AT_LEAST)
  })
  it('lets priority be null (it clears it) and refuses null for every other field', () => {
    expect(parseEditCardBody({ baseVersion: 1, priority: null })).toEqual({ ok: true, value: { baseVersion: 1, priority: null, confirmReturn: false } })
    for (const f of ['title', 'type', 'problem', 'technicalApproach', 'testPlan', 'qaPlan', 'releaseNotes', 'designNotes', 'touchesUi', 'securityRelevant']) {
      expect(Object.keys(failed(parseEditCardBody({ baseVersion: 1, [f]: null })) ?? {}), f).toEqual([f])
    }
  })
  it.each([
    ['title', 5, 'Give the title as a string.'],
    ['type', 'epic', 'Give one of feature, bug, chore, content.'],
    ['priority', 'none', 'Give high, medium, low or null.'],
    ['priority', '', 'Give high, medium, low or null.'],
    ['problem', 7, 'Give the text as a string ("" clears it).'],
    ['technicalApproach', {}, 'Give the text as a string ("" clears it).'],
    ['testPlan', true, 'Give the text as a string ("" clears it).'],
    ['qaPlan', [], 'Give the text as a string ("" clears it).'],
    ['releaseNotes', 0, 'Give the text as a string ("" clears it).'],
    ['designNotes', false, 'Give the text as a string ("" clears it).'],
    ['touchesUi', 'on', 'Give true or false.'],
    ['securityRelevant', 1, 'Give true or false.'],
    ['confirmReturn', 'true', 'Give true or false.'],
    ['confirmReturn', null, 'Give true or false.'],
  ])('refuses %s = %j with a fixed message', (name, value, message) => {
    expect(failed(parseEditCardBody({ baseVersion: 1, title: 't', [name]: value }))).toEqual({ [name]: message })
  })
  it('accepts an empty string, which clears a text', () => {
    expect(parseEditCardBody({ baseVersion: 1, problem: '' }).ok).toBe(true)
  })
  it.each(['project', 'slug', 'userId', 'version', 'id', 'toUserId', 'replyTo', 'number'])('refuses the unknown field %s with fields.body', (name) => {
    const f = failed(parseEditCardBody({ baseVersion: 1, title: 't', [name]: 'x' }))!
    expect(Object.keys(f)).toEqual(['body'])
    expect(f.body).toContain(`Unknown field "${name}"`)
  })
  it('refuses __proto__ and never puts the input in a message', () => {
    expect(failed(parseEditCardBody(JSON.parse('{"baseVersion":1,"title":"t","__proto__":{}}')))).toEqual({ body: 'This field name is not allowed.' })
    const secret = 'SECRET-INPUT-TEXT-12345'
    for (const raw of [{ baseVersion: secret }, { baseVersion: 1, title: { a: secret } }, { baseVersion: 1, type: secret }, { baseVersion: 1, [`${secret} x`]: 1 }]) {
      expect(JSON.stringify(failed(parseEditCardBody(raw)))).not.toContain(secret)
    }
  })
})

describe('PUT /cards/{n}/links body', () => {
  const all = { baseVersion: 2, branch: 'b', prUrl: null, stagingUrl: 'https://x.example', commitSha: 'abcdef1' }
  it('takes all four keys, string or null', () => {
    expect(parseLinksBody(all)).toEqual({ ok: true, value: all })
  })
  it.each(['branch', 'prUrl', 'stagingUrl', 'commitSha'])('names %s when it is missing or of another type', (name) => {
    const { [name]: _gone, ...rest } = all as Record<string, unknown>
    expect(failed(parseLinksBody(rest))).toEqual({ [name]: 'Give a string, or null to clear it.' })
    expect(failed(parseLinksBody({ ...all, [name]: 5 }))).toEqual({ [name]: 'Give a string, or null to clear it.' })
  })
  it('keeps "" and null apart (the hash sees the difference)', () => {
    expect(parseLinksBody({ ...all, branch: '' })).not.toEqual(parseLinksBody({ ...all, branch: null }))
  })
})

describe('criteria bodies', () => {
  it('takes text and baseVersion, and confirmReturn defaults to false', () => {
    expect(parseCriterionBody({ baseVersion: 1, text: 't' })).toEqual({ ok: true, value: { baseVersion: 1, text: 't', confirmReturn: false } })
  })
  it.each([[undefined], [null], [5], [true], [['a']], [{}]])('refuses text = %j with the fixed message', (v) => {
    expect(failed(parseCriterionBody(v === undefined ? { baseVersion: 1 } : { baseVersion: 1, text: v }))).toEqual({ text: 'Give the criterion as a string.' })
  })
  it('refuses confirmReturn that is not a boolean, on both bodies', () => {
    for (const parse of [parseCriterionBody, parseRemoveCriterionBody]) {
      expect(failed(parse({ baseVersion: 1, text: 't', confirmReturn: 'on' }))).toEqual(expect.objectContaining({ confirmReturn: 'Give true or false.' }))
    }
  })
  it('the delete body takes baseVersion and confirmReturn only', () => {
    expect(parseRemoveCriterionBody({ baseVersion: 4 })).toEqual({ ok: true, value: { baseVersion: 4, confirmReturn: false } })
    expect(failed(parseRemoveCriterionBody({ baseVersion: 4, text: 'x' }))!.body).toContain('Unknown field "text"')
    expect(failed(parseRemoveCriterionBody({}))).toEqual({ baseVersion: VERSION })
  })
})

describe('POST /cards/{n}/move body', () => {
  it('needs from and to, and makes each handoff text null by default', () => {
    expect(parseMoveBody({ from: 'a', to: 'b' })).toEqual({
      ok: true,
      value: { from: 'a', to: 'b', note: null, verified: null, notVerified: null, changesMade: null, nextStep: null },
    })
    expect(parseMoveBody({ from: 'a', to: 'b' })).toEqual(parseMoveBody({ from: 'a', to: 'b', note: null, nextStep: null }))
  })
  it('names a missing or wrong from and to', () => {
    expect(failed(parseMoveBody({}))).toEqual({ from: 'Give the key of the stage the card is in.', to: 'Give the key of the stage to move to.' })
    expect(failed(parseMoveBody({ from: 1, to: null }))).toEqual({ from: 'Give the key of the stage the card is in.', to: 'Give the key of the stage to move to.' })
  })
  it.each(['note', 'verified', 'notVerified', 'changesMade', 'nextStep'])('refuses %s that is not a string or null', (name) => {
    expect(failed(parseMoveBody({ from: 'a', to: 'b', [name]: 5 }))).toEqual({ [name]: 'Give the text as a string, or null.' })
    expect(parseMoveBody({ from: 'a', to: 'b', [name]: '' })).not.toEqual(parseMoveBody({ from: 'a', to: 'b', [name]: null }))
  })
  it('refuses a baseVersion (the move has none) and unknown fields', () => {
    expect(failed(parseMoveBody({ from: 'a', to: 'b', baseVersion: 1 }))!.body).toContain('Unknown field "baseVersion"')
  })
})

describe('block and unblock bodies', () => {
  it('the block body needs a reason string', () => {
    expect(parseBlockBody({ reason: 'r' })).toEqual({ ok: true, value: { reason: 'r' } })
    for (const v of [undefined, null, 5, ['a']]) expect(failed(parseBlockBody(v === undefined ? {} : { reason: v }))).toEqual({ reason: 'Give the reason as a string.' })
  })
  it('the empty body is exactly {}', () => {
    expect(parseEmptyBody({})).toEqual({ ok: true, value: {} })
    expect(failed(parseEmptyBody({ x: 1 }))).toEqual({ body: 'Unknown field "x". This path takes the empty object {}.' })
    expect(failed(parseEmptyBody({ baseVersion: 1 }))!.body).toContain('Unknown field "baseVersion"')
  })
})

describe('POST /cards/{n}/questions body', () => {
  const TO = 'Give to as {"user": "<handle>"} or {"role": "<role key>"}.'
  const q = (extra: Record<string, unknown> = {}) => parseQuestionBody({ body: 'Is this ready?', to: { user: 'grok' }, ...extra })

  it('takes a handle or a role key, and blocking defaults to false', () => {
    expect(q()).toEqual({ ok: true, value: { body: 'Is this ready?', blocking: false, to: { user: 'grok' } } })
    expect(q({ to: { role: 'tech-lead' }, blocking: true })).toEqual({ ok: true, value: { body: 'Is this ready?', blocking: true, to: { role: 'tech-lead' } } })
  })

  it('treats an absent blocking and false as one request', () => {
    expect(q({ blocking: false })).toEqual(q())
  })

  it.each([
    ['both user and role', { user: 'grok', role: 'qa' }],
    ['neither', {}],
    ['an extra key', { user: 'grok', extra: 1 }],
    ['a capital', { user: 'Grok' }],
    ['a handle that is too short', { user: 'a' }],
    ['an @ handle', { user: '@grok' }],
    ['a role with a capital', { role: 'QA' }],
    ['a role key over 40 characters', { role: 'a'.repeat(41) }],
    ['a number', { user: 5 }],
    ['a string', 'grok'],
    ['null', null],
    ['an array', [{ user: 'grok' }]],
  ])('refuses %s as `to` with fields.to', (_name, to) => {
    expect(failed(q({ to }))).toEqual({ to: TO })
  })

  it('names a missing to, a missing body and a wrong blocking', () => {
    expect(failed(parseQuestionBody({ body: 'x' }))).toEqual({ to: TO })
    expect(failed(parseQuestionBody({ to: { user: 'grok' } }))).toEqual({ body: 'Give the text as a string.' })
    for (const v of ['on', 1, 'true', null]) expect(failed(q({ blocking: v }))).toEqual({ blocking: 'Give true or false.' })
    for (const v of [5, null, ['a'], {}, true]) expect(failed(q({ body: v }))).toEqual({ body: 'Give the text as a string.' })
  })

  it.each(['project', 'slug', 'userId', 'toUserId', 'id', 'version', 'replyTo'])('refuses an unknown field %s with fields.body', (name) => {
    const f = failed(q({ [name]: 'x' }))!
    expect(Object.keys(f)).toEqual(['body'])
    expect(f.body).toContain(`Unknown field "${name}"`)
  })

  it('refuses __proto__ inside to, and never puts the input in a message', () => {
    expect(failed(q({ to: JSON.parse('{"__proto__":{"user":"grok"}}') }))).toEqual({ body: 'This field name is not allowed.' })
    const secret = 'S3CRET-HANDLE'
    expect(JSON.stringify(failed(q({ to: { user: secret } })))).not.toContain(secret)
  })
})

describe('POST /cards/{n}/questions/{m}/answer body', () => {
  it('takes a body string, and nothing else', () => {
    expect(parseAnswerBody({ body: 'Yes' })).toEqual({ ok: true, value: { body: 'Yes' } })
    expect(failed(parseAnswerBody({}))).toEqual({ body: 'Give the text as a string.' })
    for (const v of [5, null, true, ['a']]) expect(failed(parseAnswerBody({ body: v }))).toEqual({ body: 'Give the text as a string.' })
    for (const name of ['question', 'replyTo', 'to']) expect(failed(parseAnswerBody({ body: 'x', [name]: 1 }))!.body).toContain(`Unknown field "${name}"`)
  })
})

describe('POST /cards/{n}/decisions body', () => {
  const options = [{ label: 'A', tradeOff: 'fast' }, { label: 'B', tradeOff: 'safe' }]
  const OPTIONS = 'Give 2 to 4 options, each {"label": "...", "tradeOff": "..."}.'
  const REC = 'Give the position (1 to 4) of the recommended option.'
  const d = (extra: Record<string, unknown> = {}) => parseDecisionBody({ context: 'Which one?', options, recommended: 1, ...extra })

  it('takes 2 to 4 options in order and keeps that order; blocking defaults to false', () => {
    expect(d()).toEqual({ ok: true, value: { context: 'Which one?', blocking: false, options, recommended: 1 } })
    const four = [...options, { label: 'C', tradeOff: 'c' }, { label: 'D', tradeOff: 'd' }]
    expect(d({ options: four, recommended: 4 })).toMatchObject({ ok: true, value: { options: four, recommended: 4 } })
    expect(d({ options: [...options].reverse() })).not.toEqual(d())
  })

  it.each([
    ['one option', [options[0]]],
    ['five options', Array.from({ length: 5 }, () => options[0])],
    ['no array', 'A, B'],
    ['an option with an extra key', [{ ...options[0], extra: 1 }, options[1]]],
    ['a non-object item', [options[0], 'B']],
    ['a label that is a number', [{ label: 5, tradeOff: 'x' }, options[1]]],
    ['a missing trade-off', [{ label: 'A' }, options[1]]],
    ['null', null],
  ])('refuses %s with fields.options', (_name, value) => {
    expect(failed(d({ options: value }))).toEqual({ options: OPTIONS })
  })

  it('refuses a recommended outside 1 to 4 or that is not an integer', () => {
    for (const v of [0, 5, -1, 1.5, '1', null, true]) expect(failed(d({ recommended: v }))).toEqual({ recommended: REC })
    expect(failed(parseDecisionBody({ context: 'x', options }))).toEqual({ recommended: REC })
  })

  it('names a wrong context and blocking', () => {
    for (const v of [5, null, ['a']]) expect(failed(d({ context: v }))).toEqual({ context: 'Give the context as a string.' })
    expect(failed(d({ blocking: 'on' }))).toEqual({ blocking: 'Give true or false.' })
  })

  it('refuses an unknown field, and __proto__ inside an option, without echoing the input', () => {
    expect(failed(d({ replyTo: 1 }))!.body).toContain('Unknown field "replyTo"')
    expect(failed(d({ options: [JSON.parse('{"__proto__":{},"label":"A","tradeOff":"x"}'), options[1]] }))).toEqual({ body: 'This field name is not allowed.' })
    const secret = 'S3CRET-LABEL'
    expect(JSON.stringify(failed(d({ options: [{ label: secret, tradeOff: 5 }, options[1]] })))).not.toContain(secret)
  })
})

describe('an unknown key inside a nested object', () => {
  // Task A7b2 puts the branch back: an unknown key inside `to` or an item of `options` is that FIELD's problem (its fixed message says
  // what it takes), never `fields.body`.
  it('inside an option is fields.options, not fields.body', () => {
    const r = parseDecisionBody({ context: 'x', options: [{ label: 'A', tradeOff: 'a', extra: 1 }, { label: 'B', tradeOff: 'b' }], recommended: 1 })
    expect(failed(r)).toEqual({ options: 'Give 2 to 4 options, each {"label": "...", "tradeOff": "..."}.' })
  })
  it('inside to is fields.to, not fields.body', () => {
    const r = parseQuestionBody({ body: 'x', to: { user: 'grok', extra: 1 } })
    expect(failed(r)).toEqual({ to: 'Give to as {"user": "<handle>"} or {"role": "<role key>"}.' })
  })
  it('a top-level unknown key is still fields.body, next to a nested one', () => {
    const r = parseDecisionBody({ context: 'x', options: [{ label: 'A', tradeOff: 'a', extra: 1 }, { label: 'B', tradeOff: 'b' }], recommended: 1, other: 1 })
    expect(Object.keys(failed(r)!).sort()).toEqual(['body', 'options'])
  })
})

describe('refuseDangerousKeys', () => {
  const nest = (depth: number): unknown => {
    let v: unknown = 'leaf'
    for (let i = 1; i < depth; i++) v = [v]
    return v
  }
  it('allows nesting to the depth limit and refuses one deeper', () => {
    expect(MAX_DEPTH).toBe(8)
    expect(refuseDangerousKeys({ a: nest(MAX_DEPTH) })).toBeNull() // the object is depth 1, the deepest array depth 8
    expect(refuseDangerousKeys({ a: nest(MAX_DEPTH + 1) })).toEqual({ body: 'The body is nested too deeply.' })
  })
  it('refuses a 30,000-deep array without overflowing the stack', () => {
    const text = '['.repeat(30_000) + ']'.repeat(30_000)
    const deep = JSON.parse(text) as unknown
    expect(refuseDangerousKeys({ a: deep })).toEqual({ body: 'The body is nested too deeply.' })
  })
  it('finds a dangerous key at any depth within the limit, in objects inside arrays', () => {
    expect(refuseDangerousKeys({ a: [{ b: [{ c: 1 }] }] })).toBeNull()
    expect(refuseDangerousKeys({ a: [{ b: [JSON.parse('{"__proto__":1}')] }] })).toEqual({ body: 'This field name is not allowed.' })
  })
  it('lets scalars and ordinary keys through (a key merely containing a dangerous word is fine)', () => {
    expect(refuseDangerousKeys({ constructors: 1, protos: [1, 'x', null, true], prototypes: {} })).toBeNull()
  })
})
