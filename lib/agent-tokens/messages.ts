import { FAILED_MESSAGE, FORBIDDEN_MESSAGE } from '@/lib/members/messages'
import type { Refusal } from './data'
import { MAX_ACTIVE_TOKENS } from './limits'

export { FAILED_MESSAGE, FORBIDDEN_MESSAGE }

const WORDS = ['zero', 'one', 'two', 'three'] as const
const limitWord = WORDS[MAX_ACTIVE_TOKENS] ?? String(MAX_ACTIVE_TOKENS)

/**
 * The form-level sentence for a refusal, or undefined when the refusal is shown elsewhere: `invalid` is shown on the
 * Label field and `not-found` is the not-found page.
 */
export function tokenRefusalMessage(refusal: Refusal): string | undefined {
  switch (refusal.reason) {
    case 'forbidden':
      return FORBIDDEN_MESSAGE
    case 'too-many-tokens':
      return `This agent already has ${limitWord} active tokens, the most allowed. Revoke one to create another.`
    case 'user-disabled':
      return 'This agent is disabled, so it cannot get a new token. Enable it first.'
    case 'not-an-agent':
      return 'Tokens are for agents only.'
    default:
      return undefined
  }
}

/** The sentence under the list in place of the create form: no more tokens can be made right now. */
export const LIMIT_SENTENCE = `This agent has ${limitWord} active tokens, the most allowed. Revoke one to create another.`
export const DISABLED_SENTENCE =
  'This agent is disabled, so it cannot get a new token. Disabling revoked its tokens, and enabling it does not bring them back. Enable it, then create a new one.'
export const SHOWING_SENTENCE = 'Copy the new token below, then choose Done to create another.'
