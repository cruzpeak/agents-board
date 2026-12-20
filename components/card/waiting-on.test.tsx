import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import type { CardDetail } from '@/lib/cards/data'
import { checklistFor } from '@/lib/cards/checklist'
import type { WaitingOn } from '@/lib/cards/workflow'
import type { Hold, ThreadPerson } from '@/lib/threads/data'

// The card page's Waiting on sheet: at most 20 holds, each with who asked it and who can lift it, then "and N more"; the hint above
// the actions names three numbers (specs/features/threads.md, "Waiting on on the page"). The actions are not run here; stubbing them
// keeps the server-only code out of this test.
vi.mock('@/lib/cards/actions', () => {
  const stub = async () => ({ values: {}, fields: {} })
  return Object.fromEntries(
    ['addCriterionAction', 'editCriterionAction', 'removeCriterionAction', 'editCardAction', 'moveCardOnPageAction', 'approveCardAction', 'sendBackCardAction', 'blockCardAction', 'unblockCardAction', 'archiveCardAction', 'unarchiveCardAction', 'setLinksAction'].map((name) => [name, stub]),
  )
})

const { CardView } = await import('./card-view')

const when = new Date('2026-12-01T09:30:00Z')
const STAGES = [
  { key: 'backlog', name: 'Backlog', position: 1, wipLimit: null },
  { key: 'refining', name: 'Refining', position: 2, wipLimit: null },
] as unknown as CardDetail['stages']

const owner: ThreadPerson = { id: 'owner', displayName: 'Ana Gomez', handle: 'ana', kind: 'human' }
const grok: ThreadPerson = { id: 'grok', displayName: 'Grok Bot', handle: 'grok', kind: 'agent' }

function card(blocking: { number: number; kind: 'question' | 'decision' }[]): CardDetail {
  const base = {
    id: 'c',
    number: 3,
    title: 'Send the digest',
    type: 'feature',
    priority: 'high',
    stage: { key: 'refining', name: 'Refining' },
    problem: '',
    technicalApproach: '',
    testPlan: '',
    qaPlan: '',
    releaseNotes: '',
    designNotes: '',
    touchesUi: false,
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
    createdBy: owner,
    criteria: [],
    history: [],
    stages: STAGES,
    waitingOn: { because: 'question', kind: 'question', entry: blocking[0]?.number ?? 2, target: { kind: 'role', id: 'r', key: 'approver', name: 'Approver', inactive: false } } satisfies WaitingOn,
    openBlocking: blocking,
  } as unknown as CardDetail
  return { ...base, checklist: checklistFor(base as never, 0) } as CardDetail
}

const hold = (number: number, over: Partial<Hold> = {}): Hold => ({
  number,
  kind: 'question',
  askedBy: grok,
  askedByDisabled: false,
  askedByOwner: false,
  addressee: { kind: 'role', role: { id: 'r', key: 'approver', name: 'Approver' }, archived: false },
  youCan: { answer: true, withdraw: true },
  ...over,
})

const thread = { page: { entries: [], hasEarlier: false, lastNumber: 0, archived: false }, before: null, viewerId: 'owner', viewerIsOwner: true }
const render = (n: number, holdsShown = Math.min(n, 20), over: { countCapped?: boolean; count?: number } = {}) => {
  const open = Array.from({ length: n }, (_, i) => ({ number: i + 2, kind: 'question' as const }))
  const items = open.slice(0, holdsShown).map((o) => hold(o.number))
  return renderToStaticMarkup(
    createElement(CardView, { slug: 'p', card: card(open), holds: { items, count: over.count ?? n, countCapped: over.countCapped ?? false }, canManage: true, canApprove: true, thread }),
  )
}

