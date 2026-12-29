import type { ReactElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import type { ThreadEntry, ThreadPage } from '@/lib/threads/data'
import { PostedSentence } from './thread-forms'
import { ThreadSection } from './thread-section'

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: () => {} }) }))

const at = new Date('2026-11-30T14:05:00Z')
const ana = { id: 'u1', displayName: 'Ana', handle: 'ana', kind: 'human' as const }
const bot = { id: 'u2', displayName: 'Bot', handle: 'bot', kind: 'agent' as const }
const stage = (name: string) => ({ key: name.toLowerCase().replace(/ /g, '-'), name })
const role = (name: string) => ({ id: `r-${name}`, key: name.toLowerCase(), name })

function entry(number: number, over: Partial<ThreadEntry>): ThreadEntry {
  return {
    id: `e${number}`,
    number,
    kind: 'comment',
    at,
    author: ana,
    body: null,
    removed: null,
    addressee: null,
    blocking: false,
    closed: null,
    answersNumber: null,
    decision: null,
    handoff: null,
    event: null,
    tags: { users: [], roles: [] },
    ...over,
  }
}

const handoff = (number: number, over: Partial<NonNullable<ThreadEntry['handoff']>> = {}, entryOver: Partial<ThreadEntry> = {}) =>
  entry(number, {
    kind: 'handoff',
    handoff: {
      kind: 'move',
      fromStage: stage('Backlog'),
      toStage: stage('Refining'),
      fromRole: role('Product'),
      toRole: role('Product'),
      note: null,
      verified: null,
      notVerified: null,
      changesMade: null,
      nextStep: null,
      cardVersion: 2,
      ...over,
    },
    ...entryOver,
  })

const event = (number: number, type: NonNullable<ThreadEntry['event']>['type'], over: Partial<ThreadEntry> = {}) =>
  entry(number, { kind: 'event', event: { type, version: type === 'card_changed' ? 5 : null }, ...over })

const page = (entries: ThreadEntry[], over: Partial<ThreadPage> = {}): ThreadPage => ({
  entries,
  hasEarlier: false,
  lastNumber: entries.at(-1)?.number ?? 0,
  archived: false,
  ...over,
})
const render = (p: ThreadPage, before: number | null = null) => renderToStaticMarkup(<ThreadSection slug="p" cardNumber={3} page={p} before={before} />)

