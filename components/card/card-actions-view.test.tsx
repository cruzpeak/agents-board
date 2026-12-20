import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { checklistFor } from '@/lib/cards/checklist'
import type { CardDetail } from '@/lib/cards/data'

// The actions are not run here; stubbing them keeps the server-only code out of this test.
vi.mock('@/lib/cards/actions', () => {
  const stub = async () => ({ values: {}, fields: {} })
  return Object.fromEntries(
    [
      'addCriterionAction',
      'editCriterionAction',
      'removeCriterionAction',
      'editCardAction',
      'moveCardOnPageAction',
      'approveCardAction',
      'sendBackCardAction',
      'blockCardAction',
      'unblockCardAction',
      'archiveCardAction',
      'unarchiveCardAction',
      'setLinksAction',
    ].map((name) => [name, stub]),
  )
})

const { CardView } = await import('./card-view')

const when = new Date('2026-11-30T14:05:00Z')
const STAGES = [
  ['backlog', 'Backlog'],
  ['refining', 'Refining'],
  ['awaiting-approval', 'Awaiting approval'],
  ['ready', 'Ready'],
  ['in-development', 'In development'],
  ['in-review', 'In review'],
  ['qa-on-pre', 'QA on PRE'],
  ['done', 'Done'],
].map(([key, name]) => ({ key: key!, name: name! }))

function card(over: Partial<CardDetail> = {}): CardDetail {
  const base: CardDetail = {
    number: 12,
    title: 'Add the card actions',
    type: 'feature',
    priority: 'high',
    problem: '',
    technicalApproach: '',
    testPlan: '',
    qaPlan: '',
    releaseNotes: '',
    designNotes: '',
    touchesUi: false,
    securityRelevant: false,
    stage: { key: 'refining', name: 'Refining' },
    position: 0,
    blockedReason: null,
    blockedAt: null,
    branch: null,
    prUrl: null,
    stagingUrl: null,
    commitSha: null,
    version: 4,
    approvedByUserId: null,
    approvedAt: null,
    approvedVersion: null,
    archivedAt: null,
    createdAt: when,
    updatedAt: when,
    createdBy: { id: 'u', displayName: 'Ana', handle: 'ana', kind: 'human' },
    criteria: [],
    criteriaCount: 0,
    checklist: [],
    history: [],
    stages: STAGES,
    waitingOn: null,
    openBlocking: [],
  }
  const merged = { ...base, ...over }
  return { ...merged, checklist: checklistFor(merged, merged.criteria.length) }
}

const thread = { page: { entries: [], hasEarlier: false, lastNumber: 0, archived: false }, before: null }
const render = (c: CardDetail, canManage: boolean, canApprove = false) =>
  renderToStaticMarkup(createElement(CardView, { slug: 'p', card: c, canManage, canApprove, thread }))
const at = (key: string, name: string, over: Partial<CardDetail> = {}) => card({ stage: { key, name }, ...over })
const buttons = (html: string) => [...html.matchAll(/<button[^>]*>(.*?)<\/button>/g)].map((m) => m[1]!.replace(/<[^>]+>/g, ''))

