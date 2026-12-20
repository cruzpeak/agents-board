import { describe, expect, it } from 'vitest'
import type { Hold, ThreadPerson } from './data'
import { holdLine, type HoldWho } from './holds'

const person = (id: string, name: string, kind: 'human' | 'agent' = 'human'): ThreadPerson => ({ id, displayName: name, handle: name.toLowerCase().replace(/\s/g, '-'), kind })
const owner = person('owner', 'Ana Gomez')
const grok = person('grok', 'Grok Bot', 'agent')
const dev = person('dev', 'Claude Dev', 'agent')
const third = person('third', 'Third Agent', 'agent')

type Flags = { askerDisabled?: boolean; askerOwner?: boolean; addresseeDisabled?: boolean; addresseeOwner?: boolean; roleArchived?: boolean }
const roleQuestion = (key: string, name: string, asker: ThreadPerson, youCan: { answer: boolean; withdraw: boolean }, number = 5, f: Flags = {}): Hold => ({
  number,
  kind: 'question',
  askedBy: asker,
  askedByDisabled: f.askerDisabled ?? false,
  askedByOwner: f.askerOwner ?? asker.id === owner.id,
  addressee: { kind: 'role', role: { id: `r-${key}`, key, name }, archived: f.roleArchived ?? false },
  youCan,
})
const userQuestion = (to: ThreadPerson, asker: ThreadPerson, youCan: { answer: boolean; withdraw: boolean }, number = 9, f: Flags = {}): Hold => ({
  number,
  kind: 'question',
  askedBy: asker,
  askedByDisabled: f.askerDisabled ?? false,
  askedByOwner: f.askerOwner ?? asker.id === owner.id,
  addressee: { kind: 'user', user: to, disabled: f.addresseeDisabled ?? false, owner: f.addresseeOwner ?? to.id === owner.id },
  youCan,
})
const decision = (asker: ThreadPerson, youCan: { pick: boolean; withdraw: boolean }, number = 11): Hold => ({
  number,
  kind: 'decision',
  askedBy: asker,
  askedByDisabled: false,
  askedByOwner: asker.id === owner.id,
  addressee: { kind: 'role', role: { id: 'r-approver', key: 'approver', name: 'Approver' }, archived: false },
  youCan,
})

/** The line as a person reads it, so the examples of the brief are compared as text. */
function say(w: HoldWho): string {
  switch (w.kind) {
    case 'you':
      return 'you'
    case 'owner':
      return 'the owner'
    case 'member':
      return `${w.name}${w.disabled ? ' (disabled)' : ''}`
    case 'role':
      return `${w.name}${w.archived ? ' (archived role)' : ''}`
    case 'holders':
      return `${w.name} (role)`
    case 'approver':
      return `a person with the Approver role${w.you ? ' (you)' : ''}`
    case 'none':
      return 'no one'
  }
}
const list = (l: HoldWho[]) => l.map(say).join(' or ')
/** `asOwner`: the viewer is the owner (the page passes `user.isOwner`). */
function text(h: Hold, viewer: string | null, asOwner = false): string {
  const r = holdLine(h, viewer, asOwner)
  const lead = r.kind === 'question' ? `question from ${say(r.from)} to ${say(r.to!)}` : `Decision from ${say(r.from)}`
  return `m${r.number} ${lead}. ${r.verb}: ${list(r.lifts)}. Withdraw: ${list(r.withdraw)}.`
}

describe('holdLine, as the owner sees the card', () => {
  it('a question to the Approver role from an agent: the owner answers, the agent or the owner withdraws', () => {
    expect(text(roleQuestion('approver', 'Approver', grok, { answer: true, withdraw: true }), owner.id, true)).toBe('m5 question from Grok Bot to Approver. Answer: you. Withdraw: Grok Bot or you.')
  })
  it('a question from the owner to a role an agent holds', () => {
    expect(text(roleQuestion('developer', 'Developer', owner, { answer: true, withdraw: true }, 7), owner.id, true)).toBe('m7 question from you to Developer. Answer: Developer (role) or you. Withdraw: you.')
  })
  it('a question to a user', () => {
    expect(text(userQuestion(dev, grok, { answer: true, withdraw: true }), owner.id, true)).toBe('m9 question from Grok Bot to Claude Dev. Answer: Claude Dev or you. Withdraw: Grok Bot or you.')
  })
  it('a Decision names the Approver rule and the viewer when they can pick', () => {
    expect(text(decision(grok, { pick: true, withdraw: true }), owner.id, true)).toBe('m11 Decision from Grok Bot. Pick: a person with the Approver role (you). Withdraw: Grok Bot or you.')
  })
  it('the glyph and the screen-reader word come from the kind of the member', () => {
    const r = holdLine(userQuestion(dev, grok, { answer: true, withdraw: true }), owner.id, true)
    expect(r.from).toEqual({ kind: 'member', name: 'Grok Bot', agent: true, disabled: false, owner: false })
    expect(holdLine(userQuestion(owner, owner, { answer: true, withdraw: true }), 'someone').from).toEqual({ kind: 'member', name: 'Ana Gomez', agent: false, disabled: false, owner: true })
  })
})