describe('the thread section', () => {
  it('with live null (the stamp could not be read) has no poller and says live updates stopped, in the poller\'s place', () => {
    const html = renderToStaticMarkup(<ThreadSection slug="p" cardNumber={3} page={page([event(1, 'blocked', { body: 'Waiting' })])} before={null} live={null} />)
    expect(html).toContain('<p class="ao-live ao-live-stopped">Live updates stopped. Reload the page to see changes.</p>')
    expect(html).not.toContain('data-live-region')
    expect(html).not.toContain('<noscript>')
  })

  it('keeps the same element at the top of its tree whether the poller is there or not, so a redraw that loses it does not remount the section', () => {
    const props = { slug: 'p', cardNumber: 3, page: page([event(1, 'blocked', { body: 'Waiting' })]), before: null }
    const withPoller = ThreadSection({ ...props, live: { url: '/api/web/cards/p/3/stamp', stamp: 's', lastEntry: 1, forYou: '0.0', reload: '/projects/p/cards/3' } }) as ReactElement<{ children: ReactElement }>
    const without = ThreadSection({ ...props, live: null }) as ReactElement<{ children: ReactElement }>
    expect(without.type).toBe(withPoller.type)
    expect(without.key).toBe(withPoller.key)
    expect(without.props.children.type).toBe(withPoller.props.children.type)
  })

  it('is the Thread region with an h4 and an id per entry, oldest first', () => {
    const html = render(page([handoff(1, { kind: 'create', fromStage: null, fromRole: null }), handoff(2), event(3, 'blocked', { body: 'Waiting' })]))
    expect(html).toContain('<section id="thread" class="ao-surface ao-threadsheet" aria-labelledby="thread-heading">')
    expect(html).toContain('<h3 id="thread-heading"')
    expect(html).toContain('3 entries')
    expect(html.match(/<h4 class="ao-entry-head">/g)).toHaveLength(3)
    for (const n of [1, 2, 3]) expect(html).toContain(`<li id="m${n}" class="ao-entry"`)
    expect(html.indexOf('id="m1"')).toBeLessThan(html.indexOf('id="m2"'))
    expect(html.indexOf('id="m2"')).toBeLessThan(html.indexOf('id="m3"'))
    expect(html).toContain('<span class="ao-entry-number">m2</span> Moved from Backlog to Refining')
    expect(html).toContain('Created in Refining')
    expect(html).toContain('Handoff from Product to Product')
    expect(html).toContain('version 2')
    expect(html).toContain('30 Nov 2026, 14:05 UTC')
  })

  it('shows the author with the word Person or Agent, and the glyph hidden from assistive technology', () => {
    const html = render(page([handoff(1, {}, { author: bot }), handoff(2)]))
    expect(html).toContain('<span class="sr-only">Agent </span><span dir="auto">Bot</span>')
    expect(html).toContain('<span class="sr-only">Person </span><span dir="auto">Ana</span>')
    expect(html).toContain('class="ao-actor" data-kind="agent" aria-hidden="true"')
  })

  it('puts only the texts a handoff has in its dl, in order, and none when it has none', () => {
    const html = render(page([handoff(1, { note: 'Sum', nextStep: 'Next' }), handoff(2)]))
    const [first, second] = html.split('<li id="m2"') as [string, string]
    expect(first).toContain('<dt>Summary</dt>')
    expect(first).toContain('<dt>Next step</dt>')
    expect(first).not.toContain('What was verified')
    expect(first.indexOf('Summary')).toBeLessThan(first.indexOf('Next step'))
    expect(second).not.toContain('<dl')
  })

  it('labels the summary of a send-back Reason', () => {
    const html = render(page([handoff(1, { kind: 'send_back', note: 'Too vague' })]))
    expect(html).toContain('<dt>Reason</dt>')
    expect(html).not.toContain('<dt>Summary</dt>')
    expect(html).toContain('Sent back from Backlog to Refining')
  })

  it('draws the texts as Markdown, with a heading at h5, and never as HTML', () => {
    const html = render(page([handoff(1, { note: '# Big\n\n**bold** <script>alert(1)</script>', verified: '| a | b |\n|---|---|\n| 1 | 2 |' })]))
    expect(html).toContain('<h5')
    expect(html).not.toContain('<h3 id="big"')
    expect(html).toContain('<strong>bold</strong>')
    expect(html).not.toContain('<script>')
    expect(html).toContain('&lt;script&gt;')
    expect(html).toContain('<table')
  })

  it('keeps a block reason plain text', () => {
    const html = render(page([event(1, 'blocked', { body: 'Waiting for **the** vendor' })]))
    expect(html).toContain('Waiting for **the** vendor')
    expect(html).not.toContain('<strong>the</strong>')
    expect(html).not.toContain('class="ao-md"')
    expect(html).toContain('<p dir="auto" class="ao-prose">')
  })

  it('names each event and shows nothing else for the others', () => {
    const html = render(page([event(1, 'blocked', { body: 'R' }), event(2, 'unblocked'), event(3, 'archived'), event(4, 'restored'), event(5, 'card_changed')]))
    for (const heading of ['Blocked', 'Unblocked', 'Archived', 'Restored', 'Card changed (version 5)']) expect(html).toContain(`</span> ${heading}</h4>`)
    expect(html.match(/class="ao-prose"/g)).toHaveLength(1)
  })

  it('keeps the heading and the roles of a removed handoff, and drops its texts', () => {
    const removed = { at, by: { ...ana, displayName: 'Owen' } }
    const html = render(page([handoff(1, { note: 'Secret' }, { removed })]))
    expect(html).toContain('Moved from Backlog to Refining')
    expect(html).toContain('Handoff from Product to Product')
    expect(html).toContain('Text removed by <span dir="auto">Owen</span> on')
    expect(html).not.toContain('<dl')
    expect(html).not.toContain('Secret')
  })

  it('shows a removed comment as the removed line and no body', () => {
    const html = render(page([entry(1, { kind: 'comment', removed: { at, by: ana } })]))
    expect(html).toContain('class="ao-entry-removed"')
    expect(html).toContain('Text removed by')
    expect(html).not.toContain('class="ao-md"')
  })

  it('draws the message kinds as a plain heading and their text as Markdown', () => {
    const html = render(
      page([
        entry(1, { kind: 'comment', body: 'A **comment**' }),
        entry(2, { kind: 'question', body: 'A question?' }),
        entry(3, { kind: 'answer', body: 'An answer' }),
        entry(4, { kind: 'decision', body: 'A decision' }),
      ]),
    )
    for (const h of ['Comment', 'Question', 'Answer', 'Decision']) expect(html).toContain(`</span> ${h}</h4>`)
    expect(html).toContain('<strong>comment</strong>')
    expect(html).toContain('A question?')
  })

  it('says so when the thread is empty', () => {
    const html = render(page([]))
    expect(html).toContain('<p class="ao-empty-box">Nothing in this thread yet.</p>')
    expect(html).toContain('0 entries')
    expect(html).not.toContain('<ol')
  })

  it('has the earlier link only when there are earlier entries, to the first one shown', () => {
    expect(render(page([handoff(6)]))).not.toContain('Show earlier entries')
    const html = render(page([handoff(6), handoff(7)], { hasEarlier: true }))
    expect(html).toContain('href="/projects/p/cards/3?before=6#thread"')
    expect(html).toContain('Show earlier entries')
    expect(html.indexOf('Show earlier entries')).toBeLessThan(html.indexOf('<ol'))
  })

  it('has the latest link only on an earlier page, below the list, and says which entries it shows', () => {
    expect(render(page([handoff(1)]))).not.toContain('Show the latest entries')
    const html = render(page([handoff(1), handoff(2)], { lastNumber: 9 }), 3)
    expect(html).toContain('href="/projects/p/cards/3#thread"')
    expect(html).toContain('Show the latest entries')
    expect(html.indexOf('Show the latest entries')).toBeGreaterThan(html.indexOf('</ol>'))
    expect(html).toContain('Showing m1 to m2 of 9 entries')
  })

  it('treats a before beyond the last entry as the latest page', () => {
    const entries = [handoff(11), handoff(12)]
    for (const beyond of [13, 999999]) {
      const html = render(page(entries), beyond)
      expect(html, String(beyond)).not.toContain('Show the latest entries')
      expect(html).not.toContain('Showing m')
      expect(html).toContain('12 entries')
    }
    // The last entry itself is still an earlier page: entries before m12.
    expect(render(page([handoff(11)], { lastNumber: 12 }), 12)).toContain('Show the latest entries')
  })

  it('does not claim the thread is empty on an earlier page with nothing before it', () => {
    const html = render(page([], { lastNumber: 4 }), 1)
    expect(html).toContain('No entries before m1.')
    expect(html).not.toContain('Nothing in this thread yet')
    expect(html).toContain('Show the latest entries')
  })

  it('gives no wrapper an overflow and no entry a tabindex (focusing one would draw the global outline around it)', () => {
    const html = render(page([handoff(1, { note: 'x' })]))
    expect(html).not.toContain('overflow')
    expect(html).not.toMatch(/tabindex/)
  })
})