describe('the actions panel', () => {
  it('shows nothing to someone who cannot write, whatever the stage and the approver right', () => {
    for (const [key, name] of [['refining', 'Refining'], ['awaiting-approval', 'Awaiting approval'], ['ready', 'Ready']] as const) {
      const html = render(at(key, name), false, true)
      expect(html, key).not.toContain('>Actions<')
      expect(html, key).not.toContain('<form')
      expect(html, key).not.toContain('<button')
    }
  })

  it('offers Send for approval in Refining, always enabled, and not as a destination of Move', () => {
    const html = render(card(), true)
    expect(html).toContain('Send for approval')
    expect(html).toContain('name="to" value="awaiting-approval"')
    expect(html).not.toContain('<option value="awaiting-approval"')
    expect(html).toContain('<option value="backlog"')
    expect(html).not.toMatch(/<button[^>]*disabled[^>]*>Send for approval/)
  })

  it('shows no Send for approval outside Refining', () => {
    expect(render(at('backlog', 'Backlog'), true)).not.toContain('Send for approval')
    expect(render(at('ready', 'Ready'), true)).not.toContain('Send for approval')
  })

  it('offers Approve and Send back to an approver, posting the version the page showed', () => {
    const html = render(at('awaiting-approval', 'Awaiting approval'), true, true)
    expect(buttons(html)).toContain('Approve')
    expect(html).toContain('Send back')
    expect(html.match(/name="baseVersion" value="4"/g)).toHaveLength(3) // approve, send back, links
    expect(html).toContain('<option value="refining"')
    expect(html).toContain('<option value="backlog"')
    expect(html).not.toContain('<option value="ready"')
  })

  it('tells a writer who is not an approver that approving needs the Approver role, with no buttons for it', () => {
    const html = render(at('awaiting-approval', 'Awaiting approval'), true, false)
    expect(html).toContain('needs the Approver role')
    expect(buttons(html)).not.toContain('Approve')
    expect(html).not.toContain('Send back')
  })

  it('offers Block with a reason on a card that is not blocked, and Unblock on one that is', () => {
    const open = render(card(), true)
    expect(open).toContain('Why is it blocked?')
    expect(buttons(open)).not.toContain('Unblock')
    const blocked = render(card({ blockedReason: 'Waiting', blockedAt: when }), true)
    expect(buttons(blocked)).toContain('Unblock')
    expect(blocked).not.toContain('Why is it blocked?')
  })

  it('puts Unblock above the quiet row as an outline button, below the stage primary action', () => {
    const html = render(at('refining', 'Refining', { blockedReason: 'Waiting', blockedAt: when }), true)
    expect(html.indexOf('Send for approval')).toBeLessThan(html.indexOf('data-form="unblock"'))
    expect(html.indexOf('data-form="unblock"')).toBeLessThan(html.indexOf('ao-actions-row'))
    expect(html).toMatch(/<button data-slot="button" type="submit">Unblock<\/button>/)
  })

  it('makes Send back an outline button beside the solid Approve, and Block a solid one', () => {
    const html = render(at('awaiting-approval', 'Awaiting approval'), true, true)
    expect(html).toMatch(/<button data-slot="button" type="submit">Send back to Refining<\/button>/)
    expect(html).toMatch(/data-variant="solid" data-slot="button" type="submit">Approve</)
    expect(html).toMatch(/data-variant="solid" data-slot="button" type="submit">Block card</)
  })

  it('keeps Archive in two steps: the confirming button is the only destructive control, inside a closed disclosure', () => {
    const html = render(card(), true)
    expect(html).toContain('Yes, archive card #12')
    expect(html.match(/data-variant="destructive"/g)).toHaveLength(1)
    expect(html).toMatch(/<details class="ao-disclosure ao-quiet-panel"><summary>Archive/)
    expect(html).not.toMatch(/<details[^>]* open/)
  })

  it('offers only Restore for an archived card', () => {
    const html = render(card({ archivedAt: when }), true, true)
    expect(buttons(html)).toEqual(['Restore card'])
  })

  it('offers each stage its own moves', () => {
    const done = render(at('done', 'Done'), true)
    expect(done).not.toContain('Send for approval')
    expect(buttons(done)).not.toContain('Approve')
    expect(done).toContain('<option value="backlog"')
    expect(done).toContain('<option value="in-review"')
  })
})

describe('the links section', () => {
  it('shows every link to everyone, a link only for a web address, with the rel a link to another site needs', () => {
    const html = render(card({ branch: 'feature/x', prUrl: 'https://example.com/pr/1', stagingUrl: 'javascript:alert(1)', commitSha: 'abc1234' }), false)
    expect(html).toContain('feature/x')
    expect(html).toContain('abc1234')
    expect(html).toMatch(/<a href="https:\/\/example.com\/pr\/1" target="_blank" rel="noreferrer noopener"/)
    expect(html).not.toContain('href="javascript:')
    expect(html).toContain('javascript:alert(1)')
    expect(html).not.toContain('Edit links')
  })

  it('says Not set for an empty link and offers the form only to a writer', () => {
    expect(render(card(), false).match(/Not set/g)).toHaveLength(4)
    const html = render(card(), true)
    expect(html).toContain('Edit links')
    expect(html).toContain('name="baseVersion" value="4"')
  })
})

describe('the handoff fields of the card page', () => {
  const FIELD_NAMES = ['note', 'verified', 'notVerified', 'changesMade', 'nextStep']
  it('puts the five fields in the Move control and in Send for approval, closed and empty', () => {
    const refining = render(card(), true)
    // Move and Send for approval: one set each.
    expect(refining.match(/Add a handoff note/g)).toHaveLength(2)
    for (const name of FIELD_NAMES) expect(refining.match(new RegExp(`name="${name}"`, 'g')), name).toHaveLength(2)
    expect(refining).toContain('Shown in the card&#x27;s thread. Markdown works.')
    expect(refining).not.toMatch(/<details[^>]*open=""[^>]*ao-handoff-fields/)
    // Move alone (Backlog has no Send for approval).
    const backlog = render(at('backlog', 'Backlog'), true)
    expect(backlog.match(/Add a handoff note/g)).toHaveLength(1)
  })

  it('has none for a reader and none on an archived card', () => {
    expect(render(card(), false)).not.toContain('Add a handoff note')
    expect(render(card({ archivedAt: when }), true)).not.toContain('Add a handoff note')
  })
})

