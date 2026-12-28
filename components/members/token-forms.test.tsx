import { randomBytes } from 'node:crypto'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import type { TokenRowInfo } from '@/lib/agent-tokens/view'

// A server render of the Tokens panel with the actions stubbed. What a page without JavaScript would be sent is what a
// server render is, so these tests are also about that page. The initial state of the create form is swapped for the
// answer to a create that worked, to see what is rendered while a token is shown.
const initial = vi.hoisted(() => ({ create: { values: { label: '' }, fields: {} } as Record<string, unknown> }))
vi.mock('@/lib/agent-tokens/actions', () => {
  const stub = async () => ({ values: { label: '' }, fields: {} })
  return { createTokenAction: stub, revokeTokenAction: stub }
})
vi.mock('@/lib/agent-tokens/form-state', () => ({
  get emptyCreateState() {
    return initial.create
  },
  emptyRevokeState: { fields: {} },
}))

const { AgentTokens } = await import('./token-forms')

const row = (n: number, extra: Partial<TokenRowInfo> = {}): TokenRowInfo => ({
  tokenId: `id-${n}`,
  label: `label ${n}`,
  prefix: `aoa_Pre${n}Pre${n}`.slice(0, 12),
  created: '10 Dec 2026, 14:03 UTC',
  lastUsed: null,
  expired: false,
  ...extra,
})

const render = (props: { disabled?: boolean; tokens?: TokenRowInfo[] } = {}) =>
  renderToStaticMarkup(
    createElement(AgentTokens, { slug: 'p', memberId: 'm1', name: 'Robo', disabled: false, tokens: [], max: 2, ...props }),
  )

describe('the Tokens panel (server render)', () => {
  it('shows the count, the list, a Revoke confirmation per token and the create form', () => {
    const html = render({ tokens: [row(1), row(2, { lastUsed: '11 Dec 2026, 09:00 UTC', expired: true })] })
    expect(html).toContain('<summary>Tokens')
    expect(html).toContain('2 of 2 active.')
    expect(html).toContain('label 1')
    expect(html).toContain('Never used')
    expect(html).toContain('Last used 11 Dec 2026, 09:00 UTC')
    expect(html).toContain('Expired')
    expect((html.match(/Confirm revoke/g) ?? []).length).toBe(2)
    expect(html).toMatch(/<button value="id-1"[^>]*name="tokenId"/)
    expect(html).toMatch(/<button value="id-2"[^>]*name="tokenId"/)
    // One revoke form for the agent, not one per token.
    expect(html.split('<form').length - 1).toBe(1)
    expect(html).toContain('This cannot be undone.')
  })

  it('with room left, offers the create form with the label field', () => {
    const html = render({ tokens: [row(1)] })
    expect(html).toContain('1 of 2 active.')
    expect(html).toContain('Create token')
    expect(html).toContain('maxLength="100"')
    expect(html).toContain('Where the token will be kept')
    expect(html.split('<form').length - 1).toBe(2)
  })

  it('an empty list says so', () => {
    const html = render()
    expect(html).toContain('0 of 2 active.')
    expect(html).toContain('No active tokens.')
  })

  it('at the limit a sentence replaces the create form; the list and Revoke stay', () => {
    const html = render({ tokens: [row(1), row(2)] })
    expect(html).toContain('This agent has two active tokens, the most allowed. Revoke one to create another.')
    expect(html).not.toContain('Create token')
    expect(html).toContain('Confirm revoke')
  })

  it('a disabled agent gets the disabled sentence instead of the form, and can still revoke', () => {
    const html = render({ disabled: true, tokens: [row(1)] })
    expect(html).toContain('This agent is disabled, so it cannot get a new token. Disabling revoked its tokens, and enabling it does not bring them back. Enable it, then create a new one.')
    expect(html).not.toContain('Create token')
    expect(html).toContain('Confirm revoke')
  })

  it('names the member in every control', () => {
    const html = render({ tokens: [row(1)] })
    expect(html).toMatch(/<summary>Tokens<span class="sr-only"[^>]*> for Robo<\/span>/)
    expect(html).toContain('Create token<span class="sr-only" dir="auto"> for Robo</span>')
    expect(html).toContain('Confirm revoke<span class="sr-only" dir="auto"> aoa_Pre1Pre1… (label 1)</span>')
  })
})

describe('while a token is shown', () => {
  const token = `aoa_${randomBytes(32).toString('base64url')}`
  const shown = () => {
    initial.create = {
      values: { label: '' },
      fields: {},
      saved: 'Created the token aoa_xxxxxxxx… (bot box). Copy it now: it is shown only this once.',
      created: { token, prefix: token.slice(0, 12), label: 'bot box' },
    }
    try {
      return render({ tokens: [row(1)] })
    } finally {
      initial.create = { values: { label: '' }, fields: {} }
    }
  }

  it('does not render the create form, whose state would carry the token back to the server', () => {
    const html = shown()
    expect(html).not.toContain('name="label"')
    expect(html).not.toContain('Create token')
    expect(html).toContain('Copy the new token below, then choose Done to create another.')
    // Only the revoke form is left.
    expect(html.split('<form').length - 1).toBe(1)
  })

  it('shows the token once, as text of one code element, and in no attribute, field or hidden input', () => {
    const html = shown()
    expect(html.split(token).length - 1).toBe(1)
    expect(html).toContain(`<code class="ao-secret" translate="no">${token}</code>`)
    expect(html).not.toContain('type="hidden"')
    expect(html).not.toMatch(/(value|title|aria-label|data-[a-z-]+)="[^"]*aoa_[A-Za-z0-9_-]{43}/)
  })

  it('has no Copy button in the server markup (it needs JavaScript), but a Done link that is a plain page address', () => {
    const html = shown()
    expect(html).not.toContain('Copy token')
    expect(html).toContain('href="/projects/p/members"')
    expect(html).toContain('Done<span class="sr-only" dir="auto"> – hide the token for Robo</span>')
  })

  it('says it is shown only once', () => {
    expect(shown()).toContain('Copy it now: it is shown only this once.')
  })
})