// ---------------------------------------------------------------- writing

const bob = { id: 'u3', displayName: 'Bob', handle: 'bob', kind: 'human' as const }
const comment = (number: number, over: Partial<ThreadEntry> = {}) => entry(number, { kind: 'comment', body: `Comment ${number}`, ...over })
const question = (number: number, over: Partial<ThreadEntry> = {}) =>
  entry(number, { kind: 'question', body: `Question ${number}`, addressee: { kind: 'role', role: role('Approver') }, ...over })
const closed = (how: 'answered' | 'withdrawn', answerNumber: number | null = null) => ({ at, by: bob, how, answerNumber, optionPosition: null })
const answer = (number: number, over: Partial<ThreadEntry> = {}) => entry(number, { kind: 'answer', body: 'Yes', answersNumber: 5, ...over })
const removedBy = { at, by: ana }
const addressees = { roles: [{ id: 'r1', key: 'approver', name: 'Approver' }], people: [{ ...ana, you: true }, { ...bot, you: false }] }

type Over = {
  before?: number | null
  canWrite?: boolean
  canRemove?: boolean
  canPick?: boolean
  hasApproverRole?: boolean
  viewerId?: string | null
  withAddressees?: boolean
  note?: string | null
}
const renderFull = (p: ThreadPage, o: Over = {}) =>
  renderToStaticMarkup(
    <ThreadSection
      slug="p"
      cardNumber={3}
      page={p}
      before={o.before ?? null}
      canWrite={o.canWrite ?? false}
      canRemove={o.canRemove ?? false}
      canPick={o.canPick ?? false}
      hasApproverRole={o.hasApproverRole ?? false}
      viewerId={o.viewerId ?? null}
      addressees={o.withAddressees === false ? null : addressees}
      note={o.note ?? null}
    />,
  )
