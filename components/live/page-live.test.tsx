import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import type { OwnerInboxItem } from '@/lib/notifications/data'
import { InboxView } from '@/components/inbox/inbox-view'
import { PageLive } from './page-live'

// The router is replaced by a stub: a static render has no app router to ask.
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: () => {} }) }))
vi.mock('@/lib/notifications/actions', () => ({ dismissInboxItemAction: Object.assign(async () => ({}), {}) }))

const live = { url: '/api/web/inbox/stamp', stamp: 'abc123', forYou: '1.0', reload: '/inbox' }

describe('PageLive', () => {
  const html = renderToStaticMarkup(<PageLive {...live} root=".ao-inbox-page" items="li.ao-inbox-item" heading=".ao-inbox-page h1" />)

  it('renders one polite live region (not role="status") and nothing else visible at rest', () => {
    expect(html).toContain('aria-live="polite"')
    expect(html).toContain('aria-atomic="true"')
    expect(html).toContain('data-live-region=""')
    expect(html).not.toContain('role="status"')
    expect(html.match(/data-live-region/g)).toHaveLength(1)
    expect(html).not.toContain('Show new activity')
    expect(html).not.toContain('Live updates stopped')
  })

  it('has the no-script line with a Reload link to the page\'s own address', () => {
    expect(html).toContain('<noscript>')
    expect(html).toContain('This page does not update by itself without JavaScript.')
    expect(html).toContain('<a href="/inbox" class="ao-link">Reload</a>')
  })
})

describe('the inbox view', () => {
  const item: OwnerInboxItem = {
    cause: 'question',
    card: { number: 12, title: 'Send the digest', stage: { key: 'awaiting-approval', name: 'Awaiting approval' } },
    entry: { number: 41, kind: 'question', at: new Date('2026-12-01T09:30:00Z'), author: { id: 'u2', displayName: 'Bot', handle: 'bot', kind: 'agent' }, blocking: true },
    via: null,
    at: new Date('2026-12-01T09:30:00Z'),
    cursor: { at: '2026-12-01T09:30:00.000000Z', card: 12, entry: 41 },
    youCan: { answer: true, withdraw: true },
    withdrawnBy: null,
    project: { slug: 'alpha', name: 'Alpha' },
    addressee: null,
    pageCursor: { at: '2026-12-01T09:30:00.000000Z', id: '00000000-0000-4000-8000-000000000001' },
  }
  const render = (over: { older: boolean; live?: typeof live }) =>
    renderToStaticMarkup(<InboxView items={[item]} openCount={1} openCountCapped={false} olderHref={null} older={over.older} live={over.live} />)

  it('the newest page renders the poller', () => {
    const html = render({ older: false, live })
    expect(html).toContain('data-live-region')
    expect(html).not.toContain('does not update by itself. Show the newest')
  })

  it('an older page renders no poller, even if one is handed in, and says it does not refresh', () => {
    const html = render({ older: true, live })
    expect(html).not.toContain('data-live-region')
    expect(html).not.toContain('<noscript>')
    expect(html).toContain('This page does not update by itself. Show the newest items to see new ones.')
  })

  it('a newest page given no `live` renders none', () => {
    expect(render({ older: false })).not.toContain('data-live-region')
  })

  it('a newest page whose stamp could not be read (`live` null) has no poller and says live updates stopped', () => {
    const html = renderToStaticMarkup(<InboxView items={[item]} openCount={1} openCountCapped={false} olderHref={null} older={false} live={null} />)
    expect(html).toContain('<p class="ao-live ao-live-stopped">Live updates stopped. Reload the page to see changes.</p>')
    expect(html).not.toContain('data-live-region')
    expect(html).not.toContain('<noscript>')
  })
})
