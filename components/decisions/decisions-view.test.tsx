import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { OpenDecision } from '@/lib/threads/data'
import { DecisionsView } from './decisions-view'

const at = new Date('2026-12-01T09:30:00Z')
const ana = { id: 'u1', displayName: 'Ana', handle: 'ana', kind: 'human' as const }
const bot = { id: 'u2', displayName: 'Bot', handle: 'bot', kind: 'agent' as const }

const item = (over: Partial<OpenDecision> = {}): OpenDecision => ({
  project: { slug: 'alpha', name: 'Alpha' },
  card: { number: 12, title: 'Send the digest' },
  entry: 9,
  context: 'Which way should we go?\n\n# A heading\n\nSecond paragraph with **bold**.',
  blocking: true,
  askedBy: ana,
  at,
  options: [
    { position: 1, label: 'Use a queue', tradeOff: 'Slower, but safe', recommended: true },
    { position: 2, label: 'Call directly', tradeOff: 'Fast, but coupled', recommended: false },
  ],
  canPick: true,
  ...over,
})

const render = (items: OpenDecision[], over: { hasMore?: boolean; note?: string | null } = {}) =>
  renderToStaticMarkup(<DecisionsView items={items} hasMore={over.hasMore ?? false} note={over.note ?? null} />)

describe('the Decisions page', () => {
  it('has the h1, the intro, and one item per Decision with an h2 that links to the entry', () => {
    const html = render([item(), item({ entry: 3, card: { number: 4, title: 'Other' } })])
    expect(html).toContain('<h1 class="text-2xl font-semibold tracking-tight">Decisions</h1>')
    expect(html).toContain('Open Decisions in every project you can see, oldest first.')
    expect(html.match(/<h2 /g)).toHaveLength(2)
    expect(html).toContain('<ol class="ao-decisions">')
    expect(html).toContain('href="/projects/alpha/cards/12?before=10#m9"')
    expect(html).toContain('m9</span> on <span class="ao-entry-number">#12</span> <span dir="auto">Send the digest</span>, <span dir="auto">Alpha</span>')
    // Oldest first is the order given.
    expect(html.indexOf('Send the digest')).toBeLessThan(html.indexOf('>Other<'))
  })

  it('names the project in each heading, so two projects never give the same one', () => {
    const html = render([item(), item({ project: { slug: 'beta', name: 'Beta <i>' } })])
    const headings = [...html.matchAll(/<h2[^>]*>(.*?)<\/h2>/g)].map((m) => m[1]!.replace(/<[^>]+>/g, '').replace(/&lt;i&gt;/g, '<i>'))
    expect(headings).toEqual(['m9 on #12 Send the digest, Alpha', 'm9 on #12 Send the digest, Beta <i>'])
    expect(new Set(headings).size).toBe(2)
  })

  it('shows the project, who asked (with the word Agent for an agent), when, and Blocking', () => {
    const html = render([item(), item({ entry: 3, blocking: false, askedBy: bot })])
    const [first, second] = html.split('data-decision="alpha/12/3"') as [string, string]
    expect(first).toContain('<span dir="auto">Alpha</span>')
    expect(first).toContain('<span dir="auto">Ana</span>')
    expect(first).toContain('1 Dec 2026, 09:30 UTC')
    expect(first).toContain('ao-badge ao-badge-warn ao-badge-limit">Blocking')
    expect(second).toContain('<span class="sr-only">Asked by agent </span><span dir="auto">Bot</span>')
    expect(second).not.toContain('Blocking')
  })

  it('shows the whole context as Markdown with its headings below the h2, and the options with their trade-offs and Recommended', () => {
    const html = render([item()])
    expect(html).toContain('Second paragraph with <strong>bold</strong>.')
    expect(html).toContain('<h3')
    expect(html).not.toContain('<h2 id=')
    expect(html).toContain('Use a queue')
    expect(html).toContain('Slower, but safe')
    expect(html).toContain('Fast, but coupled')
    expect(html.match(/Recommended<\/span>/g)).toHaveLength(1)
    expect(html).not.toContain('line-clamp')
  })

  it('offers the pick form to whoever canPick, named for the Decision and the card, so the names are unique on the page', () => {
    const html = render([item(), item({ entry: 3, card: { number: 4, title: 'Other' } })])
    expect(html).toContain('<legend>Pick an option for m9 on #12 in Alpha</legend>')
    expect(html).toContain('<legend>Pick an option for m3 on #4 in Alpha</legend>')
    expect(html).toContain('Pick option<span class="sr-only"> for m9 on #12 in Alpha</span>')
    expect(html).not.toContain('checked=""')
  })

  it('says why there is no form to a reader, and shows the items', () => {
    const html = render([item({ canPick: false })])
    expect(html).not.toContain('Pick an option for')
    expect(html).not.toContain('<form')
    expect(html).toContain('Only a person with the Approver role in <span dir="auto">Alpha</span> can pick an option.')
    expect(html).toContain('Use a queue')
  })

  it('has the empty state and no list when there is nothing open', () => {
    const html = render([])
    expect(html).toContain('<p class="ao-empty-box">No open Decisions.</p>')
    // The page's own container is `ao-decisions-page` (task A9b); the list class is what must be absent.
    expect(html).not.toContain('class="ao-decisions"')
  })

  it('has the page container the poller looks inside, and no poller without `live`', () => {
    const html = render([item()])
    expect(html).toContain('class="ao-decisions-page ')
    expect(html).not.toContain('data-live-region')
  })

  it('with live null (the stamp could not be read) has no poller and says live updates stopped, in the poller\'s place', () => {
    const html = renderToStaticMarkup(<DecisionsView items={[item()]} hasMore={false} live={null} />)
    expect(html).toContain('<p class="ao-live ao-live-stopped">Live updates stopped. Reload the page to see changes.</p>')
    expect(html).not.toContain('data-live-region')
    expect(html).not.toContain('<noscript>')
  })

  it('says it shows the oldest 200 only when there are more', () => {
    expect(render([item()], { hasMore: true })).toContain('Showing the oldest 200. Pick some to see the rest.')
    expect(render([item()])).not.toContain('Showing the oldest')
  })

  it('has a status with its own id only when there is a note, and never two statuses', () => {
    const html = render([item()], { note: 'm9 on #12 is decided: option 2.' })
    expect(html).toContain('id="decisions-status"')
    expect(html).toContain('role="status"')
    expect(html).toContain('m9 on #12 is decided: option 2.')
    expect(html.match(/role="status"/g)).toHaveLength(1)
    expect(render([item()])).not.toContain('role="status"')
    expect(render([item()])).not.toContain('decisions-status')
  })

  it('gives no wrapper an overflow and nothing a tabindex', () => {
    const html = render([item()])
    expect(html).not.toContain('overflow')
    expect(html).not.toMatch(/tabindex/)
  })

  it('draws a label and a context as text, never HTML', () => {
    const html = render([item({ context: 'x <script>alert(1)</script>', options: [{ position: 1, label: '<img src=x>', tradeOff: '<b>t</b>', recommended: true }, { position: 2, label: 'B', tradeOff: 'b', recommended: false }] })])
    expect(html).not.toContain('<script>alert')
    expect(html).not.toContain('<img')
    expect(html).not.toContain('<b>t')
    expect(html).toContain('&lt;img src=x&gt;')
  })
})