const entryHtml = (html: string, n: number) => html.split(`<li id="m${n}"`)[1]?.split('<li id="m')[0]?.split('</div></li></ol>')[0] ?? ''

describe('comments, questions, answers and tags', () => {
  it('draws a comment with its Markdown text, its tags and a heading', () => {
    const html = renderFull(page([comment(7, { body: 'See **this**', tags: { users: [ana], roles: [role('QA')] } })]))
    expect(html).toContain('<span class="ao-entry-number">m7</span> Comment')
    expect(html).toContain('<strong>this</strong>')
    expect(html).toContain('<p dir="auto" class="ao-entry-tags">Tagged: Ana (@ana), QA (role)</p>')
  })

  it('draws no tags line for a comment that tags nobody', () => {
    expect(renderFull(page([comment(7)]))).not.toContain('ao-entry-tags')
  })

  it('draws an open question with its addressee and an Open badge, plus a Blocking badge with a word and a border when it blocks', () => {
    const html = renderFull(page([question(5), question(6, { blocking: true, addressee: { kind: 'user', user: bob } })]))
    const m5 = entryHtml(html, 5)
    const m6 = entryHtml(html, 6)
    expect(m5).toContain('Question to <span dir="auto">Approver</span>')
    expect(m5).toContain('<span class="ao-badge ao-badge-stage">Open</span>')
    expect(m5).not.toContain('Blocking')
    expect(m6).toContain('Question to <span dir="auto">Bob</span>')
    expect(m6).toContain('<span class="ao-badge ao-badge-stage">Open</span><span class="ao-badge ao-badge-warn ao-badge-limit">Blocking</span>')
  })

  it('draws an answered question with a link to its answer on the same page, no Blocking badge, and the plain words Was blocking', () => {
    const html = renderFull(page([question(5, { blocking: true, closed: closed('answered', 6) }), answer(6)]))
    const m5 = entryHtml(html, 5)
    expect(m5).toContain('Answered in <a href="#m6" class="ao-link">m6</a> by <span dir="auto">Bob</span> on <time')
    expect(m5).toContain('Was blocking.')
    expect(m5).not.toContain('ao-badge')
    expect(m5).not.toContain('ao-entry-tools')
  })

  it('draws a withdrawn question, and an answer that links to its question', () => {
    const html = renderFull(page([question(5, { closed: closed('withdrawn') }), answer(6, { answersNumber: 5 })]))
    expect(entryHtml(html, 5)).toContain('Withdrawn by <span dir="auto">Bob</span> on <time')
    expect(entryHtml(html, 5)).not.toContain('Was blocking')
    expect(entryHtml(html, 6)).toContain('Answer to <a href="#m5" class="ao-link">m5</a>')
  })

  it('links an answer and its question across pages: the page that contains the entry', () => {
    const earlier = renderFull(page([answer(60, { answersNumber: 5 }), question(61, { closed: closed('answered', 4) })], { hasEarlier: true, lastNumber: 70 }), { before: 62 })
    expect(entryHtml(earlier, 60)).toContain('<a href="/projects/p/cards/3?before=6#m5" class="ao-link">m5</a>')
    expect(entryHtml(earlier, 61)).toContain('<a href="/projects/p/cards/3?before=5#m4" class="ao-link">m4</a>')
  })

  it('draws a removed open question as withdrawn and removed, without its text', () => {
    const html = renderFull(page([question(5, { body: null, removed: removedBy, closed: { at, by: ana, how: 'withdrawn', answerNumber: null, optionPosition: null } })]))
    const m5 = entryHtml(html, 5)
    expect(m5).toContain('Withdrawn by <span dir="auto">Ana</span>')
    expect(m5).toContain('Text removed by')
    expect(m5).not.toContain('Question 5')
  })

  it('keeps the removed line for a comment', () => {
    expect(renderFull(page([comment(7, { body: null, removed: removedBy })]))).toContain('Text removed by <span dir="auto">Ana</span>')
  })

  it('draws the decision kind with the fallback heading', () => {
    expect(renderFull(page([entry(2, { kind: 'decision', body: 'We chose X' })]))).toContain('<span class="ao-entry-number">m2</span> Decision')
  })

  it('never draws the text of a message as HTML', () => {
    const html = renderFull(page([comment(7, { body: '<script>alert(1)</script>' })]))
    expect(html).not.toContain('<script>')
  })
})

