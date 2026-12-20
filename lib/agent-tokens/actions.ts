'use server'

import { revalidatePath } from 'next/cache'
import { notFound, unstable_rethrow } from 'next/navigation'
import { submitCreateAgentToken, submitRevokeAgentToken } from './commands'
import type { Result } from './data'
import { describeTokenFailure } from './failure'
import type { CreateTokenState, RevokeTokenState } from './form-state'
import { FAILED_MESSAGE, tokenRefusalMessage } from './messages'

// The Members screen's two token actions. Each calls exactly one command from commands.ts, which checks the sign-in and
// the owner rule; what arrived (the bound slug and member id, the form's fields) is passed on unchanged and the data
// functions check its type and shape. Where the token goes and where it must never go: specs/features/agents.md, "The owner's
// screen (task A4)".

const text = (value: FormDataEntryValue | null) => (typeof value === 'string' ? value : '')

/** Runs a command. An unexpected failure is logged as ONE scrubbed line (never the error itself) and becomes a message. */
async function attempt<T>(name: string, run: () => Promise<Result<T>>): Promise<Result<T> | 'failed'> {
  try {
    return await run()
  } catch (error) {
    unstable_rethrow(error)
    console.error(`${name} failed: ${describeTokenFailure(error)}`)
    return 'failed'
  }
}

/**
 * Makes a token and answers with it, once. `previous` is ignored on purpose: it is whatever state the form held before,
 * and it must never be read, logged or copied into the answer (the answer is the only place a token is ever carried).
 */
export async function createTokenAction(
  slug: string,
  memberId: string,
  _previous: CreateTokenState,
  formData: FormData,
): Promise<CreateTokenState> {
  const values = { label: text(formData.get('label')) }
  const result = await attempt('create agent token', () => submitCreateAgentToken(slug, memberId, { label: formData.get('label') }))
  if (result === 'failed') return { values, fields: {}, form: FAILED_MESSAGE }
  if (!result.ok) {
    if (result.reason === 'not-found') notFound()
    // The page was stale (another tab made the second token, or the agent was disabled): refresh it, so the count and the list
    // are right and the sentence replaces the form above the alert.
    if (result.reason === 'too-many-tokens' || result.reason === 'user-disabled') revalidatePath('/projects/[slug]', 'layout')
    return {
      values,
      fields: result.reason === 'invalid' ? result.fields : {},
      form: tokenRefusalMessage(result),
    }
  }
  revalidatePath('/projects/[slug]', 'layout')
  const { token, prefix, label } = result.value
  return {
    values: { label: '' },
    fields: {},
    saved: `Created the token ${prefix}… (${label}). Copy it now: it is shown only this once.`,
    // The one and only call of reveal() outside tests.
    created: { token: token.reveal(), prefix, label },
  }
}

/** Revokes the token named in the form. The answer never holds a token. */
export async function revokeTokenAction(slug: string, _previous: RevokeTokenState, formData: FormData): Promise<RevokeTokenState> {
  const result = await attempt('revoke agent token', () => submitRevokeAgentToken(slug, formData.get('tokenId') as string))
  if (result === 'failed') return { fields: {}, form: FAILED_MESSAGE }
  if (!result.ok) {
    if (result.reason === 'not-found') notFound()
    return { fields: {}, form: tokenRefusalMessage(result) }
  }
  if (!result.value.changed) return { fields: {}, saved: 'That token was already revoked.' }
  revalidatePath('/projects/[slug]', 'layout')
  return { fields: {}, saved: "Token revoked. It stops working on the agent's next request." }
}
