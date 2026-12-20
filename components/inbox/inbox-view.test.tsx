import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import type { OwnerInboxItem } from '@/lib/notifications/data'
import { InboxView } from './inbox-view'

// The action is bound in the Server Component; its module (a server action file) is replaced by a plain function here.
vi.mock('@/lib/notifications/actions', () => ({ dismissInboxItemAction: Object.assign(async () => ({}), {}) }))

const at = new Date('2026-12-01T09:30:00Z')
const ana = { id: 'u1', displayName: 'Ana', handle: 'ana', kind: 'human' as const }
const bot = { id: 'u2', displayName: 'Bot', handle: 'bot', kind: 'agent' as const }
let n = 0

const item = (over: Partial<OwnerInboxItem> = {}): OwnerInboxItem => {
  n += 1
  return {
    cause: 'question',
    card: { number: 12, title: 'Send the digest', stage: { key: 'awaiting-approval', name: 'Awaiting approval' } },
    entry: { number: 41, kind: 'question', at, author: bot, blocking: true },
    via: { key: 'approver', name: 'Approver' },
    at,
    cursor: { at: '2026-12-01T09:30:00.000000Z', card: 12, entry: 41 },
    youCan: { answer: true, withdraw: true },
    withdrawnBy: null,
    project: { slug: 'alpha', name: 'Alpha' },
    addressee: { kind: 'role', role: { key: 'approver', name: 'Approver' } },
    pageCursor: { at: '2026-12-01T09:30:00.000000Z', id: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}` },
    ...over,
  }
}
const tag = (over: Partial<OwnerInboxItem> = {}) =>
  item({ cause: 'tag', youCan: null, addressee: null, via: null, entry: { number: 7, kind: 'comment', at, author: ana, blocking: false }, ...over })

const withdrawn = (over: Partial<OwnerInboxItem> = {}) =>
  item({ cause: 'withdrawn', youCan: null, addressee: null, via: null, withdrawnBy: ana, entry: { number: 9, kind: 'question', at, author: ana, blocking: false }, ...over })

const render = (items: OwnerInboxItem[], over: Partial<Parameters<typeof InboxView>[0]> = {}) =>
  renderToStaticMarkup(<InboxView items={items} openCount={items.length} openCountCapped={false} olderHref={null} older={false} {...over} />)

describe('a withdrawn item', () => {
  it('names who withdrew it in its own bdi, has no "you can" line and dismisses in one press', () => {
    const html = render([withdrawn()])
    expect(html).toContain('<bdi dir="auto">Ana</bdi>')
    expect(html).toContain('Your question was withdrawn')
    expect(html).not.toContain('You can')
    expect(html).not.toContain('Yes, dismiss')
  })
  it('a right-to-left override in the name stays inside its bdi', () => {
    const html = render([withdrawn({ withdrawnBy: { ...ana, displayName: '\u202Eevil' } })])
    expect(html).toContain('<bdi dir="auto">\u202Eevil</bdi>')
  })
  it('says it of a Decision, and without a name says no "by"', () => {
    expect(render([withdrawn({ entry: { number: 9, kind: 'decision', at, author: ana, blocking: false } })])).toContain('Your Decision was withdrawn')
    const html = render([withdrawn({ withdrawnBy: null })])
    expect(html).toContain('Your question was withdrawn')
    expect(html).not.toContain('withdrawn by')
  })
})

describe('the inbox page', () => {
  it('has the h1, the explanation and the pointer to the Decisions page', () => {
    const html = render([item()])
    expect(html).toContain('<h1 class="text-2xl font-semibold tracking-tight">Inbox</h1>')
    expect(html).toContain('What needs you in every project you can see, newest first.')
    expect(html).toContain('Dismiss the rest when you are done with them.')
    expect(html).toContain('Decisions waiting for you are on the <a class="ao-link" href="/decisions">Decisions page</a>.')
  })

  it('says there is nothing when there is nothing', () => {
    const html = render([], { openCount: 0 })
    expect(html).toContain('<p class="ao-empty-box">Nothing in your inbox.</p>')
    expect(html).not.toContain('<ol')
    expect(html).toContain('Decisions page')
  })

  it('counts: one item, many, and over a thousand', () => {
    expect(render([item()])).toContain('<p class="text-meta">1 open item.</p>')
    expect(render([item(), item()])).toContain('2 open items.')
    expect(render([item()], { openCount: 1000, openCountCapped: true })).toContain('More than 1,000 open items.')
  })

  it('shows a question item: heading link to the entry, cause, Blocking, the agent square, name, time, project, stage and what the viewer can do', () => {
    const html = render([item()])
    expect(html).toContain('data-item="alpha/12/41"')
    expect(html).toContain('href="/projects/alpha/cards/12?before=42#m41"')
    expect(html).toContain('m41</span> on <span class="ao-entry-number">#12</span> <span dir="auto">Send the digest</span>,')
    expect(html).toContain('<span>Question to </span><bdi dir="auto">Approver</bdi><span>, your role</span>')
    expect(html).toContain('ao-badge ao-badge-warn ao-badge-limit">Blocking')
    expect(html).toContain('<span class="ao-actor" data-kind="agent" aria-hidden="true"></span>')
    expect(html).toContain('<span class="sr-only">Agent </span><span dir="auto">Bot</span>')
    expect(html).toContain('1 Dec 2026, 09:30 UTC')
    expect(html).toContain('<span dir="auto">Alpha</span>')
    expect(html).toContain('<span dir="auto">Awaiting approval</span>')
    expect(html).toContain('You can answer it or withdraw it on the card.')
  })

  it('draws a person round and an agent a rounded square, and says which in words', () => {
    const html = render([tag()])
    expect(html).toContain('<span class="ao-actor" data-kind="human" aria-hidden="true"></span>')
    expect(html).toContain('<span class="sr-only">Person </span><span dir="auto">Ana</span>')
    expect(html).not.toContain('Blocking')
    expect(html).not.toContain('You can answer')
  })

  it('shows the stage badge for a handoff, not Blocking', () => {
    const html = render([item({ cause: 'handoff', youCan: null, addressee: null, entry: { number: 3, kind: 'handoff', at, author: bot, blocking: false } })])
    expect(html).toContain('<span>Handed to </span><bdi dir="auto">Approver</bdi><span>, your role</span>')
    // The stage name inside the confirm sentence is drawn apart from the words around it.
    expect(html).toContain('<span>Dismiss m3? The card stays in </span><bdi dir="auto">Awaiting approval</bdi><span> until someone moves it.</span>')
    expect(html).toContain('<span class="ao-badge ao-badge-stage"><span class="sr-only">Stage: </span><span dir="auto">Awaiting approval</span></span>')
    expect(html).not.toContain('Blocking')
  })

  it('asks first for a question and a handoff, and dismisses a tag with one press', () => {
    const question = render([item()])
    expect(question).toContain('<summary>Dismiss<span class="sr-only"> m41 on #12 in <bdi dir="auto">Alpha</bdi></span></summary>')
    expect(question).toContain('Dismiss m41 without answering? It leaves your inbox, but the question stays open on the card and still holds it.')
    expect(question).toContain('Yes, dismiss m41<span class="sr-only"> on #12 in <bdi dir="auto">Alpha</bdi></span>')
    const one = render([tag()])
    expect(one).not.toContain('<details')
    expect(one).toContain('Dismiss<span class="sr-only"> m7 on #12 in <bdi dir="auto">Alpha</bdi></span>')
  })

  it('isolates the project\'s name in the hidden label of Dismiss, so a right-to-left override in it cannot reorder the words around it', () => {
    const rlo = '\u202Eevil project\u202C'
    for (const html of [render([tag({ project: { slug: 'a', name: rlo } })]), render([item({ project: { slug: 'a', name: rlo } })])]) {
      const labels = [...html.matchAll(/<span class="sr-only">( [^<]*(?:<bdi[^>]*>[^<]*<\/bdi>)?)<\/span>/g)].map((m) => m[1]!).filter((s) => s.includes('on #'))
      expect(labels.length).toBeGreaterThan(0)
      for (const label of labels) expect(label).toContain(`in <bdi dir="auto">${rlo}</bdi>`)
    }
  })

  it('gives every Dismiss button a name of its own, even for the same entry number on two cards or projects', () => {
    const html = render([tag(), tag({ card: { number: 13, title: 'Other', stage: { key: 'x', name: 'X' } } }), tag({ project: { slug: 'beta', name: 'Beta' } })])
    const names = [...html.matchAll(/<button[^>]*>(.*?)<\/button>/g)].map((m) => m[1]!.replace(/<[^>]+>/g, ''))
    expect(names).toHaveLength(3)
    expect(new Set(names).size).toBe(3)
  })

  it('names the project in each heading, so two projects never give the same one', () => {
    const html = render([tag(), tag({ project: { slug: 'beta', name: 'Beta' } })])
    const headings = [...html.matchAll(/<h2[^>]*>(.*?)<\/h2>/g)].map((m) => m[1]!.replace(/<[^>]+>/g, ''))
    expect(new Set(headings).size).toBe(2)
  })

  it('renders a title, a name or a project with markup in it as text, never as HTML', () => {
    const evil = '<script>alert(1)</script><img src=x onerror=alert(1)>'
    const html = render([item({ card: { number: 1, title: evil, stage: { key: 'x', name: evil } }, project: { slug: 'a', name: evil }, entry: { number: 2, kind: 'question', at, author: { ...bot, displayName: evil }, blocking: false } })])
    // (React adds its own form-replay script after the markup of a page with a form: only the text of the item matters here.)
    expect(html).not.toContain('<script>alert')
    expect(html).not.toContain('<img')
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;')
    expect(html).not.toContain('dangerouslySetInnerHTML')
  })

  it('shows the note, with focus on arrival, and links older pages', () => {
    const html = render([item()], { note: ['Dismissed ', 'm41 on #12 in ', { name: 'Alpha' }, '.'], olderHref: '/inbox?before=abc' })
    expect(html).toContain('id="inbox-status"')
    expect(html).toContain('role="status"')
    expect(html).toContain('<span>m41 on #12 in </span><bdi dir="auto">Alpha</bdi><span>.</span>')
    // The note is a flex row: its text must be ONE element, or each part of the sentence becomes an item with a gap of its own.
    const note = html.match(/<p id="inbox-status"[^>]*>([\s\S]*?)<\/p>/)![1]!
    expect(note.startsWith('<span class="ao-sentence">')).toBe(true)
    expect(note.endsWith('</span></span>')).toBe(true)
    expect(note.match(/<span class="ao-sentence">/g)).toHaveLength(1)
    expect(note.replace(/<[^>]+>/g, '')).toBe('Dismissed m41 on #12 in Alpha.')
    // The cause line (also a flex row) holds its sentence in one element too.
    expect(html).toMatch(/<p class="ao-inbox-cause"><span><span class="ao-sentence">/)
    expect(html).toContain('<a class="ao-link ao-link-target" href="/inbox?before=abc">Show older items</a>')
    expect(html).not.toContain('Show the newest items')
  })

  it('on an older page links back to the newest, and says so when there is nothing older', () => {
    expect(render([item()], { older: true })).toContain('<a class="ao-link ao-link-target" href="/inbox">Show the newest items</a>')
    const empty = render([], { older: true, openCount: 4 })
    expect(empty).toContain('No older items.')
    expect(empty).toContain('Show the newest items')
    expect(empty).not.toContain('Nothing in your inbox.')
  })

  it('says only who can answer when the viewer cannot', () => {
    const html = render([item({ youCan: { answer: false, withdraw: false }, addressee: { kind: 'user', user: { id: 'd', displayName: 'Claude Dev', handle: 'dev', kind: 'agent' } } })])
    expect(html).toContain('<span>Only </span><bdi dir="auto">Claude Dev</bdi><span> can answer it.</span>')
  })

  it('an unknown cause shows the neutral sentence and still dismisses with one press', () => {
    const html = render([item({ cause: 'moved_on' as never, youCan: null, addressee: null })])
    expect(html).toContain('Something about this entry changed.')
    expect(html).not.toContain('<details')
  })
})