describe('the tools of an entry', () => {
  const toolNames = (html: string, n: number) => ['Answer', 'Withdraw', 'Remove text'].filter((t) => new RegExp(`<summary>${t}<span class="sr-only"> (of )?m${n}</span>`).test(entryHtml(html, n)))

  it('offers Answer and Withdraw on an open question to a writer, and Remove text to the owner', () => {
    const p = page([question(5, { blocking: true })])
    expect(toolNames(renderFull(p, { canWrite: true, canRemove: false }), 5)).toEqual(['Answer', 'Withdraw'])
    expect(toolNames(renderFull(p, { canWrite: true, canRemove: true }), 5)).toEqual(['Answer', 'Withdraw', 'Remove text'])
    expect(toolNames(renderFull(p, { canWrite: false, canRemove: false }), 5)).toEqual([])
    expect(toolNames(renderFull(p, { canWrite: false, canRemove: true }), 5)).toEqual(['Remove text'])
  })

  it('offers no Answer or Withdraw on a closed or removed question, only Remove text while it has text', () => {
    const answered = page([question(5, { closed: closed('answered', 6) }), answer(6), question(7, { closed: closed('withdrawn') }), question(8, { body: null, removed: removedBy, closed: closed('withdrawn') })])
    const html = renderFull(answered, { canWrite: true, canRemove: true })
    expect(toolNames(html, 5)).toEqual(['Remove text'])
    expect(toolNames(html, 6)).toEqual(['Remove text'])
    expect(toolNames(html, 7)).toEqual(['Remove text'])
    expect(toolNames(html, 8)).toEqual([])
  })

  it('offers Remove text on a comment and an answer, and on a handoff only when it has a text', () => {
    const html = renderFull(page([comment(1), handoff(2, { note: 'x' }), handoff(3), comment(4, { body: null, removed: removedBy })]), { canRemove: true })
    expect(toolNames(html, 1)).toEqual(['Remove text'])
    expect(toolNames(html, 2)).toEqual(['Remove text'])
    expect(toolNames(html, 3)).toEqual([])
    expect(toolNames(html, 4)).toEqual([])
    expect(entryHtml(html, 2)).toContain('All its handoff texts are removed.')
    expect(entryHtml(html, 1)).not.toContain('handoff texts')
  })

  it('says in the Remove text confirmation that an open question is withdrawn too, and what Withdraw does to a blocker', () => {
    const html = renderFull(page([question(5, { blocking: true })]), { canWrite: true, canRemove: true })
    expect(html).toContain('Remove the text of m5? The entry stays and says who removed its text and when. This cannot be undone. It also withdraws the question.')
    expect(html).toContain('Withdraw m5? It stays in the thread, marked withdrawn. It no longer stops moves forward.')
    expect(html).toContain('Yes, withdraw m5')
    expect(html).toContain('data-variant="destructive"')
    expect(html).toContain('Yes, remove the text of m5')
    expect(renderFull(page([question(5)]), { canWrite: true })).not.toContain('no longer stops moves forward')
  })

  it('offers Remove text on an archived card (the owner), and no Answer or Withdraw', () => {
    const html = renderFull(page([question(5), comment(6)], { archived: true }), { canWrite: false, canRemove: true })
    expect(toolNames(html, 5)).toEqual(['Remove text'])
    expect(toolNames(html, 6)).toEqual(['Remove text'])
  })

  it('has an Answer form with a labelled textarea and unique button names', () => {
    const html = renderFull(page([question(5), question(6)]), { canWrite: true })
    expect(html).toContain('Answer to m5')
    expect(html).toContain('Post answer<span class="sr-only"> to m5</span>')
    expect(html).toContain('Post answer<span class="sr-only"> to m6</span>')
    expect(html).toContain('(up to 10000 characters; Markdown works; tag with @handle or @Role)')
  })
})

