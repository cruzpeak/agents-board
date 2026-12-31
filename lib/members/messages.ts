import type { Refusal } from './data'

export const FORBIDDEN_MESSAGE = 'Only the owner can do this.'
export const FAILED_MESSAGE = 'Could not save. Try again.'
export const BUSY_MESSAGE = 'The agent is in the middle of a write. Nothing was changed. Try again in a few seconds.'

const list = (names: string[]) =>
  names.length <= 1 ? (names[0] ?? '') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`

/**
 * The form-level message for a refusal, or undefined when the refusal is shown elsewhere:
 * `invalid` is shown on its fields and `not-found` is the not-found page.
 * `projectNames` maps project slugs to names; a slug without a name is shown as the slug.
 */
export function refusalMessage(refusal: Refusal, projectNames: Record<string, string> = {}): string | undefined {
  switch (refusal.reason) {
    case 'forbidden':
      return FORBIDDEN_MESSAGE
    case 'already-member':
      return 'That agent is already a member of this project.'
    case 'user-disabled':
      return 'That agent is disabled, so it cannot be added. Enable it first from a project it belongs to.'
    case 'not-an-agent':
      return 'Only agents can be disabled or enabled.'
    case 'busy':
      return BUSY_MESSAGE
    case 'last-approver': {
      const names = refusal.projects.map((slug) => projectNames[slug] ?? slug)
      return `Every project needs at least one enabled Approver. This would leave ${list(names)} without one. An agent with the Approver role does not count.`
    }
    default:
      return undefined
  }
}
