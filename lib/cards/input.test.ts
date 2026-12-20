import { describe, expect, it } from 'vitest'
import {
  parseBaseVersion,
  parseBlockInput,
  parseCardInput,
  parseCardPatch,
  parseConfirmReturn,
  parseMoveInput,
  parseSendBackInput,
  parseCriterionInput,
  parseLinksInput,
  parseNumber,
} from './input'
import { BLOCK_REASON_MAX, BRANCH_MAX, CRITERION_TEXT_MAX, LONG_TEXT_MAX, TITLE_MAX, URL_MAX } from './limits'

const good = { title: 'Add search', type: 'feature' }
const ok = (r: ReturnType<typeof parseCardInput>) => {
  if (!r.ok) throw new Error(JSON.stringify(r.fields))
  return r.data
}
const errors = (r: { ok: boolean; fields?: Record<string, string> }) => (r.ok ? {} : r.fields!)

describe('parseCardInput', () => {
  it('needs only a title and a type; the rest has defaults', () => {
    expect(ok(parseCardInput(good))).toEqual({
      title: 'Add search',
      type: 'feature',
      priority: null,
      problem: '',
      technicalApproach: '',
      testPlan: '',
      qaPlan: '',
      releaseNotes: '',
      designNotes: '',
      touchesUi: false,
      securityRelevant: false,
    })
  })

  it('refuses a missing or blank title and a missing or unknown type', () => {
    expect(errors(parseCardInput({ type: 'bug' })).title).toBe('Enter a title')
    expect(errors(parseCardInput({ ...good, title: '   ' })).title).toBe('Enter a title')
    expect(errors(parseCardInput({ ...good, title: '​' })).title).toBeTruthy()
    expect(errors(parseCardInput({ ...good, title: 'a\nb' })).title).toBeTruthy()
    expect(errors(parseCardInput({ title: 'x' })).type).toBe('Choose a type')
    expect(errors(parseCardInput({ ...good, type: 'epic' })).type).toBe('Choose a type')
  })

  it('accepts the four types and the four priorities, none meaning null', () => {
    for (const type of ['feature', 'bug', 'chore', 'content']) expect(ok(parseCardInput({ ...good, type })).type).toBe(type)
    for (const p of ['high', 'medium', 'low']) expect(ok(parseCardInput({ ...good, priority: p })).priority).toBe(p)
    expect(ok(parseCardInput({ ...good, priority: 'none' })).priority).toBeNull()
    expect(ok(parseCardInput({ ...good, priority: '' })).priority).toBeNull()
    expect(errors(parseCardInput({ ...good, priority: 'urgent' })).priority).toBe('Choose a priority')
  })

  it('limits the title to 200 characters, counted as code points', () => {
    expect(parseCardInput({ ...good, title: 'x'.repeat(TITLE_MAX) }).ok).toBe(true)
    expect(parseCardInput({ ...good, title: 'x'.repeat(TITLE_MAX + 1) }).ok).toBe(false)
    // An emoji is one character for Postgres but two UTF-16 units.
    expect(parseCardInput({ ...good, title: '\u{1F600}'.repeat(TITLE_MAX) }).ok).toBe(true)
    expect(parseCardInput({ ...good, title: '\u{1F600}'.repeat(TITLE_MAX + 1) }).ok).toBe(false)
  })

  it.each(['problem', 'technicalApproach', 'testPlan', 'qaPlan', 'releaseNotes', 'designNotes'])(
    'limits %s to 10000 characters on both sides, counted as code points',
    (field) => {
      expect(parseCardInput({ ...good, [field]: 'x'.repeat(LONG_TEXT_MAX) }).ok).toBe(true)
      expect(errors(parseCardInput({ ...good, [field]: 'x'.repeat(LONG_TEXT_MAX + 1) }))[field]).toBe('Use 10000 characters or fewer')
      expect(parseCardInput({ ...good, [field]: '\u{1F600}'.repeat(LONG_TEXT_MAX) }).ok).toBe(true)
      expect(parseCardInput({ ...good, [field]: '\u{1F600}'.repeat(LONG_TEXT_MAX + 1) }).ok).toBe(false)
    },
  )

  it('turns \\r\\n and lone \\r into \\n before counting, and trims the ends only', () => {
    const d = ok(parseCardInput({ ...good, problem: '  a\r\n\r\nb\rc  d  \r\n' }))
    expect(d.problem).toBe('a\n\nb\nc  d')
    // 10000 characters once the line breaks count as one each: 5000 times "x\r\n" is 5000 x and 5000 \n.
    expect(parseCardInput({ ...good, problem: 'x\r\n'.repeat(5000) }).ok).toBe(true)
    expect(parseCardInput({ ...good, problem: ('x\r\n'.repeat(5000)) + 'yy' }).ok).toBe(false)
  })

  it('refuses NUL and control characters but keeps newline and tab', () => {
    expect(errors(parseCardInput({ ...good, problem: 'a\u0000b' })).problem).toBe('Remove the control characters')
    for (const c of ['\u0001', '\u0008', '\u000B', '\u000C', '\u001B', '\u007F', '\u0085']) {
      expect(parseCardInput({ ...good, testPlan: `a${c}b` }).ok).toBe(false)
    }
    expect(ok(parseCardInput({ ...good, problem: 'a\tb\nc' })).problem).toBe('a\tb\nc')
  })

  it('refuses a value that is not text', () => {
    expect(parseCardInput({ ...good, problem: 5 }).ok).toBe(false)
    expect(parseCardInput({ ...good, problem: { a: 1 } }).ok).toBe(false)
    expect(parseCardInput(null).ok).toBe(false)
  })

  it('reads the two flags as booleans or as checkbox values', () => {
    expect(ok(parseCardInput({ ...good, touchesUi: 'on', securityRelevant: true }))).toMatchObject({ touchesUi: true, securityRelevant: true })
    expect(ok(parseCardInput({ ...good, touchesUi: 'false', securityRelevant: undefined }))).toMatchObject({ touchesUi: false, securityRelevant: false })
    expect(errors(parseCardInput({ ...good, touchesUi: 'maybe' })).touchesUi).toBeTruthy()
  })
})