describe('holdLine, as someone who is not the owner sees the card: the owner can always answer and withdraw (decision 34)', () => {
  it('a question to a role: the people who hold it, you when youCan says so, and the owner', () => {
    const h = roleQuestion('developer', 'Developer', grok, { answer: true, withdraw: false })
    expect(text(h, dev.id)).toBe('m5 question from Grok Bot to Developer. Answer: Developer (role) or you or the owner. Withdraw: Grok Bot or the owner.')
    const cannot = roleQuestion('developer', 'Developer', owner, { answer: false, withdraw: false })
    expect(text(cannot, grok.id)).toBe('m5 question from Ana Gomez to Developer. Answer: Developer (role) or the owner. Withdraw: Ana Gomez.')
  })
  it('a question to the Approver role: the rule in words and the owner, never "no one"', () => {
    expect(text(roleQuestion('approver', 'Approver', grok, { answer: false, withdraw: false }), dev.id)).toBe(
      'm5 question from Grok Bot to Approver. Answer: a person with the Approver role or the owner. Withdraw: Grok Bot or the owner.',
    )
  })
  it('a question to a user: that user, you when youCan says so, and the owner; when the user is the owner he is named once', () => {
    expect(text(userQuestion(dev, grok, { answer: false, withdraw: false }), third.id)).toBe('m9 question from Grok Bot to Claude Dev. Answer: Claude Dev or the owner. Withdraw: Grok Bot or the owner.')
    expect(text(userQuestion(owner, grok, { answer: false, withdraw: false }), dev.id)).toBe('m9 question from Grok Bot to Ana Gomez. Answer: Ana Gomez. Withdraw: Grok Bot or the owner.')
    expect(text(roleQuestion('developer', 'Developer', owner, { answer: false, withdraw: false }), dev.id)).toBe('m5 question from Ana Gomez to Developer. Answer: Developer (role) or the owner. Withdraw: Ana Gomez.')
  })
  it('a Decision: the owner can withdraw it; picking is the Approver rule\'s and does not name him', () => {
    expect(text(decision(grok, { pick: false, withdraw: false }), dev.id)).toBe('m11 Decision from Grok Bot. Pick: a person with the Approver role. Withdraw: Grok Bot or the owner.')
    expect(text(decision(owner, { pick: false, withdraw: false }), dev.id)).toBe('m11 Decision from Ana Gomez. Pick: a person with the Approver role. Withdraw: Ana Gomez.')
  })
  it('a hold nobody else can lift is the owner\'s, not "no one": a disabled addressee, an archived role, a disabled asker', () => {
    expect(text(userQuestion(dev, grok, { answer: false, withdraw: false }, 9, { addresseeDisabled: true }), third.id)).toBe(
      'm9 question from Grok Bot to Claude Dev (disabled). Answer: the owner. Withdraw: Grok Bot or the owner.',
    )
    expect(text(roleQuestion('developer', 'Developer', grok, { answer: false, withdraw: false }, 5, { roleArchived: true }), dev.id)).toBe(
      'm5 question from Grok Bot to Developer (archived role). Answer: the owner. Withdraw: Grok Bot or the owner.',
    )
    expect(text(userQuestion(dev, grok, { answer: true, withdraw: false }, 9, { askerDisabled: true }), dev.id)).toBe(
      'm9 question from Grok Bot (disabled) to you. Answer: you or the owner. Withdraw: the owner.',
    )
  })
  it('never says "no one" to someone who is not the owner, whatever the hold', () => {
    const holds = [
      roleQuestion('developer', 'Developer', grok, { answer: false, withdraw: false }, 1, { roleArchived: true, askerDisabled: true }),
      userQuestion(dev, grok, { answer: false, withdraw: false }, 2, { addresseeDisabled: true, askerDisabled: true }),
      decision(grok, { pick: false, withdraw: false }),
    ]
    for (const h of holds) expect(text(h, dev.id), String(h.number)).not.toContain('no one')
  })
})