describe('the writing box', () => {
  it('is at the end of the latest page for a writer: after the list, with the kind, the message, the addressee and the blocking flag', () => {
    const html = renderFull(page([comment(1)]), { canWrite: true })
    expect(html).toContain('class="ao-composer"')
    expect(html.indexOf('ao-thread')).toBeLessThan(html.indexOf('ao-composer'))
    expect(html).toContain('<h4 id=')
    expect(html).toContain('Write in the thread')
    expect(html).toContain('<legend>Kind</legend>')
    expect(html).toContain('<input type="radio" name="kind" checked="" value="comment"/>')
    expect(html).toContain('<input type="radio" name="kind" value="question"')
    expect(html).toContain('Message')
    expect(html).toContain('name="body"')
    expect(html).toContain('Question for')
    expect(html).toContain('name="blocking"')
    expect(html).toContain('Blocking: moves forward, Send for approval and Approve are refused until it is answered or withdrawn')
    expect(html).toContain('>Post</button>')
    expect(html).not.toContain('maxlength')
  })

  it('lists the addressees: roles and people, the asker marked, agents named', () => {
    const html = renderFull(page([comment(1)]), { canWrite: true })
    expect(html).toContain('<option value="" selected="">Choose who it is for</option>')
    expect(html).toContain('<optgroup label="Roles"><option value="role:r1">Approver</option></optgroup>')
    expect(html).toContain('<optgroup label="People and agents"><option value="user:u1">Ana (@ana) (you)</option><option value="user:u2">Bot (@bot), agent</option></optgroup>')
    expect(html.match(/selected=/g)).toHaveLength(1) // nobody is chosen for the person
  })

  it('is not there for a reader, on an earlier page, or when the card is archived; the archived card says so', () => {
    expect(renderFull(page([comment(1)]), { canWrite: false })).not.toContain('ao-composer')
    expect(renderFull(page([comment(1)]), { canWrite: false })).not.toContain('Write in the thread')
    expect(renderFull(page([comment(1)]), { canWrite: false })).not.toContain('archived')
    const archived = renderFull(page([comment(1)], { archived: true }), { canWrite: false })
    expect(archived).not.toContain('ao-composer')
    expect(archived).toContain('<p class="ao-empty-box">This card is archived, so nothing can be added to its thread.</p>')
  })

  it('is a link to the latest entries on an earlier page, for a writer only', () => {
    const earlier = page([comment(60)], { hasEarlier: true, lastNumber: 70 })
    const writer = renderFull(earlier, { before: 61, canWrite: true })
    expect(writer).not.toContain('ao-composer')
    expect(writer).toContain('<a class="ao-link ao-link-target" href="/projects/p/cards/3#thread">Write in the thread</a>')
    expect(renderFull(earlier, { before: 61, canWrite: false })).not.toContain('Write in the thread')
  })

  it('is not drawn when the addressees could not be read', () => {
    expect(renderFull(page([comment(1)]), { canWrite: true, withAddressees: false })).not.toContain('ao-composer')
  })
})

describe('the Posted sentence', () => {
  it('is one inline span with single spaces, so the callout does not space the link from its full stop', () => {
    const html = renderToStaticMarkup(<PostedSentence text="Posted as m5. Tagged @qa." entry={5} />)
    expect(html).toBe('<span>Posted as <a href="#m5" class="ao-link">m5</a>. Tagged @qa.</span>')
    const text = html.replace(/<[^>]+>/g, '')
    expect(text).toBe('Posted as m5. Tagged @qa.')
    expect(text).not.toMatch(/ {2}/)
  })
})

describe('the status note', () => {
  it('is a status with its own id, after the list, only when there is a note', () => {
    const html = renderFull(page([question(5, { closed: closed('answered', 6) }), answer(6)]), { canWrite: true, note: 'm5 is answered by m6.' })
    expect(html).toContain('<p id="thread-status" tabindex="-1" role="status" class="ao-callout ao-callout-info wrap-anywhere">m5 is answered by m6.</p>')
    expect(html.indexOf('ao-thread')).toBeLessThan(html.indexOf('thread-status'))
    expect(html.indexOf('thread-status')).toBeLessThan(html.indexOf('ao-composer'))
    expect(renderFull(page([comment(1)]), { canWrite: true })).not.toContain('thread-status')
  })
})

// ---------------------------------------------------------------- Decisions