describe('lone surrogates', () => {
  const LONE = ['a\uD800', '\uD800b', 'a\uDC00', '\uDC00\uD800']
  const PAIR = 'a\uD83D\uDE00'

  it('are refused in the title with a field message, a valid pair is accepted', () => {
    for (const v of LONE) expect(errors(parseCardInput({ ...good, title: v })).title).toBe('Use a title without invalid characters')
    expect(parseCardInput({ ...good, title: PAIR }).ok).toBe(true)
  })

  it.each(['problem', 'technicalApproach', 'testPlan', 'qaPlan', 'releaseNotes', 'designNotes'])('are refused in %s', (field) => {
    for (const v of LONE) expect(errors(parseCardInput({ ...good, [field]: v }))[field]).toBe('Remove the invalid characters')
    expect(parseCardInput({ ...good, [field]: PAIR }).ok).toBe(true)
  })

  it('are refused in the criterion, the reason, the branch and the URLs', () => {
    for (const v of LONE) {
      expect(errors(parseCriterionInput({ text: v })).text).toBe('Remove the invalid characters')
      expect(errors(parseBlockInput({ reason: v })).reason).toBe('Remove the invalid characters')
      expect(errors(parseLinksInput({ branch: v })).branch).toBe('Remove the invalid characters')
      expect(errors(parseLinksInput({ prUrl: `https://x.test/${v}` })).prUrl).toBe('Remove the invalid characters')
      expect(errors(parseLinksInput({ stagingUrl: `https://x.test/${v}` })).stagingUrl).toBe('Remove the invalid characters')
    }
    expect(parseCriterionInput({ text: PAIR }).ok).toBe(true)
    expect(parseBlockInput({ reason: PAIR }).ok).toBe(true)
    expect(parseLinksInput({ branch: PAIR, prUrl: `https://x.test/${PAIR}` }).ok).toBe(true)
  })
})

