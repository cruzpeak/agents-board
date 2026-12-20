import { createHash, randomBytes } from 'node:crypto'
import { inspect } from 'node:util'
import { beforeEach, describe, expect, it, vi } from 'vitest'

// The commands are mocked: these tests are about what each action does with the command's answer, and above all that a token
// goes into the answer of a create that worked and into nothing else. Every token here is made at run time.

const commands = vi.hoisted(() => ({ submitCreateAgentToken: vi.fn(), submitRevokeAgentToken: vi.fn() }))
vi.mock('./commands', () => commands)
const revalidatePath = vi.hoisted(() => vi.fn())
vi.mock('next/cache', () => ({ revalidatePath }))
vi.mock('next/navigation', () => ({
  notFound: () => {
    throw new Error('NEXT_NOT_FOUND')
  },
  unstable_rethrow: () => {},
}))

const { createTokenAction, revokeTokenAction } = await import('./actions')

const makeToken = () => `aoa_${randomBytes(32).toString('base64url')}`
const sha256 = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex')
const none = { values: { label: '' }, fields: {} }
const form = (entries: Record<string, string> = {}) => {
  const fd = new FormData()
  for (const [k, v] of Object.entries(entries)) fd.append(k, v)
  return fd
}
const refusal = (reason: string, extra: object = {}) => ({ ok: false, reason, ...extra })

/** The fake created value of `createAgentToken`: the token is behind `reveal`, which counts its calls. */
function created(token: string, prefix = token.slice(0, 12), label = 'bot box') {
  const reveal = vi.fn(() => token)
  return { reveal, result: { ok: true, value: { tokenId: 't1', token: { reveal }, prefix, label, createdAt: new Date() } } }
}

let errorLog: ReturnType<typeof vi.spyOn>
beforeEach(() => {
  vi.clearAllMocks()
  errorLog = vi.spyOn(console, 'error').mockImplementation(() => {})
})

describe('createTokenAction', () => {
  it('answers a success with the token once, reveals it once, and revalidates once', async () => {
    const token = makeToken()
    const { reveal, result } = created(token)
    commands.submitCreateAgentToken.mockResolvedValue(result)
    const state = await createTokenAction('p', 'm1', none, form({ label: 'bot box' }))
    expect(state.created?.token === token).toBe(true)
    expect(state.created?.prefix).toBe(token.slice(0, 12))
    expect(state.created?.label).toBe('bot box')
    expect(state.saved).toBe(`Created the token ${token.slice(0, 12)}… (bot box). Copy it now: it is shown only this once.`)
    expect(state.saved?.includes(token)).toBe(false)
    expect(state.form).toBeUndefined()
    expect(state.values).toEqual({ label: '' })
    expect(reveal).toHaveBeenCalledTimes(1)
    expect(revalidatePath).toHaveBeenCalledTimes(1)
    expect(revalidatePath).toHaveBeenCalledWith('/projects/[slug]', 'layout')
    expect(errorLog).not.toHaveBeenCalled()
  })

  it('passes the bound arguments and the label on as they arrived', async () => {
    commands.submitCreateAgentToken.mockResolvedValue(created(makeToken()).result)
    await createTokenAction('the-slug', 'the-member', none, form({ label: '  spaced  ' }))
    expect(commands.submitCreateAgentToken).toHaveBeenCalledWith('the-slug', 'the-member', { label: '  spaced  ' })
    expect(commands.submitRevokeAgentToken).not.toHaveBeenCalled()
  })

  const sentences = {
    'too-many-tokens': 'This agent already has two active tokens, the most allowed. Revoke one to create another.',
    'user-disabled': 'This agent is disabled, so it cannot get a new token. Enable it first.',
    'not-an-agent': 'Tokens are for agents only.',
    forbidden: 'Only the owner can do this.',
  } as const
  for (const [reason, sentence] of Object.entries(sentences)) {
    it(`${reason}: the sentence, the typed label kept, no token`, async () => {
      commands.submitCreateAgentToken.mockResolvedValue(refusal(reason))
      const state = await createTokenAction('p', 'm1', none, form({ label: 'kept' }))
      expect(state).toEqual({ values: { label: 'kept' }, fields: {}, form: sentence })
      // Only the two refusals that mean the page was stale refresh it.
      expect(revalidatePath).toHaveBeenCalledTimes(reason === 'too-many-tokens' || reason === 'user-disabled' ? 1 : 0)
    })
  }

  it('invalid: the message goes on the field and the label is kept', async () => {
    commands.submitCreateAgentToken.mockResolvedValue(refusal('invalid', { fields: { label: 'Give the token a label' } }))
    const state = await createTokenAction('p', 'm1', none, form({ label: '  ' }))
    expect(state).toEqual({ values: { label: '  ' }, fields: { label: 'Give the token a label' }, form: undefined })
    expect(state.created).toBeUndefined()
  })

  it('not-found is the not-found page', async () => {
    commands.submitCreateAgentToken.mockResolvedValue(refusal('not-found'))
    await expect(createTokenAction('p', 'm1', none, form({ label: 'x' }))).rejects.toThrow('NEXT_NOT_FOUND')
  })

  it('a thrown failure is one scrubbed log line and a message; the token, its hash and its prefix are in neither', async () => {
    const token = makeToken()
    const prefix = token.slice(0, 12)
    const hash = sha256(token)
    const error = Object.assign(new Error(`insert failed: params: ${hash},${prefix},bot box detail ${token}`), { code: '23505' })
    commands.submitCreateAgentToken.mockRejectedValue(new Error('Failed query', { cause: error }))
    const state = await createTokenAction('p', 'm1', none, form({ label: 'bot box' }))
    expect(state).toEqual({ values: { label: 'bot box' }, fields: {}, form: 'Could not save. Try again.' })
    expect(JSON.stringify(state).includes('aoa_')).toBe(false)
    expect(errorLog).toHaveBeenCalledTimes(1)
    // Everything handed to console.error, however deep (a cause chain printed by `console.error(error)` would hold the token).
    const logged = inspect(errorLog.mock.calls[0], { depth: 10 })
    expect(logged.includes('create agent token failed: ')).toBe(true)
    for (const secret of [token, hash, prefix, hash.toUpperCase()]) expect(logged.includes(secret)).toBe(false)
    expect(revalidatePath).not.toHaveBeenCalled()
  })

  it('ignores the previous state: an earlier token is never read, returned or logged', async () => {
    const earlier = makeToken()
    const previous = { values: { label: 'old' }, fields: {}, saved: 'x', created: { token: earlier, prefix: earlier.slice(0, 12), label: 'old' } }
    const leaked = (state: unknown) => JSON.stringify(state).includes(earlier)
    const logged = () => inspect(errorLog.mock.calls, { depth: 10 }).includes(earlier)

    commands.submitCreateAgentToken.mockResolvedValue(refusal('too-many-tokens'))
    expect(leaked(await createTokenAction('p', 'm1', previous, form({ label: 'a' })))).toBe(false)

    commands.submitCreateAgentToken.mockResolvedValue(refusal('invalid', { fields: { label: 'x' } }))
    expect(leaked(await createTokenAction('p', 'm1', previous, form({ label: '' })))).toBe(false)

    commands.submitCreateAgentToken.mockRejectedValue(new Error('boom'))
    expect(leaked(await createTokenAction('p', 'm1', previous, form({ label: 'a' })))).toBe(false)

    const fresh = makeToken()
    commands.submitCreateAgentToken.mockResolvedValue(created(fresh).result)
    const success = await createTokenAction('p', 'm1', previous, form({ label: 'a' }))
    expect(leaked(success)).toBe(false)
    expect(success.created?.token === fresh).toBe(true)
    expect(logged()).toBe(false)
  })
})