describe('the holds of the Waiting on sheet', () => {
  it('lists one row for a hold: who asked, who can answer, who can withdraw', () => {
    const html = render(1)
    expect(html).toContain('Blocking: 1 open item stops Moving forward, Send for approval and Approve until it is answered or withdrawn.')
    // The lead on one line, "Answer: ..." and "Withdraw: ..." each on a line of its own, as text in a list item.
    const li = html.match(/<li data-hold="2">([\s\S]*?)<\/li>/)![1]!
    const lines = [...li.matchAll(/<span class="block">([\s\S]*?)<\/span>(?= <span class="block">|$)/g)].map((m) => m[1]!.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim())
    expect(lines).toEqual(['m2 question from Agent Grok Bot to Role Approver.', 'Answer: you.', 'Withdraw: Agent Grok Bot or you.'])
    expect(li).toMatch(/^<span class="block"><a href="[^"]*#m2"/)
    expect(html).not.toContain('<table')
    expect(html).not.toContain('more. The thread lists every entry.')
  })

  it('lists 20 of 25 and says "and 5 more"', () => {
    const html = render(25)
    expect(html.match(/<li data-hold=/g)).toHaveLength(20)
    expect(html).toContain('Blocking: 25 open items stop')
    expect(html).toContain('and 5 more. The thread lists every entry.')
  })

  it('never renders all of them: 3,000 open holds still list 20 rows and the real count', () => {
    const html = render(3000, 20)
    expect(html.match(/<li data-hold=/g)).toHaveLength(20)
    expect(html).toContain('and 2,980 more. The thread lists every entry.')
    expect(html).toMatch(/Blocked by <span><a href="[^"]*#m2" class="ao-link">m2<\/a><\/span><span>, <a href="[^"]*#m3" class="ao-link">m3<\/a><\/span><span>, <a href="[^"]*#m4" class="ao-link">m4<\/a><\/span> and 2,997 more: see Waiting on\./)
    expect(html.length).toBeLessThan(120_000)
  })

  it('lists 20 rows even when it is handed more than 20 holds (the page does not trust its loader for the bound)', () => {
    const open = Array.from({ length: 25 }, (_, i) => ({ number: i + 2, kind: 'question' as const }))
    const html = renderToStaticMarkup(
      createElement(CardView, { slug: 'p', card: card(open), holds: { items: open.map((o) => hold(o.number)), count: 25, countCapped: false }, canManage: true, canApprove: true, thread }),
    )
    expect(html.match(/<li data-hold=/g)).toHaveLength(20)
    expect(html).toContain('and 5 more. The thread lists every entry.')
  })

  it('the hint names three numbers and the rest', () => {
    const html = render(25)
    expect(html).toMatch(/<p class="ao-actions-hint">Blocked by (<span>[^]*?<\/span>){3} and 22 more: see Waiting on\.<\/p>/)
    expect(html.match(/ao-actions-hint">Blocked by/g)).toHaveLength(1)
  })

  it('says "more than" when the count is capped', () => {
    const html = render(1005, 20, { count: 1000, countCapped: true })
    expect(html).toContain('Blocking: more than 1,000 open items stop')
    expect(html).toContain('and many more. The thread lists every entry.')
    // The hint and the sheet agree: both are from the holds, so a capped count is "many more" in both.
    expect(html).toMatch(/Blocked by [\s\S]*? and many more: see Waiting on\./)
  })

  it('with 3,000 holds the page names at most 20 rows and three numbers, and does not carry the list: the output stays small', () => {
    const open = Array.from({ length: 3000 }, (_, i) => ({ number: i + 2, kind: 'question' as const }))
    const html = renderToStaticMarkup(
      createElement(CardView, { slug: 'p', card: card(open), holds: { items: open.slice(0, 20).map((o) => hold(o.number)), count: 1000, countCapped: true }, canManage: true, canApprove: true, thread }),
    )
    expect(html.match(/<li data-hold=/g)).toHaveLength(20)
    const hint = html.match(/<p class="ao-actions-hint">Blocked by (.*?): see Waiting on\.<\/p>/)![1]!
    expect(hint.match(/<a /g)).toHaveLength(3)
    expect(hint).toContain('and many more')
    // No entry number past the 20th is on the page at all, anywhere: the full list never reached the render.
    expect(html).not.toMatch(/>m(2[3-9]|[3-9]\d|\d{3,})</)
    expect(html.length).toBeLessThan(100_000)
  })

  it('marks a disabled member and an archived role in the rows, and names the owner to someone who is not him', () => {
    const dev: ThreadPerson = { id: 'dev', displayName: 'Claude Dev', handle: 'dev', kind: 'agent' }
    const items = [
      hold(2, { addressee: { kind: 'user', user: dev, disabled: true, owner: false }, youCan: { answer: false, withdraw: false } }),
      hold(3, { addressee: { kind: 'role', role: { id: 'r', key: 'developer', name: 'Developer' }, archived: true }, youCan: { answer: false, withdraw: false } }),
      hold(4, { askedByDisabled: true, youCan: { answer: false, withdraw: false } }),
    ]
    const page = (viewerIsOwner: boolean) =>
      renderToStaticMarkup(
        createElement(CardView, { slug: 'p', card: card(items.map((h) => ({ number: h.number, kind: 'question' as const }))), holds: { items, count: 3, countCapped: false }, canManage: true, canApprove: true, thread: { ...thread, viewerId: viewerIsOwner ? 'owner' : 'someone', viewerIsOwner } }),
      )
    const text = (html: string, n: number) => html.match(new RegExp(`<li data-hold="${n}">([\\s\\S]*?)</li>`))![1]!.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim()
    const owner = page(true)
    expect(text(owner, 2)).toContain('Claude Dev (disabled).')
    expect(text(owner, 3)).toContain('Developer (archived role).')
    expect(text(owner, 4)).toContain('Grok Bot (disabled) to')
    // For someone who is not the owner nobody else can act on the archived role or the disabled addressee: it is the owner's.
    const other = page(false)
    expect(text(other, 2)).toContain('Answer: the owner.')
    expect(text(other, 3)).toContain('Answer: the owner.')
    expect(text(other, 4)).toContain('Withdraw: the owner.')
    expect(other).not.toContain('no one')
  })

  it('shows no more line when every hold is listed', () => {
    expect(render(20)).not.toContain('The thread lists every entry')
  })

  it('without the holds the sheet still says how many and keeps the hint', () => {
    const open = [{ number: 5, kind: 'question' as const }]
    const html = renderToStaticMarkup(createElement(CardView, { slug: 'p', card: card(open), canManage: true, canApprove: true, thread }))
    expect(html).toContain('Blocking: 1 open item stops')
    expect(html).not.toContain('data-hold')
    expect(html).toContain('Blocked by')
  })
})
