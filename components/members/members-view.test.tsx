import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import type { TokenRowInfo } from '@/lib/agent-tokens/view'
import type { AddableUser, Member, RoleRef } from '@/lib/members/data'

// The actions are not run here; stubbing them keeps the server-only code out of this test.
vi.mock('@/lib/members/actions', () => {
  const stub = async () => ({ values: {}, fields: {} })
  return { addAgentAction: stub, addExistingAction: stub, setRolesAction: stub, disableAgentAction: stub, enableAgentAction: stub }
})

vi.mock('@/lib/agent-tokens/actions', () => {
  const stub = async () => ({ values: { label: '' }, fields: {} })
  return { createTokenAction: stub, revokeTokenAction: stub }
})

const { MembersView } = await import('./members-view')

const dev: RoleRef = { id: '11111111-1111-4111-8111-111111111111', key: 'developer', name: 'Developer', position: 1 }
const members: Member[] = [
  {
    memberId: '22222222-2222-4222-8222-222222222222',
    userId: '33333333-3333-4333-8333-333333333333',
    displayName: 'Robo',
    handle: 'robo',
    kind: 'agent',
    agentKind: 'grok',
    disabled: true,
    roles: [{ ...dev, archived: false }, { ...dev, id: '44444444-4444-4444-8444-444444444444', key: 'old', name: 'Old role', archived: true }],
  },
]
const addable: AddableUser[] = [{ userId: '55555555-5555-4555-8555-555555555555', displayName: 'Other', handle: 'other', agentKind: null }]

const person: Member = {
  memberId: '66666666-6666-4666-8666-666666666666',
  userId: '77777777-7777-4777-8777-777777777777',
  displayName: 'Pat',
  handle: 'pat',
  kind: 'human',
  agentKind: null,
  disabled: false,
  roles: [{ ...dev, archived: false }],
}
const token: TokenRowInfo = {
  tokenId: '88888888-8888-4888-8888-888888888888',
  label: 'bot box',
  prefix: 'aoa_AbCdEfGh',
  created: '10 Dec 2026, 14:03 UTC',
  lastUsed: null,
  expired: false,
}
const tokens = { [members[0]!.memberId]: [token], [person.memberId]: [token] }

const render = (canManage: boolean) =>
  renderToStaticMarkup(createElement(MembersView, { slug: 'p', members, roles: [dev], addable, canManage }))

describe('MembersView', () => {
  it('the owner\'s Enable form of a disabled agent says that old tokens stay revoked, in one short sentence (decision 56)', () => {
    const html = render(true)
    expect(html).toContain('Enabling applies in every project. Its old tokens stay revoked.')
    expect(html).not.toContain('Enabling applies in every project the agent belongs to')
    expect(render(false)).not.toContain('Its old tokens stay revoked')
  })

  it('shows members, the Disabled mark and archived roles to everyone', () => {
    for (const canManage of [true, false]) {
      const html = render(canManage)
      expect(html).toContain('Robo')
      expect(html).toContain('@robo')
      expect(html).toContain('Agent (grok)')
      expect(html).toContain('Disabled')
      expect(html).toContain('Old role')
      expect(html).toContain('archived, cannot be edited')
    }
  })

  it('renders no form and no control at all when canManage is false', () => {
    const html = render(false)
    expect(html).not.toContain('<form')
    expect(html).not.toContain('<button')
    expect(html).not.toContain('<input')
    expect(html).not.toContain('<select')
    expect(html).not.toContain('<summary')
    expect(html).not.toContain('Add an agent')
    expect(html).not.toContain('every project')
  })

  it('renders the controls when canManage is true', () => {
    const html = render(true)
    expect(html).toContain('Add an agent')
    expect(html).toContain('Add an existing agent')
    expect(html).toContain('Change roles')
    expect(html).toContain('Enable')
  })

  it('hides "add existing" when nobody can be added', () => {
    const html = renderToStaticMarkup(createElement(MembersView, { slug: 'p', members, roles: [dev], addable: [], canManage: true }))
    expect(html).not.toContain('Add an existing agent')
  })

  it('gives an agent row a Tokens panel and a person row none, for the owner', () => {
    const html = renderToStaticMarkup(createElement(MembersView, { slug: 'p', members: [...members, person], roles: [dev], addable, canManage: true, tokens }))
    const [agentRow, personRow] = html.split('<li ').slice(1)
    expect(agentRow).toContain('<summary>Tokens')
    expect(agentRow).toContain('aoa_AbCdEfGh')
    expect(agentRow).toContain('1 of 2 active.')
    expect(personRow).not.toContain('Tokens')
    expect(personRow).not.toContain('aoa_AbCdEfGh')
  })

  it('shows no token text at all to anyone who cannot manage, even if tokens were passed', () => {
    const html = renderToStaticMarkup(createElement(MembersView, { slug: 'p', members: [...members, person], roles: [dev], addable, canManage: false, tokens }))
    for (const text of ['Tokens', 'aoa_', 'bot box', 'active.', 'Revoke', 'Create token']) expect(html).not.toContain(text)
  })
})
