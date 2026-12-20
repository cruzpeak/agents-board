import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import type { BoardCard, BoardStage } from '@/lib/cards/data'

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
const stage = (cards: BoardCard[]): BoardStage => ({ id: 'b', key: 'backlog', name: 'Backlog', position: 0, wipLimit: null, cards })
const render = (cards: BoardCard[], canManage = true) =>
  renderToStaticMarkup(createElement(BoardView, { slug: 'p', stages: [stage(cards)], canManage, target: null }))

describe('the blocked reason on the board', () => {
  it('is in the page as plain text on one line, with the whole text for a screen reader, with no script and no hover', () => {
    const html = render([card(1, { blocked: true, blockedReason: 'Waiting for the API keys\nfrom the vendor' })])
    expect(html).toContain('<p class="ao-card-reason"><span class="sr-only">Blocked because: </span>Waiting for the API keys\nfrom the vendor</p>')
    expect(html).not.toContain('title=')
  })

  it('shows nothing for a card that is not blocked, for everyone', () => {
    expect(render([card(1)])).not.toContain('ao-card-reason')
    expect(render([card(1, { blocked: true, blockedReason: 'x' })], false)).toContain('ao-card-reason')
  })

  it('escapes the reason as text', () => {
    const html = render([card(1, { blocked: true, blockedReason: '<img src=x onerror=alert(1)>' })])
    expect(html).not.toContain('<img')
    expect(html).toContain('&lt;img')
  })
})