describe('Waiting on and the blocking hint', () => {
  const waitingQuestion = {
    because: 'question' as const,
    kind: 'question' as const,
    entry: 5,
    target: { kind: 'user' as const, id: 'u', displayName: 'Ana Gomez', handle: 'ana', userKind: 'human' as const, inactive: false },
  }
  const stageRole = { because: 'stage' as const, kind: null, entry: null, target: { kind: 'role' as const, id: 'r', key: 'refiner', name: 'Refiner', inactive: false } }

  it('shows the sheet to a reader too, with the question linked', () => {
    const html = render(card({ waitingOn: waitingQuestion }), false)
    expect(html).toContain('aria-labelledby="waiting-heading"')
    expect(html).toContain('>Waiting on<')
    expect(html).toContain('<span class="sr-only">Person </span>')
    expect(html).toContain('Ana Gomez')
    expect(html).toContain('(@ana)')
    expect(html).toMatch(/<a href="[^"]*#m5" class="ao-link">m5<\/a>/)
  })

  it('says which role acts in the stage when no question is open, and shows nothing for an archived card', () => {
    const html = render(card({ waitingOn: stageRole }), true)
    expect(html).toContain('the role that acts in Refining.')
    expect(render(card({ waitingOn: null, archivedAt: when }), true)).not.toContain('>Waiting on<')
  })

  it('adds the blocking callout and the hint, and leaves every forward action enabled', () => {
    const open = [
      { number: 5, kind: 'question' as const },
      { number: 7, kind: 'question' as const },
    ]
    const html = render(card({ waitingOn: waitingQuestion, openBlocking: open }), true)
    // Without the holds (they could not be read) the sheet still says how many; the rows come from `openHolds` (see waiting-on.test.tsx).
    expect(html).toMatch(/ao-callout-warn[^>]*>[\s\S]*Blocking: 2 open items stop Moving forward, Send for approval and Approve until they are answered or withdrawn\./)
    expect(html).toMatch(/<p class="ao-actions-hint">Blocked by <span><a [^>]*>m5<\/a><\/span><span>, <a [^>]*>m7<\/a><\/span>: see Waiting on\.<\/p>/)
    // The full sentence is in the sheet only, not repeated in the panel.
    expect(html.match(/Moving forward, Send for approval and Approve until/g)).toHaveLength(1)
    expect(html).not.toMatch(/<button[^>]*disabled[^>]*>Send for approval/)
    expect(buttons(html)).toContain('Send for approval')
    expect(render(card({ waitingOn: waitingQuestion }), true)).not.toContain('Blocked by')
  })

  it('words a Decision in the sheet, the callout and the hint, and marks a target that cannot answer', () => {
    const decision = { because: 'question' as const, kind: 'decision' as const, entry: 9, target: { kind: 'role' as const, id: 'r', key: 'approver', name: 'Approver', inactive: false } }
    const html = render(card({ waitingOn: decision, openBlocking: [{ number: 9, kind: 'decision' as const }] }), true)
    expect(html).toContain('<span class="sr-only">Role </span><strong dir="auto" class="font-semibold">Approver</strong> to pick an option in ')
    expect(html).toMatch(/to pick an option in <a href="[^"]*#m9" class="ao-link">m9<\/a>\./)
    expect(html).toMatch(/Blocking: 1 open item stops Moving forward, Send for approval and Approve until it is picked or withdrawn\./)
    // The short hint only points at the sheet; the Decision wording is in the sheet's sentence and callout above.
    expect(html).toMatch(/<p class="ao-actions-hint">Blocked by <span><a [^>]*>m9<\/a><\/span>: see Waiting on\.<\/p>/)
    const archived = { ...decision, target: { ...decision.target, inactive: true } }
    expect(render(card({ waitingOn: archived }), true)).toContain(' (archived role) to pick an option in ')
    const disabled = { ...waitingQuestion, target: { ...waitingQuestion.target, inactive: true } }
    expect(render(card({ waitingOn: disabled }), true)).toContain(', who is disabled, to answer ')
  })

  it('makes the aside a keyboard stop only for a reader', () => {
    expect(render(card(), false)).toMatch(/<aside[^>]*tabindex="0"/)
    expect(render(card(), true)).not.toMatch(/<aside[^>]*tabindex/)
  })
})