describe('revokeTokenAction', () => {
  it('changed: the sentence, the token id read from the form, one revalidation', async () => {
    commands.submitRevokeAgentToken.mockResolvedValue({ ok: true, value: { changed: true } })
    const state = await revokeTokenAction('p', { fields: {} }, form({ tokenId: 'tok-1' }))
    expect(state).toEqual({ fields: {}, saved: "Token revoked. It stops working on the agent's next request." })
    expect(commands.submitRevokeAgentToken).toHaveBeenCalledWith('p', 'tok-1')
    expect(commands.submitCreateAgentToken).not.toHaveBeenCalled()
    expect(revalidatePath).toHaveBeenCalledTimes(1)
  })

  it('not changed (revoked elsewhere first): its own sentence and no revalidation', async () => {
    commands.submitRevokeAgentToken.mockResolvedValue({ ok: true, value: { changed: false } })
    const state = await revokeTokenAction('p', { fields: {} }, form({ tokenId: 'tok-1' }))
    expect(state).toEqual({ fields: {}, saved: 'That token was already revoked.' })
    expect(revalidatePath).not.toHaveBeenCalled()
  })

  it('forbidden is a sentence, not-found is the not-found page', async () => {
    commands.submitRevokeAgentToken.mockResolvedValue(refusal('forbidden'))
    expect((await revokeTokenAction('p', { fields: {} }, form({ tokenId: 't' }))).form).toBe('Only the owner can do this.')
    commands.submitRevokeAgentToken.mockResolvedValue(refusal('not-found'))
    await expect(revokeTokenAction('p', { fields: {} }, form({ tokenId: 't' }))).rejects.toThrow('NEXT_NOT_FOUND')
    expect(revalidatePath).not.toHaveBeenCalled()
  })

  it('a thrown failure is one scrubbed line and a message', async () => {
    const token = makeToken()
    commands.submitRevokeAgentToken.mockRejectedValue(new Error(`boom ${token} ${sha256(token)}`))
    const state = await revokeTokenAction('p', { fields: {} }, form({ tokenId: 't' }))
    expect(state).toEqual({ fields: {}, form: 'Could not save. Try again.' })
    expect(errorLog).toHaveBeenCalledTimes(1)
    const logged = inspect(errorLog.mock.calls[0], { depth: 10 })
    expect(logged.includes('revoke agent token failed: ')).toBe(true)
    expect(logged.includes(token)).toBe(false)
    expect(logged.includes(sha256(token))).toBe(false)
  })
})