describe('parseLinksInput', () => {
  it('turns empty values into null', () => {
    expect(parseLinksInput({})).toEqual({ ok: true, data: { branch: null, prUrl: null, stagingUrl: null, commitSha: null } })
    expect(parseLinksInput({ branch: '  ', prUrl: '', stagingUrl: null, commitSha: ' ' })).toEqual({
      ok: true,
      data: { branch: null, prUrl: null, stagingUrl: null, commitSha: null },
    })
  })

  it('trims and accepts http and https URLs', () => {
    const r = parseLinksInput({ prUrl: ' https://github.com/a/b/pull/1 ', stagingUrl: 'http://localhost:3000/x?y=1#z' })
    expect(r).toMatchObject({ ok: true, data: { prUrl: 'https://github.com/a/b/pull/1', stagingUrl: 'http://localhost:3000/x?y=1#z' } })
  })

  it.each(['ftp://x.test', 'github.com/a/b', 'https://', 'https://a b', 'https://a b', 'https://a b', 'https://a\nb', 'javascript:alert(1)', 'HTTPS://x.test'])(
    'refuses the URL %j',
    (v) => {
      const r = parseLinksInput({ prUrl: v })
      expect(r.ok).toBe(false)
      expect(errors(r).prUrl).toBeTruthy()
    },
  )

  it('limits a URL to 2000 characters on both sides', () => {
    const base = 'https://x.test/'
    expect(parseLinksInput({ stagingUrl: base + 'a'.repeat(URL_MAX - base.length) }).ok).toBe(true)
    expect(errors(parseLinksInput({ stagingUrl: base + 'a'.repeat(URL_MAX - base.length + 1) })).stagingUrl).toBe('Use 2000 characters or fewer')
  })

  it('limits the branch to 255 characters and refuses spaces', () => {
    expect(parseLinksInput({ branch: 'feature/' + 'a'.repeat(BRANCH_MAX - 8) }).ok).toBe(true)
    expect(parseLinksInput({ branch: 'a'.repeat(BRANCH_MAX + 1) }).ok).toBe(false)
    expect(parseLinksInput({ branch: 'a b' }).ok).toBe(false)
    expect(parseLinksInput({ branch: 'a\nb' }).ok).toBe(false)
  })

  it('trims and lowercases a commit and wants 7 to 40 hex characters', () => {
    expect(parseLinksInput({ commitSha: ' ABCDEF1 ' })).toMatchObject({ ok: true, data: { commitSha: 'abcdef1' } })
    expect(parseLinksInput({ commitSha: 'a'.repeat(40) }).ok).toBe(true)
    expect(parseLinksInput({ commitSha: 'a'.repeat(7) }).ok).toBe(true)
    expect(parseLinksInput({ commitSha: 'a'.repeat(6) }).ok).toBe(false)
    expect(parseLinksInput({ commitSha: 'a'.repeat(41) }).ok).toBe(false)
    expect(parseLinksInput({ commitSha: 'abcdefg' }).ok).toBe(false)
    expect(parseLinksInput({ commitSha: 'abc def1' }).ok).toBe(false)
  })
})

describe('parseCriterionInput and parseBlockInput', () => {
  it('trims, normalizes line breaks and refuses blank text', () => {
    expect(parseCriterionInput({ text: '  one\r\ntwo ' })).toEqual({ ok: true, data: { text: 'one\ntwo' } })
    expect(errors(parseCriterionInput({ text: '  \r\n ' })).text).toBe('Enter the criterion')
    expect(errors(parseCriterionInput({})).text).toBe('Enter the criterion')
    expect(errors(parseBlockInput({ reason: ' ' })).reason).toBe('Enter a reason')
    expect(errors(parseBlockInput({ reason: 'a\u0000' })).reason).toBe('Remove the control characters')
  })

  it('limits each to 2000 characters on both sides', () => {
    expect(parseCriterionInput({ text: 'x'.repeat(CRITERION_TEXT_MAX) }).ok).toBe(true)
    expect(parseCriterionInput({ text: 'x'.repeat(CRITERION_TEXT_MAX + 1) }).ok).toBe(false)
    expect(parseCriterionInput({ text: '\u{1F600}'.repeat(CRITERION_TEXT_MAX) }).ok).toBe(true)
    expect(parseBlockInput({ reason: 'x'.repeat(BLOCK_REASON_MAX) }).ok).toBe(true)
    expect(parseBlockInput({ reason: 'x'.repeat(BLOCK_REASON_MAX + 1) }).ok).toBe(false)
  })
})

