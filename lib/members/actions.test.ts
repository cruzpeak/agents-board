import { beforeEach, describe, expect, it, vi } from 'vitest'

// The commands are mocked: these tests are about what each action does with the command's answer.
const commands = vi.hoisted(() => ({
  submitAddAgent: vi.fn(),
  submitAddExistingUser: vi.fn(),
  submitSetMemberRoles: vi.fn(),
  submitDisableUser: vi.fn(),
  submitEnableUser: vi.fn(),
}))
vi.mock('./commands', () => commands)
const revalidatePath = vi.hoisted(() => vi.fn())
vi.mock('next/cache', () => ({ revalidatePath }))
vi.mock('next/navigation', () => ({
  notFound: () => {
    throw new Error('NEXT_NOT_FOUND')
  },
  unstable_rethrow: () => {},
}))
vi.mock('@/lib/projects/loaders', () => ({ loadProjects: async () => [{ slug: 'alpha', name: 'Alpha Project' }] }))
vi.mock('@/lib/db/connection', () => ({ describeDbError: () => 'redacted', secretsFromUrl: () => [] }))
vi.mock('@/lib/env', () => ({ peekDatabaseUrl: () => undefined }))

const { addAgentAction, addExistingAction, disableAgentAction, enableAgentAction, setRolesAction } = await import('./actions')

const none = { values: { displayName: '', handle: '', agentKind: '', userId: '', roleIds: [] }, fields: {} }
const form = (entries: Record<string, string | string[]> = {}) => {
  const fd = new FormData()
  for (const [k, v] of Object.entries(entries)) for (const x of Array.isArray(v) ? v : [v]) fd.append(k, x)
  return fd
}
const refusal = (reason: string, extra: object = {}) => ({ ok: false, reason, ...extra })

beforeEach(() => {
  vi.clearAllMocks()
})

describe('every action', () => {
  const cases = [
    ['addAgentAction', () => addAgentAction('p', none, form({ roleIds: ['r1', 'r2'] })), 'submitAddAgent', { ok: true, value: { handle: 'bot' } }],
    ['addExistingAction', () => addExistingAction('p', none, form({ userId: 'u1', roleIds: 'r1' })), 'submitAddExistingUser', { ok: true, value: {} }],
    ['setRolesAction', () => setRolesAction('p', 'm1', none, form({ roleIds: 'r1' })), 'submitSetMemberRoles', { ok: true, value: {} }],
    ['disableAgentAction', () => disableAgentAction('u1', none, form()), 'submitDisableUser', { ok: true, value: {} }],
    ['enableAgentAction', () => enableAgentAction('u1', none, form()), 'submitEnableUser', { ok: true, value: {} }],
  ] as const

  for (const [name, run, command, success] of cases) {
    it(`${name}: calls only ${command}, revalidates on success, and never on a refusal`, async () => {
      commands[command].mockResolvedValue(success)
      const state = await run()
      expect(state.form).toBeUndefined()
      expect(state.saved).toBeTruthy()
      expect(revalidatePath).toHaveBeenCalledTimes(1)
      expect(revalidatePath).toHaveBeenCalledWith('/projects/[slug]', 'layout')
      for (const other of Object.keys(commands) as (keyof typeof commands)[]) {
        expect(commands[other]).toHaveBeenCalledTimes(other === command ? 1 : 0)
      }

      revalidatePath.mockClear()
      commands[command].mockResolvedValue(refusal('forbidden'))
      const refused = await run()
      expect(refused.saved).toBeUndefined()
      expect(refused.form).toBe('Only the owner can do this.')
      expect(revalidatePath).not.toHaveBeenCalled()
    })
  }
})

