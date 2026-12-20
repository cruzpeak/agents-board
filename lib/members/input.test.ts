import { describe, expect, it } from 'vitest'
import { parseAddAgentFields, parseId, parseRoleIds, parseSlug } from './input'
import { RESERVED_HANDLES } from './limits'

const ID = '3f2b8c1e-5d4a-4e6b-9c7d-1a2b3c4d5e6f'
const good = { displayName: 'Grok One', handle: 'grok-one', agentKind: 'grok' }

describe('parseAddAgentFields', () => {
  it('accepts a normal agent and trims it', () => {
    expect(parseAddAgentFields({ displayName: ' Grok One ', handle: ' grok-one ', agentKind: ' grok ' })).toEqual({
      ok: true,
      data: good,
    })
  })

  it('lowercases a handle typed with capitals (ASCII only)', () => {
    expect(parseAddAgentFields({ ...good, handle: 'Grok-ONE' })).toMatchObject({ ok: true, data: { handle: 'grok-one' } })
    // The Kelvin sign must not become a plain k.
    expect(parseAddAgentFields({ ...good, handle: 'a\u212Ab' }).ok).toBe(false)
  })

  it.each([
    ['too short', 'a'],
    ['too long', 'a'.repeat(33)],
    ['starts with a hyphen', '-ab'],
    ['ends with an underscore', 'ab_'],
    ['has a space', 'a b'],
    ['has a dot', 'a.b'],
    ['has an at sign', '@ab'],
    ['has a newline inside', 'a\nb'],
    ['is not ASCII', '\u00F1and\u00FA'],
  ])('refuses a handle that %s', (_label, handle) => {
    const r = parseAddAgentFields({ ...good, handle })
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.fields.handle).toBeTruthy()
  })

  it('accepts the shortest and longest handles', () => {
    expect(parseAddAgentFields({ ...good, handle: 'ab' }).ok).toBe(true)
    expect(parseAddAgentFields({ ...good, handle: 'a'.repeat(32) }).ok).toBe(true)
  })

  it.each(RESERVED_HANDLES)('refuses the reserved handle %s, in any case', (handle) => {
    for (const h of [handle, handle.toUpperCase()]) {
      expect(parseAddAgentFields({ ...good, handle: h })).toEqual({ ok: false, fields: { handle: 'That handle is reserved' } })
    }
  })

  it('refuses blank or invisible display names and kinds, and over-long ones', () => {
    expect(parseAddAgentFields({ ...good, displayName: '   ' })).toEqual({ ok: false, fields: { displayName: 'Enter a name' } })
    expect(parseAddAgentFields({ ...good, displayName: '\u200B' }).ok).toBe(false)
    expect(parseAddAgentFields({ ...good, displayName: 'x'.repeat(101) }).ok).toBe(false)
    expect(parseAddAgentFields({ ...good, agentKind: 'x'.repeat(41) }).ok).toBe(false)
    expect(parseAddAgentFields({ ...good, agentKind: 'x'.repeat(40) }).ok).toBe(true)
    expect(parseAddAgentFields({ ...good, agentKind: '' }).ok).toBe(false)
  })

  it('words the agent kind messages about a kind, not a name', () => {
    const r = parseAddAgentFields({ ...good, agentKind: 'a\nb' })
    expect(r).toEqual({ ok: false, fields: { agentKind: 'Use a kind without line breaks or control characters' } })
    expect(parseAddAgentFields({ ...good, agentKind: '\u200B' })).toEqual({
      ok: false,
      fields: { agentKind: 'Use a kind without invisible or direction-changing characters' },
    })
  })

  it('refuses values that are not strings, and a missing input', () => {
    expect(parseAddAgentFields({ displayName: 1, handle: {}, agentKind: null }).ok).toBe(false)
    expect(parseAddAgentFields(null)).toMatchObject({ ok: false, fields: { displayName: 'Enter a name', handle: 'Enter a handle' } })
  })
})

describe('parseRoleIds', () => {
  it('accepts uuids, lowercases them and removes duplicates', () => {
    expect(parseRoleIds([ID.toUpperCase(), ID])).toEqual({ ok: true, ids: [ID] })
  })
  it('says empty for an empty list', () => {
    expect(parseRoleIds([])).toEqual({ ok: false, reason: 'empty' })
  })
  it('says malformed for anything else', () => {
    for (const v of [undefined, null, 'x', ID, {}, ['nope'], [ID, 5], [ID, "'; drop table users;--"], Array(51).fill(ID)]) {
      expect(parseRoleIds(v)).toEqual({ ok: false, reason: 'malformed' })
    }
  })
  it('allows exactly 50 distinct ids', () => {
    const ids = Array.from({ length: 50 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`)
    expect(parseRoleIds(ids)).toEqual({ ok: true, ids })
  })
})

describe('parseId and parseSlug', () => {
  it('parseId needs a uuid string', () => {
    expect(parseId(ID)).toBe(ID)
    for (const v of ['', 'abc', `${ID}x`, 5, null, undefined, [ID]]) expect(parseId(v)).toBeNull()
  })
  it('parseSlug needs the project slug shape', () => {
    expect(parseSlug('my-shop')).toBe('my-shop')
    for (const v of ['', 'My', 'a--b', '-a', 'a'.repeat(41), 'a b', 5, undefined]) expect(parseSlug(v)).toBeNull()
  })
})
