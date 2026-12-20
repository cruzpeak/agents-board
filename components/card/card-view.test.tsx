import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { checklistFor } from '@/lib/cards/checklist'
import type { CardDetail } from '@/lib/cards/data'
import type { EditCardState } from '@/lib/cards/form-state'

// The actions are not run here; stubbing them keeps the server-only code out of this test.
vi.mock('@/lib/cards/actions', () => {
  const stub = async () => ({ values: {}, fields: {} })
  return {
    addCriterionAction: stub,
    editCriterionAction: stub,
    removeCriterionAction: stub,
    editCardAction: stub,
    moveCardOnPageAction: stub,
    approveCardAction: stub,
    sendBackCardAction: stub,
    blockCardAction: stub,
    unblockCardAction: stub,
    archiveCardAction: stub,
    unarchiveCardAction: stub,
    setLinksAction: stub,
  }
})

const { CardView } = await import('./card-view')
const { EditCardForm } = await import('./edit-card-form')

const when = new Date('2026-11-30T14:05:00Z')
function card(over: Partial<CardDetail> = {}): CardDetail {
  const base: CardDetail = {
    number: 12,
    title: 'Add the card page',
    type: 'feature',
    priority: 'high',
    problem: 'Line one\nLine two',
    technicalApproach: '',
    testPlan: '',
    qaPlan: '',
    releaseNotes: '',
    designNotes: '',
    touchesUi: false,
    securityRelevant: true,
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
    criteria: [
      { number: 1, text: 'First', position: 0 },
      { number: 3, text: 'Third', position: 1 },
    ],
    criteriaCount: 2,
    checklist: [],
    history: [],
    stages: [
      { key: 'backlog', name: 'Backlog' },
      { key: 'refining', name: 'Refining' },
      { key: 'awaiting-approval', name: 'Awaiting approval' },
      { key: 'ready', name: 'Ready' },
      { key: 'in-development', name: 'In development' },
      { key: 'in-review', name: 'In review' },
      { key: 'qa-on-pre', name: 'QA on PRE' },
      { key: 'done', name: 'Done' },
    ],
    waitingOn: null,
    openBlocking: [],
  }
  const merged = { ...base, ...over }
  return { ...merged, checklist: checklistFor(merged, merged.criteria.length) }
}

const thread = { page: { entries: [], hasEarlier: false, lastNumber: 0, archived: false }, before: null }
const render = (c: CardDetail, canManage: boolean, extra: Record<string, unknown> = {}) =>
  renderToStaticMarkup(createElement(CardView, { slug: 'p', card: c, canManage, thread, ...extra }))