describe('parseNumber and parseBaseVersion', () => {
  it('accepts positive integers and digit strings only', () => {
    expect(parseNumber(3)).toBe(3)
    expect(parseNumber('12')).toBe(12)
    for (const bad of [0, -1, 1.5, '0', '-1', '1.5', '1e3', ' 1', '', 'abc', null, undefined, {}, NaN, 2147483648, '2147483648', '99999999999']) {
      expect(parseNumber(bad)).toBeNull()
    }
    expect(parseNumber(2147483647)).toBe(2147483647)
  })

  it('names the field when the version is not valid', () => {
    expect(parseBaseVersion(2)).toEqual({ ok: true, data: 2 })
    expect(parseBaseVersion('x')).toEqual({ ok: false, fields: { baseVersion: 'The version is missing or not valid' } })
  })
})

const NO_TEXTS = { note: null, verified: null, notVerified: null, changesMade: null, nextStep: null }

describe('parseMoveInput', () => {
  it('takes a stage key and an optional note', () => {
    expect(parseMoveInput({ from: ' ready ', to: ' in-review ', note: ' why \r\n' })).toEqual({ ok: true, data: { ...NO_TEXTS, from: 'ready', to: 'in-review', note: 'why' } })
    expect(parseMoveInput({ from: 'ready', to: 'done' })).toEqual({ ok: true, data: { ...NO_TEXTS, from: 'ready', to: 'done' } })
    expect(parseMoveInput({ from: 'ready', to: 'done', note: '  ' })).toEqual({ ok: true, data: { ...NO_TEXTS, from: 'ready', to: 'done' } })
  })

  it('takes the four handoff texts: optional, empty means none, line breaks normalised, ends trimmed', () => {
    expect(
      parseMoveInput({ from: 'ready', to: 'done', verified: ' ran it\r\nand read it ', notVerified: '   ', changesMade: '\n', nextStep: 'ship' }),
    ).toEqual({ ok: true, data: { ...NO_TEXTS, from: 'ready', to: 'done', verified: 'ran it\nand read it', nextStep: 'ship' } })
  })

  it('treats a text of invisible characters only as none, in each of the five fields', () => {
    for (const ch of ['\u200B', '\u2060', '\u2800', '\u3164', '\u200E']) {
      for (const field of ['note', 'verified', 'notVerified', 'changesMade', 'nextStep']) {
        expect(parseMoveInput({ from: 'ready', to: 'done', [field]: ` ${ch}${ch} ` })).toEqual({ ok: true, data: { ...NO_TEXTS, from: 'ready', to: 'done' } })
      }
    }
  })

  it('accepts 5000 characters in each of the four texts and refuses 5001 on that field alone', () => {
    for (const field of ['verified', 'notVerified', 'changesMade', 'nextStep'] as const) {
      expect(parseMoveInput({ from: 'ready', to: 'done', [field]: 'x'.repeat(5000) }).ok).toBe(true)
      expect(parseMoveInput({ from: 'ready', to: 'done', [field]: 'x'.repeat(5001) })).toEqual({ ok: false, fields: { [field]: 'Use 5000 characters or fewer' } })
      expect(parseMoveInput({ from: 'ready', to: 'done', [field]: 'a\u0000b' })).toEqual({ ok: false, fields: { [field]: 'Remove the control characters' } })
    }
  })

  it('refuses a missing or malformed key and a note over 2000 characters', () => {
    for (const to of [undefined, '', 'Done', 'a b', 'a--b', 'x'.repeat(41), 5]) {
      expect(parseMoveInput({ from: 'ready', to })).toEqual({ ok: false, fields: { to: 'Choose a stage' } })
    }
    expect(parseMoveInput({ from: 'ready', to: 'done', note: 'x'.repeat(2000) }).ok).toBe(true)
    expect(parseMoveInput({ from: 'ready', to: 'done', note: 'x'.repeat(2001) })).toEqual({ ok: false, fields: { note: 'Use 2000 characters or fewer' } })
  })

  it('requires the stage the card was seen in', () => {
    for (const from of [undefined, '', 'Done', 'a b', 'x'.repeat(41), 5, null]) {
      expect(parseMoveInput({ from, to: 'done' })).toEqual({ ok: false, fields: { from: 'The stage the card was in is missing' } })
    }
    expect(parseMoveInput({})).toEqual({ ok: false, fields: { from: 'The stage the card was in is missing', to: 'Choose a stage' } })
  })
})

