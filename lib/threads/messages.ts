import { refusalMessage as cardMessage } from '@/lib/cards/messages'
import type { ThreadRefusal } from './data'

export const BAD_ADDRESSEE_MESSAGE = 'That person or role is not part of this project, or is not available. Choose someone from the list.'
export const NOT_A_QUESTION_MESSAGE = 'That entry is not a question, so it cannot be answered or withdrawn.'
export const NOT_A_DECISION_MESSAGE = 'That entry is not a Decision, so no option can be picked for it.'
export const NOT_APPROVER_MESSAGE = 'Picking an option needs the Approver role in this project.'
export const NO_APPROVER_ROLE_MESSAGE = "This project has no Approver role, so a Decision can't be asked."
export const ALREADY_REMOVED_MESSAGE = 'The text of this entry was already removed.'
export const NOTHING_TO_REMOVE_MESSAGE = 'This entry has no text to remove.'

/**
 * The form-level message for a refusal of a thread write, or undefined when it is shown elsewhere: `invalid` is
 * shown on its fields and `not-found` is the not-found page. `forbidden` and `archived` are the card's own messages.
 */
export function threadRefusalMessage(refusal: ThreadRefusal, place: 'board' | 'page' = 'page'): string | undefined {
  switch (refusal.reason) {
    case 'forbidden':
      return cardMessage({ ok: false, reason: 'forbidden' }, place)
    case 'archived':
      return cardMessage({ ok: false, reason: 'archived' }, place)
    case 'bad-addressee':
      return BAD_ADDRESSEE_MESSAGE
    case 'not-a-question':
      return NOT_A_QUESTION_MESSAGE
    case 'not-a-decision':
      return NOT_A_DECISION_MESSAGE
    case 'not-approver':
      return NOT_APPROVER_MESSAGE
    case 'no-approver-role':
      return NO_APPROVER_ROLE_MESSAGE
    case 'already-closed':
      if (refusal.what === 'decision') {
        if (refusal.how === 'picked') return 'This Decision was already decided. Reload the page to see the option picked.'
        if (refusal.how === 'withdrawn') return 'This Decision was withdrawn. Reload the page to see it.'
        return 'This Decision is already closed. Reload the page to see it.'
      }
      if (refusal.how === 'answered') return 'This question was already answered. Reload the page to see the answer.'
      if (refusal.how === 'withdrawn') return 'This question was already withdrawn. Reload the page to see it.'
      return 'This question is already closed. Reload the page to see it.'
    case 'already-removed':
      return ALREADY_REMOVED_MESSAGE
    case 'nothing-to-remove':
      return NOTHING_TO_REMOVE_MESSAGE
    default:
      return undefined
  }
}