describe('CardView', () => {
  it('shows the identity, the texts with their line breaks, the flags, the criteria with their numbers and the checklist', () => {
    const html = render(card(), true)
    expect(html).toContain('#12')
    expect(html).toContain('Add the card page')
    expect(html).toContain('Refining')
    expect(html).toContain('Feature')
    expect(html).toContain('High')
    expect(html).toContain('Line one<br/>Line two')
    expect(html.match(/Not written yet/g)).toHaveLength(4)
    expect(html).toContain('AC1')
    expect(html).toContain('AC3')
    expect(html).not.toContain('AC2')
    expect(html).toContain('Definition of Ready')
    expect(html).toMatch(/\d of 7 done/)
    expect(html).toContain('Missing')
    expect(html).toContain('Version 4')
  })

  it('shows design notes only when the card touches the UI or already has some', () => {
    expect(render(card(), false)).not.toContain('Design notes')
    expect(render(card({ touchesUi: true }), false)).toContain('Design notes')
    expect(render(card({ designNotes: 'kept' }), false)).toContain('kept')
  })

  it('says it quietly when there are no criteria, and still offers the form to add one', () => {
    const html = render(card({ criteria: [] }), true)
    expect(html).toContain('No acceptance criteria yet')
    expect(html).toContain('Add criterion')
  })

  it('renders no form, no button and no edit link at all when the person cannot manage cards', () => {
    const html = render(card(), false)
    for (const bad of ['<form', '<button', '<input', '<textarea', '<summary', '/edit', 'Add criterion']) expect(html, bad).not.toContain(bad)
    expect(html).toContain('First')
  })

  it('renders only Restore for an archived card, and says so', () => {
    const html = render(card({ archivedAt: when }), true)
    expect(html).toContain('This card is archived')
    for (const bad of ['<textarea', '/edit', 'Edit links', 'Move', 'Yes, archive', 'Block', 'Add criterion']) expect(html, bad).not.toContain(bad)
    expect(html.match(/<form/g)).toHaveLength(1)
    expect(html).toContain('Restore card')
  })

  it('shows the blocked reason and the approval with who, when and which version', () => {
    const html = render(
      card({
        blockedReason: 'Waiting for\nthe API',
        blockedAt: when,
        stage: { key: 'ready', name: 'Ready' },
        approvedByUserId: 'u',
        approvedAt: when,
        approvedVersion: 3,
        history: [{ kind: 'approve', fromStage: 'Awaiting approval', fromStageKey: 'awaiting-approval', toStage: 'Ready', actor: 'Bo', actorKind: 'human', note: null, cardVersion: 4, at: when }],
      }),
      true,
    )
    expect(html).toContain('Blocked')
    expect(html).toContain('Waiting for\nthe API')
    expect(html).toContain('Approved by')
    expect(html).toContain('Bo')
    expect(html).toContain('30 Nov 2026, 14:05 UTC')
    expect(html).toContain('version 3')
  })

  it('asks for the confirmation in every criterion form only when the card is in an approved stage', () => {
    expect(render(card(), true)).not.toContain('confirmReturn')
    expect(render(card({ stage: { key: 'awaiting-approval', name: 'Awaiting approval' } }), true)).not.toContain('confirmReturn')
    const html = render(card({ stage: { key: 'ready', name: 'Ready' } }), true)
    // add, edit AC1, remove AC1, edit AC3, remove AC3
    expect(html.match(/name="confirmReturn"/g)).toHaveLength(5)
  })

  it('posts the version it was drawn with from every form', () => {
    const html = render(card(), true)
    expect(html.match(/name="version" value="4"/g)).toHaveLength(5)
  })

  it('only says what the data shows after a write', () => {
    expect(render(card(), true, { savedNote: 'Card #12 is at version 4.' })).toContain('id="card-status"')
    expect(render(card(), true)).not.toContain('card-status')
  })
})

describe('EditCardForm', () => {
  const initial: EditCardState['values'] = {
    title: 'T',
    type: 'feature',
    priority: '',
    problem: '',
    technicalApproach: '',
    testPlan: '',
    qaPlan: '',
    releaseNotes: '',
    designNotes: '',
    touchesUi: false,
    securityRelevant: false,
    confirmReturn: false,
  }
  const form = (mode: 'free' | 'may-return' | 'confirm') =>
    renderToStaticMarkup(
      createElement(EditCardForm, { action: async () => ({ values: initial, fields: {} }), initial, version: 9, mode, stageName: 'Ready', cardHref: '/c' }),
    )

  it('always has the design notes field and the version, whatever the flags', () => {
    const html = form('free')
    expect(html).toContain('name="designNotes"')
    expect(html).toContain('name="version" value="9"')
    expect(html).not.toContain('confirmReturn')
  })

  it('warns before saving and has the checkbox in an approved stage', () => {
    const html = form('confirm')
    expect(html).toContain('sends it back to Refining and removes the approval')
    expect(html).toContain('name="confirmReturn"')
  })

  it('explains the awaiting-approval rule without a checkbox', () => {
    const html = form('may-return')
    expect(html).toContain('leaves the checklist incomplete')
    expect(html).not.toContain('confirmReturn')
  })
})