describe('parseSendBackInput and parseConfirmReturn', () => {
  it('requires a reason like the block reason', () => {
    expect(parseSendBackInput({ reason: ' ' })).toEqual({ ok: false, fields: { reason: 'Enter a reason' } })
    expect(parseSendBackInput({ reason: ' no ' })).toEqual({ ok: true, data: { reason: 'no' } })
  })

  it('reads the confirmation as a checkbox: missing is no', () => {
    expect(parseConfirmReturn({})).toEqual({ ok: true, data: false })
    expect(parseConfirmReturn({ confirmReturn: 'on' })).toEqual({ ok: true, data: true })
    expect(parseConfirmReturn({ confirmReturn: true })).toEqual({ ok: true, data: true })
    expect(parseConfirmReturn({ confirmReturn: 'off' })).toEqual({ ok: true, data: false })
    expect(parseConfirmReturn({ confirmReturn: 'maybe' })).toEqual({ ok: false, fields: { confirmReturn: 'Choose yes or no' } })
    expect(parseConfirmReturn(undefined)).toEqual({ ok: true, data: false })
  })
})

describe('parseCardPatch', () => {
  it('returns only the fields that are present', () => {
    expect(parseCardPatch({ title: '  New  ' })).toEqual({ ok: true, data: { title: 'New' } })
    expect(parseCardPatch({ touchesUi: false, problem: '' })).toEqual({ ok: true, data: { touchesUi: false, problem: '' } })
  })

  it('is an empty object for an empty object, for null, and for fields that are not content fields', () => {
    expect(parseCardPatch({})).toEqual({ ok: true, data: {} })
    expect(parseCardPatch(null)).toEqual({ ok: true, data: {} })
    expect(parseCardPatch({ baseVersion: 3, confirmReturn: true, branch: 'x', unknown: 1 })).toEqual({ ok: true, data: {} })
  })

  it('treats undefined as absent', () => {
    expect(parseCardPatch({ title: undefined, type: 'bug' })).toEqual({ ok: true, data: { type: 'bug' } })
  })

  it('reads priority null and "" as none, like parseCardInput', () => {
    expect(parseCardPatch({ priority: null })).toEqual({ ok: true, data: { priority: null } })
    expect(parseCardPatch({ priority: '' })).toEqual({ ok: true, data: { priority: null } })
    expect(parseCardPatch({ priority: 'high' })).toEqual({ ok: true, data: { priority: 'high' } })
  })

  it('applies the same rule and the same message as parseCardInput to every field', () => {
    const bad: Record<string, unknown> = {
      title: '   ',
      type: 'epic',
      priority: 'urgent',
      problem: 'x'.repeat(LONG_TEXT_MAX + 1),
      technicalApproach: 'x'.repeat(LONG_TEXT_MAX + 1),
      testPlan: 'x'.repeat(LONG_TEXT_MAX + 1),
      qaPlan: 'x'.repeat(LONG_TEXT_MAX + 1),
      releaseNotes: 'x'.repeat(LONG_TEXT_MAX + 1),
      designNotes: 'a\u0000b',
      touchesUi: 'maybe',
      securityRelevant: 'maybe',
    }
    for (const [name, value] of Object.entries(bad)) {
      const patch = errors(parseCardPatch({ [name]: value })) as Record<string, string>
      const full = errors(parseCardInput({ ...good, [name]: value })) as Record<string, string>
      expect(patch[name], name).toBeDefined()
      expect(patch[name], name).toBe(full[name])
    }
  })

  it('reports every bad field together and names no field that was not sent', () => {
    expect(Object.keys(errors(parseCardPatch({ title: ' ', type: 'x' }))).sort()).toEqual(['title', 'type'])
  })

  it('does not read a field from the prototype', () => {
    const raw = Object.create({ title: 'inherited' }) as Record<string, unknown>
    expect(parseCardPatch(raw)).toEqual({ ok: true, data: {} })
  })
})
