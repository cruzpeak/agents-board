import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import type { BoardCard, BoardStage } from '@/lib/cards/data'

// The action is not run here; stubbing it keeps the server-only code out of this test.
vi.mock('@/lib/cards/actions', () => ({ moveCardAction: async () => ({ to: '' }), createCardAction: async () => ({ values: {}, fields: {} }) }))

const { BoardView } = await import('./board-view')

const card = (number: number, extra: Partial<BoardCard> = {}): BoardCard => ({
  number,
  title: `Card ${number}`,
  type: 'feature',
  priority: null,
  blocked: false,
  blockedReason: null,
  touchesUi: false,
  securityRelevant: false,
  version: 1,
  criteriaCount: 0,
  readyDone: 2,
  readyTotal: 7,
  waitingOn: null,
  openQuestions: 0,
  openDecisions: 0,
  blockingOpen: [],
  ...extra,
})
const stage = (key: string, name: string, cards: BoardCard[], wipLimit: number | null = null): BoardStage => ({
  id: key,
  key,
  name,
  position: 0,
  wipLimit,
  cards,
})
const stages = (refining: BoardCard[] = [card(2), card(3)]): BoardStage[] => [
  stage('backlog', 'Backlog', [card(1, { priority: 'high', type: 'bug', title: 'Fix the login', blocked: true })]),
  stage('refining', 'Refining', refining, 3),
  stage('awaiting-approval', 'Awaiting approval', []),
  stage('ready', 'Ready', [card(4, { readyDone: 7 })]),
  stage('in-development', 'In development', []),
  stage('in-review', 'In review', []),
  stage('qa-on-pre', 'QA on pre', []),
  stage('done', 'Done', []),
]

const render = (props: { stages?: BoardStage[]; canManage?: boolean; target?: Parameters<typeof BoardView>[0]['target'] }) =>
  renderToStaticMarkup(createElement(BoardView, { slug: 'p', stages: props.stages ?? stages(), canManage: props.canManage ?? true, target: props.target ?? null }))