describe('what each action passes on', () => {
  it('hands the command the form as it arrived, role ids as an array', async () => {
    commands.submitAddAgent.mockResolvedValue({ ok: true, value: { handle: 'bot' } })
    await addAgentAction('p', none, form({ displayName: 'Bot', handle: 'BOT', agentKind: 'grok', roleIds: ['a', 'b'] }))
    expect(commands.submitAddAgent).toHaveBeenCalledWith('p', { displayName: 'Bot', handle: 'BOT', agentKind: 'grok', roleIds: ['a', 'b'] })
    commands.submitAddExistingUser.mockResolvedValue({ ok: true, value: {} })
    await addExistingAction('p', none, form({ userId: 'u9', roleIds: ['a'] }))
    expect(commands.submitAddExistingUser).toHaveBeenCalledWith('p', 'u9', ['a'])
  })
})

describe('refusals of add-existing and enable (no browser can reach them: the screen never offers such a choice)', () => {
  it('addExistingAction shows already-member and user-disabled and keeps what was chosen', async () => {
    commands.submitAddExistingUser.mockResolvedValue(refusal('already-member'))
    const a = await addExistingAction('p', none, form({ userId: 'u1', roleIds: ['r1'] }))
    expect(a.form).toBe('That agent is already a member of this project.')
    expect(a.saved).toBeUndefined()
    expect(a.values).toMatchObject({ userId: 'u1', roleIds: ['r1'] })
    commands.submitAddExistingUser.mockResolvedValue(refusal('user-disabled'))
    expect((await addExistingAction('p', none, form({ userId: 'u1', roleIds: ['r1'] }))).form).toMatch(/disabled/)
    commands.submitAddExistingUser.mockResolvedValue(refusal('invalid', { fields: { roleIds: 'Choose at least one role' } }))
    expect((await addExistingAction('p', none, form({ userId: 'u1' }))).fields).toEqual({ roleIds: 'Choose at least one role' })
  })

  it('enableAgentAction shows not-an-agent and forbidden, never "Enabled."', async () => {
    commands.submitEnableUser.mockResolvedValue(refusal('not-an-agent'))
    const s = await enableAgentAction('u1', none, form())
    expect(s.form).toBe('Only agents can be disabled or enabled.')
    expect(s.saved).toBeUndefined()
    expect(revalidatePath).not.toHaveBeenCalled()
  })

  it('a not-found answer is the not-found page', async () => {
    commands.submitEnableUser.mockResolvedValue(refusal('not-found'))
    await expect(enableAgentAction('u1', none, form())).rejects.toThrow('NEXT_NOT_FOUND')
    commands.submitAddExistingUser.mockResolvedValue(refusal('not-found'))
    await expect(addExistingAction('p', none, form())).rejects.toThrow('NEXT_NOT_FOUND')
  })

  it('busy shows its own sentence (not the generic failure), keeps the form values and never says "Disabled." or "Enabled."', async () => {
    const sentence = 'The agent is in the middle of a write. Nothing was changed. Try again in a few seconds.'
    const values = { displayName: 'Kept', handle: 'kept', agentKind: 'grok', userId: '', roleIds: ['r1'] }
    commands.submitDisableUser.mockResolvedValue(refusal('busy'))
    const disabled = await disableAgentAction('u1', none, form({ displayName: 'Kept', handle: 'kept', agentKind: 'grok', roleIds: ['r1'] }))
    expect(disabled.form).toBe(sentence)
    expect(disabled.saved).toBeUndefined()
    expect(disabled.values).toEqual(values)
    expect(revalidatePath).not.toHaveBeenCalled()
    commands.submitEnableUser.mockResolvedValue(refusal('busy'))
    const enabled = await enableAgentAction('u1', none, form())
    expect(enabled.form).toBe(sentence)
    expect(enabled.saved).toBeUndefined()
  })

  it('last-approver names the project, and an unexpected error becomes a message', async () => {
    commands.submitDisableUser.mockResolvedValue(refusal('last-approver', { projects: ['alpha'] }))
    expect((await disableAgentAction('u1', none, form())).form).toContain('Alpha Project')
    commands.submitDisableUser.mockRejectedValue(new Error('boom'))
    vi.spyOn(console, 'error').mockImplementation(() => {})
    expect((await disableAgentAction('u1', none, form())).form).toBe('Could not save. Try again.')
  })
})