describe('holdLine, as an agent sees the card (the same rules, from youCan)', () => {
  it('does not add "you" to the answer of a role the agent does not hold, and says who holds it', () => {
    const h = roleQuestion('developer', 'Developer', owner, { answer: false, withdraw: false })
    expect(text(h, grok.id)).toBe('m5 question from Ana Gomez to Developer. Answer: Developer (role) or the owner. Withdraw: Ana Gomez.')
  })
  it('adds "you" only when youCan.answer says so, never from the addressee alone', () => {
    const h = roleQuestion('developer', 'Developer', owner, { answer: true, withdraw: false })
    expect(holdLine(h, dev.id).lifts.map((w) => w.kind)).toEqual(['holders', 'you', 'owner'])
    // Ignoring `youCan` (deriving the answer from the addressee alone) would put "you" here too.
    expect(holdLine({ ...h, youCan: { answer: false, withdraw: false } }, dev.id).lifts.map((w) => w.kind)).toEqual(['holders', 'owner'])
  })
  it('the Approver role is a person with that role for someone who cannot answer', () => {
    expect(text(roleQuestion('approver', 'Approver', owner, { answer: false, withdraw: false }), dev.id)).toBe('m5 question from Ana Gomez to Approver. Answer: a person with the Approver role or the owner. Withdraw: Ana Gomez.')
  })
  it('a Decision the viewer cannot pick', () => {
    expect(text(decision(owner, { pick: false, withdraw: false }), dev.id)).toBe('m11 Decision from Ana Gomez. Pick: a person with the Approver role. Withdraw: Ana Gomez.')
  })
  it('the asker is "you" and listed once when the viewer asked it', () => {
    expect(text(roleQuestion('developer', 'Developer', dev, { answer: false, withdraw: true }), dev.id)).toBe('m5 question from you to Developer. Answer: Developer (role) or the owner. Withdraw: you or the owner.')
  })
  it('a question to oneself lists "you" once', () => {
    expect(text(userQuestion(owner, grok, { answer: true, withdraw: true }), owner.id, true)).toBe('m9 question from Grok Bot to you. Answer: you. Withdraw: Grok Bot or you.')
  })
  it('a viewer who is nobody in particular (no id) is named as a member, never as "you"', () => {
    expect(text(userQuestion(dev, grok, { answer: false, withdraw: false }), null)).toBe('m9 question from Grok Bot to Claude Dev. Answer: Claude Dev or the owner. Withdraw: Grok Bot or the owner.')
  })
})

describe('holdLine, when the people it names cannot act (disabled members, an archived role), seen by the owner', () => {
  it('a question to a disabled member is marked, the member is not among those who can answer, and the owner still can', () => {
    expect(text(userQuestion(dev, grok, { answer: true, withdraw: true }, 9, { addresseeDisabled: true }), owner.id, true)).toBe(
      'm9 question from Grok Bot to Claude Dev (disabled). Answer: you. Withdraw: Grok Bot or you.',
    )
  })
  it('a question to an archived role is marked, the role is not among those who can answer, and the owner still can', () => {
    expect(text(roleQuestion('developer', 'Developer', grok, { answer: true, withdraw: true }, 5, { roleArchived: true }), owner.id, true)).toBe(
      'm5 question from Grok Bot to Developer (archived role). Answer: you. Withdraw: Grok Bot or you.',
    )
  })
  it('an archived Approver role is not "a person with the Approver role" either', () => {
    expect(text(roleQuestion('approver', 'Approver', owner, { answer: false, withdraw: false }, 5, { roleArchived: true }), grok.id)).toContain('Answer: the owner.')
  })
  it('a disabled asker is marked, cannot withdraw, and the owner still can', () => {
    expect(text(userQuestion(dev, grok, { answer: true, withdraw: true }, 9, { askerDisabled: true }), owner.id, true)).toBe(
      'm9 question from Grok Bot (disabled) to Claude Dev. Answer: Claude Dev or you. Withdraw: you.',
    )
  })
  it('a disabled asker of a Decision cannot withdraw it either', () => {
    const h = { ...decision(grok, { pick: true, withdraw: true }), askedByDisabled: true }
    expect(text(h, owner.id, true)).toBe('m11 Decision from Grok Bot (disabled). Pick: a person with the Approver role (you). Withdraw: you.')
  })
})