describe('BoardView', () => {
  it('with live null (the stamp could not be read) has no poller and says live updates stopped, in the poller\'s place', () => {
    const html = renderToStaticMarkup(createElement(BoardView, { slug: 'p', stages: stages(), canManage: true, target: null, live: null }))
    expect(html).toContain('<p class="ao-live ao-live-stopped">Live updates stopped. Reload the page to see changes.</p>')
    expect(html).not.toContain('data-live-region')
    expect(html).not.toContain('<noscript>')
  })

  it('shows one column per stage in order, each with its name and its count', () => {
    const html = render({})
    const names = [...html.matchAll(/<h3[^>]*class="ao-column-title"[^>]*>([^<]*)</g)].map((m) => m[1])
    expect(names).toEqual(['Backlog', 'Refining', 'Awaiting approval', 'Ready', 'In development', 'In review', 'QA on pre', 'Done'])
    expect(html).toContain('Cards: </span>1<')
    expect(html).toContain('Refining')
  })

  it('gives each card its id, number, type and priority in words, and its blocked mark', () => {
    const html = render({})
    expect(html).toContain('id="card-1"')
    expect(html).toContain('#1')
    expect(html).toContain('>Bug<')
    expect(html).toContain('High<span class="sr-only"> priority</span>')
    expect(html).toContain('Blocked')
    expect(html).toContain('Fix the login')
  })

  it('shows the checklist progress only in Backlog and Refining', () => {
    const html = render({})
    expect(html.match(/2 of 7 ready/g)).toHaveLength(3)
    expect(html).not.toContain('7 of 7 ready')
  })

  it('reads the Refining count against its limit in words, and marks at and over the limit with a word', () => {
    const under = render({})
    expect(under).toContain('Cards: </span>2 of 3<span class="sr-only"> allowed</span>')
    expect(under).not.toContain('At limit')
    expect(under).not.toContain('Over limit')
    expect(render({ stages: stages([card(2), card(3), card(5)]) })).toContain('At limit')
    const over = render({ stages: stages([card(2), card(3), card(5), card(6)]) })
    expect(over).toContain('4 of 3')
    expect(over).toContain('Over limit')
    expect(over).toContain('data-limit="over"')
  })

  it('offers each card only the moves its stage allows, and none where the rules never allow one by hand', () => {
    const html = render({})
    // Backlog card: only Refining. It is the only option, so it is chosen already.
    const backlog = html.slice(html.indexOf('id="card-1"'), html.indexOf('id="card-2"'))
    expect(backlog).toContain('<option value="refining"')
    expect(backlog).not.toContain('value="ready"')
    expect(backlog).not.toContain('value="awaiting-approval"')
    expect(backlog).not.toContain('value="in-development"')
    // Refining card: Backlog and Awaiting approval (which depends on the checklist), never Ready.
    const refining = html.slice(html.indexOf('id="card-2"'), html.indexOf('id="card-3"'))
    expect(refining).toContain('value="backlog"')
    expect(refining).toContain('value="awaiting-approval"')
    expect(refining).not.toContain('value="ready"')
  })

  it('names every Move control with the card number', () => {
    const html = render({})
    expect(html).toContain('Move<span class="sr-only"> card #1 to another stage</span>')
    expect(html).toContain('Move to<span class="sr-only"> stage, card #1</span>')
    expect(html).toContain('Move card<span class="sr-only"> #1</span>')
  })

  it('the board\'s Move control has no handoff fields', () => {
    const html = render({})
    expect(html).not.toContain('handoff')
    expect(html).not.toContain('<textarea')
    expect(html).not.toContain('name="note"')
  })

  it('renders no form, no button and no link at all when the person cannot manage cards', () => {
    const html = render({ canManage: false })
    expect(html).not.toContain('<form')
    expect(html).not.toContain('<button')
    expect(html).not.toContain('<select')
    expect(html).not.toContain('<summary')
    expect(html).not.toContain('/cards/new')
    expect(html).not.toContain('New card')
    // The only links are the card titles, each to its card page.
    const links = [...html.matchAll(/<a [^>]*href="([^"]*)"/g)].map((m) => m[1])
    expect(links.length).toBeGreaterThan(0)
    for (const href of links) expect(href).toMatch(/^\/projects\/p\/cards\/\d+$/)
    expect(html).toContain('id="card-1"')
  })

  it('has New card, as a link to the form, only for someone who can manage cards', () => {
    expect(render({})).toContain('href="/projects/p/cards/new"')
  })

  it('says what a stage with no cards looks like, and that an empty project can be started', () => {
    expect(render({})).toContain('No cards')
    const empty = stages().map((s) => ({ ...s, cards: [] }))
    expect(render({ stages: empty })).toContain('Choose New card to add the first one')
    const readOnly = render({ stages: empty, canManage: false })
    expect(readOnly).toContain('Only the owner can add or move cards')
    expect(readOnly).not.toContain('New card</')
  })

  it('explains a project with no stages, with no New card', () => {
    const html = render({ stages: [] })
    expect(html).toContain('This project has no stages yet')
    expect(html).not.toContain('New card')
    expect(html).not.toContain('class="ao-board"')
  })

  it('says where the target card is and marks it', () => {
    const html = render({ target: { number: 2, stageKey: 'refining', stageName: 'Refining', message: 'Card #2 is in Refining.' } })
    expect(html).toContain('role="status"')
    expect(html).toContain('Card #2 is in Refining.')
    expect(html).toContain('ao-callout-info')
    expect(html).not.toContain('ao-callout-success')
    expect(html).toMatch(/id="card-2"[^>]*data-target="true"/)
    expect(html).not.toMatch(/id="card-3"[^>]*data-target/)
  })

  it('keeps the status region in the page when there is nothing to say', () => {
    expect(render({})).toMatch(/<div role="status" class="sr-only"><\/div>/)
  })

  it('makes the board a named, keyboard-reachable region', () => {
    expect(render({})).toMatch(/<section role="region" aria-label="Board columns" tabindex="0" class="ao-board">/)
  })

  it('posts the stage the card was seen in with each move', () => {
    const html = render({})
    const backlog = html.slice(html.indexOf('id="card-1"'), html.indexOf('id="card-2"'))
    expect(backlog).toContain('<input type="hidden" name="from" value="backlog"/>')
    const refining = html.slice(html.indexOf('id="card-2"'), html.indexOf('id="card-3"'))
    expect(refining).toContain('name="from" value="refining"')
  })

  it('shows a card that a move was refused for, because it is not on the board, as an alert at board level', () => {
    const html = renderToStaticMarkup(createElement(BoardView, { slug: 'p', stages: stages(), canManage: true, target: null, gone: 9 }))
    expect(html).toMatch(/<p [^>]*role="alert"[^>]*>Card #9 is archived, so it is not on this board and can&#x27;t be moved\.<\/p>/)
    expect(render({})).not.toContain('role="alert"')
  })

  it('names each column list, and makes it a keyboard stop only when there is nothing in it to focus', () => {
    const managed = render({})
    expect(managed).toContain('role="group" aria-label="Backlog cards"')
    expect(managed).not.toContain('tabindex="0"><ul')
    const readOnly = render({ canManage: false })
    expect(readOnly).toContain('role="group" aria-label="Backlog cards" tabindex="0"')
    expect(readOnly).toContain('role="group" aria-label="Refining cards" tabindex="0"')
    // An empty column has no list, so nothing to scroll.
    expect(readOnly).not.toContain('aria-label="Done cards"')
  })

  it('shows the per-column note only on a board that has some cards', () => {
    expect(render({}).match(/No cards<\/p>/g)).toHaveLength(5)
    const empty = render({ stages: stages().map((s) => ({ ...s, cards: [] })) })
    expect(empty).not.toContain('ao-column-empty')
    expect(empty).toContain('No cards yet')
  })
})

describe('BoardView, what a card waits on', () => {
  it('marks a card with an open blocking question, and says what it waits on only for an open question', () => {
    const waiting = card(2, {
      openQuestions: 2,
      blockingOpen: [5],
      waitingOn: { because: 'question', kind: 'question', entry: 5, target: { kind: 'user', id: 'u', displayName: 'Ana Gomez', handle: 'ana', userKind: 'human', inactive: false } },
    })
    const html = render({ stages: stages([waiting, card(3)]) })
    expect(html).toMatch(/<span class="ao-badge ao-badge-warn ao-badge-limit">Blocking<span class="sr-only">: m5<\/span><\/span>/)
    expect(html).toContain('<p class="ao-card-waiting">2 open questions, waiting on Ana Gomez</p>')
    // A card that waits only on its stage's role shows nothing, and a card with nothing open has no Blocking mark.
    const stageOnly = card(3, { waitingOn: { because: 'stage', kind: null, entry: null, target: { kind: 'role', id: 'r', key: 'dev', name: 'Developer', inactive: false } } })
    const quiet = render({ stages: stages([stageOnly, card(6)]) })
    expect(quiet).not.toContain('ao-card-waiting')
    expect(quiet).not.toContain('>Blocking<')
  })

  it('counts open questions and open Decisions apart on the card', () => {
    const waiting = card(2, {
      openQuestions: 1,
      openDecisions: 1,
      waitingOn: { because: 'question', kind: 'question', entry: 5, target: { kind: 'user', id: 'u', displayName: 'Ana Gomez', handle: 'ana', userKind: 'human', inactive: false } },
    })
    const only = card(3, {
      openDecisions: 2,
      waitingOn: { because: 'question', kind: 'decision', entry: 9, target: { kind: 'role', id: 'r', key: 'approver', name: 'Approver', inactive: false } },
    })
    const html = render({ stages: stages([waiting, only]) })
    expect(html).toContain('<p class="ao-card-waiting">1 open question · 1 open Decision, waiting on Ana Gomez</p>')
    expect(html).toContain('<p class="ao-card-waiting">2 open Decisions, waiting on Approver</p>')
  })

  it('shows the Blocking mark on a card that has no other mark, so its row exists', () => {
    const html = render({ stages: stages([card(2, { blockingOpen: [4], readyDone: 0, readyTotal: 0 })]) })
    expect(html).toContain('Blocking')
  })
})