describe('Decisions in the thread', () => {
  const approver = role('Approver')
  const options = [
    { position: 1, label: 'Use a queue', tradeOff: 'Slower, but safe', recommended: true },
    { position: 2, label: 'Call directly <b>', tradeOff: 'Fast, but **coupled**', recommended: false },
    { position: 3, label: 'Cron job', tradeOff: 'Late', recommended: false },
  ]
  const decision = (number: number, over: Partial<ThreadEntry> = {}) =>
    entry(number, { kind: 'decision', body: 'Which way?\n\n# Big', addressee: { kind: 'role', role: approver }, blocking: true, decision: { options }, ...over })
  const picked = (n: number, position: number, over: Partial<ThreadEntry> = {}) =>
    decision(n, { closed: { at, by: bob, how: 'picked', answerNumber: null, optionPosition: position }, ...over })
  const toolNames = (html: string, n: number) => ['Withdraw', 'Remove text'].filter((t) => new RegExp(`<summary>${t}<span class="sr-only"> (of )?m${n}</span>`).test(entryHtml(html, n)))
  const open = renderFull(page([decision(9)]), { canWrite: true, canPick: true, canRemove: true, hasApproverRole: true })

  it('has the heading "Decision for Approver" and, open and blocking, the Open and Blocking badges', () => {
    const html = entryHtml(open, 9)
    expect(html).toContain('<span class="ao-entry-number">m9</span> Decision for <span dir="auto">Approver</span></h4>')
    expect(html).toContain('<span class="ao-badge ao-badge-stage">Open</span><span class="ao-badge ao-badge-warn ao-badge-limit">Blocking</span>')
  })

  it('shows the context as Markdown at h5 and the options as plain text, in order, with Recommended on one', () => {
    const html = entryHtml(open, 9)
    expect(html).toContain('<h5')
    expect(html).toContain('<ol class="ao-decision-options">')
    expect(html.match(/<li data-picked/g)).toBeNull()
    expect(html.indexOf('Option 1')).toBeLessThan(html.indexOf('Option 2'))
    expect(html).toContain('<strong dir="auto" class="ao-decision-label">Use a queue</strong><span class="ao-badge ao-badge-stage">Recommended</span>')
    expect(html.match(/Recommended<\/span>/g)).toHaveLength(1)
    // Plain text: neither the label nor the trade-off is parsed.
    expect(html).toContain('Call directly &lt;b&gt;')
    expect(html).toContain('Fast, but **coupled**')
    expect(html).not.toContain('<b>')
    expect(html).not.toContain('<strong>coupled')
    expect(html).not.toContain('Picked')
  })

  it('a picked Decision says who decided, when and which option, marks that option Picked, and says it was blocking', () => {
    const html = entryHtml(renderFull(page([picked(9, 2)])), 9)
    expect(html).toContain('Decided by <span dir="auto">Bob</span> on <time dateTime="2026-11-30T14:05:00.000Z">30 Nov 2026, 14:05 UTC</time>: option 2.')
    expect(html).toContain('<span>Was blocking.</span>')
    expect(html).not.toContain('>Open<')
    expect(html.match(/<li data-picked="true">/g)).toHaveLength(1)
    expect(html).toMatch(/<li data-picked="true"><p class="ao-decision-line"><span class="ao-decision-pos">Option 2<\/span>.*?<span class="ao-badge ao-badge-success">Picked<\/span>/)
    expect(html.match(/ao-badge-success">Picked/g)).toHaveLength(1)
  })

  it('a withdrawn Decision says so, and keeps its options without a Picked mark', () => {
    const html = entryHtml(renderFull(page([decision(9, { closed: { at, by: bob, how: 'withdrawn', answerNumber: null, optionPosition: null } })])), 9)
    expect(html).toContain('Withdrawn by <span dir="auto">Bob</span> on')
    expect(html).toContain('Was blocking.')
    expect(html).toContain('ao-decision-options')
    expect(html).not.toContain('Picked')
    expect(html).not.toContain('Decided')
  })

  it('a removed Decision has the state line and the removed line, and no options and no context', () => {
    const gone = decision(9, {
      body: null,
      removed: removedBy,
      closed: { at, by: ana, how: 'withdrawn', answerNumber: null, optionPosition: null },
      decision: { options: options.map((o) => ({ ...o, label: null, tradeOff: null })) },
    })
    const html = entryHtml(renderFull(page([gone]), { canWrite: true, canPick: true, canRemove: true, hasApproverRole: true }), 9)
    expect(html).toContain('Withdrawn by')
    expect(html).toContain('Text removed by <span dir="auto">Ana</span>')
    expect(html).not.toContain('ao-decision-options')
    expect(html).not.toContain('Option 1')
    expect(html).not.toContain('Which way')
    expect(html).not.toContain('Pick an option')
    expect(toolNames(html, 9)).toEqual([])
  })

  it('offers the pick form to whoever canPick: a group named for the Decision, radios with none chosen, and a button named for it', () => {
    const html = entryHtml(open, 9)
    expect(html).toContain('<legend>Pick an option for m9</legend>')
    expect(html.match(/<input type="radio" class="ao-radio" name="option"/g)).toHaveLength(3)
    expect(html).not.toContain('checked=""')
    expect(html).toContain('Pick option<span class="sr-only"> for m9</span>')
    expect(html).not.toContain('Picking an option needs the Approver role')
  })

  it('offers no pick form without canPick: a writer is told why, a reader is told nothing', () => {
    const writer = entryHtml(renderFull(page([decision(9)]), { canWrite: true, canPick: false }), 9)
    expect(writer).not.toContain('Pick an option for')
    expect(writer).toContain('Picking an option needs the Approver role in this project.')
    const reader = entryHtml(renderFull(page([decision(9)]), {}), 9)
    expect(reader).not.toContain('Pick an option for')
    expect(reader).not.toContain('needs the Approver role')
  })

  it('offers no pick form on a closed Decision', () => {
    const html = renderFull(page([picked(9, 1), decision(10, { closed: { at, by: bob, how: 'withdrawn', answerNumber: null, optionPosition: null } })]), { canWrite: true, canPick: true, canRemove: true })
    expect(html).not.toContain('Pick an option for')
    expect(html).not.toContain('Picking an option needs')
  })

  it('offers Withdraw to the owner and to the asker, and nobody else; and Remove text to the owner with the Decision sentence', () => {
    const mine = page([decision(9, { author: ana })])
    expect(toolNames(renderFull(mine, { canWrite: true, canPick: true, viewerId: 'u1' }), 9)).toEqual(['Withdraw'])
    expect(toolNames(renderFull(mine, { canWrite: true, canPick: true, viewerId: 'someone-else' }), 9)).toEqual([])
    expect(toolNames(renderFull(mine, { canWrite: true, canPick: true, canRemove: true, viewerId: 'someone-else' }), 9)).toEqual(['Withdraw', 'Remove text'])
    expect(toolNames(renderFull(mine, { canWrite: false, viewerId: null }), 9)).toEqual([])
    const html = entryHtml(renderFull(mine, { canWrite: true, canRemove: true }), 9)
    expect(html).toContain('It also withdraws the Decision.')
    expect(html).toContain('No option is picked.')
  })

  it('offers no Withdraw on an archived card', () => {
    const html = renderFull(page([decision(9, { author: ana })], { archived: true }), { canWrite: false, canRemove: true, viewerId: 'u1' })
    expect(toolNames(html, 9)).toEqual(['Remove text'])
  })

  it('a pick form on a question is never drawn', () => {
    const html = renderFull(page([question(5)]), { canWrite: true, canPick: true })
    expect(html).not.toContain('Pick an option for')
  })
})

describe('the form that asks for a Decision', () => {
  const form = (o: Over = {}) => renderFull(page([comment(1)]), { canWrite: true, hasApproverRole: true, ...o })

  it('is a quiet disclosure after the writing box, with the context, four option rows, the radios and the blocking flag', () => {
    const html = form()
    expect(html.indexOf('class="ao-composer"')).toBeLessThan(html.indexOf('Ask for a Decision'))
    expect(html).toContain('<summary>Ask for a Decision</summary>')
    expect(html).not.toMatch(/<details open/)
    expect(html).toContain('(up to 2000 characters; Markdown works)')
    expect(html).toContain('<legend>Options (2 to 4)</legend>')
    for (const n of [1, 2, 3, 4]) {
      expect(html).toContain(`Option ${n}`)
      expect(html).toContain(`Trade-off of option ${n}`)
      expect(html).toContain(`name="option${n}"`)
      expect(html).toContain(`name="option${n}TradeOff"`)
      expect(html).toContain(`<input type="radio" class="ao-radio" name="recommended" value="${n}"`)
    }
    expect(html).toContain('(one line, up to 200)')
    expect(html).toContain('(one line, up to 300)')
    expect(html).not.toContain('<input type="radio" class="ao-radio" name="recommended" checked')
    expect(html).toContain('Blocking: moves forward, Send for approval and Approve are refused until an option is picked or the Decision is withdrawn')
    expect(html).toContain('>Ask for a Decision</button>')
  })

  it('says why there is no form when the project has no Approver role', () => {
    const html = form({ hasApproverRole: false })
    expect(html).not.toContain('Ask for a Decision')
    expect(html).toContain("This project has no Approver role, so a Decision can&#x27;t be asked.")
  })

  it('is not there for a reader, on an earlier page or on an archived card', () => {
    expect(form({ canWrite: false })).not.toContain('Ask for a Decision')
    expect(form({ canWrite: false })).not.toContain('Approver role, so')
    expect(form({ before: 1 })).not.toContain('Ask for a Decision')
    expect(renderFull(page([comment(1)], { archived: true }), { canWrite: false, hasApproverRole: true })).not.toContain('Ask for a Decision')
  })
})
