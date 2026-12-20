import { PRIORITY_LABELS } from './board'
import type { CardDetail } from './data'
import { DONE_KINDS, type DoneKind } from './form-state'
import { parseNumber } from './input'
import { isApprovedStage } from './workflow'

// What the card page needs to say about a card, as pure functions of the data: no database, safe in
// the browser, tested without one. Every sentence that comes from the address (`?saved=`, `?removed=`)
// is built here from the card as just read, so it states a fact and never repeats what the address claims.

export const priorityWord = (priority: CardDetail['priority']) => (priority ? PRIORITY_LABELS[priority] : 'No priority')

/** A date as people read it, in UTC so the server and every browser print the same thing. */
export function formatWhen(date: Date): string {
  const text = new Intl.DateTimeFormat('en-GB', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
    timeZone: 'UTC',
  }).format(date)
  return `${text} UTC`
}

/** Who approved the card, from its history: the latest `approve` row. Null when it is not approved or the row is missing. */
export function approverName(card: Pick<CardDetail, 'approvedByUserId' | 'history'>): string | null {
  if (card.approvedByUserId === null) return null
  const approvals = card.history.filter((h) => h.kind === 'approve')
  return approvals.at(-1)?.actor ?? null
}

/**
 * The sentence after an edit (`?saved=<version>`). The address names a version; it is shown only when the card
 * is at exactly that version, and says only that, which is true however the person got here. Anything else shows nothing.
 */
export function savedNote(card: Pick<CardDetail, 'number' | 'version'>, rawSaved: unknown): string | null {
  const version = parseNumber(rawSaved)
  return version !== null && version === card.version ? `Card #${card.number} is at version ${card.version}.` : null
}

/**
 * The sentence after a criterion was removed (`?removed=<number>`). It is shown only when that criterion is not on the
 * card, and says only that, which is a fact (criterion numbers are never reused, so the number cannot be a new one).
 */
export function removedNote(card: Pick<CardDetail, 'criteria'>, rawRemoved: unknown): { number: number; message: string } | null {
  const number = parseNumber(rawRemoved)
  if (number === null || card.criteria.some((c) => c.number === number)) return null
  return { number, message: `AC${number} is not on this card.` }
}

/**
 * Whether the last thing that happened to the card was a change that sent it back to Refining, read from its history
 * (the latest row is an `edit_return` written at the card's current version). A fact about the card, whatever the address says.
 */
export function returnedNote(card: Pick<CardDetail, 'version' | 'history' | 'stage'>): string | null {
  const last = card.history.at(-1)
  if (!last || last.kind !== 'edit_return' || last.cardVersion !== card.version || card.stage.key !== 'refining') return null
  const from = last.fromStage ? ` from ${last.fromStage}` : ''
  // Only a card that was in an approved stage had an approval to remove; a card waiting for approval has none.
  return last.fromStageKey !== null && isApprovedStage(last.fromStageKey)
    ? `The last change sent this card back to Refining${from} and removed its approval.`
    : `The last change sent this card back to Refining${from} because the checklist was no longer complete.`
}

/**
 * The sentence after an action of the actions panel (`?did=<kind>&v=<version>`). The address names a kind and a version; the
 * sentence is shown only when the card is at exactly that version AND the fact it states holds on the card (a stage change: the
 * latest history row was written at this version; blocked: the card has a reason; and so on). Anything else, including a kind
 * that is not one of ours or a repeated parameter, shows nothing. An approval is mentioned as removed only when the row says the
 * card left an approved stage for Backlog or Refining.
 */
export function doneNote(
  card: Pick<CardDetail, 'number' | 'version' | 'history' | 'stage' | 'blockedReason' | 'archivedAt'>,
  rawDid: unknown,
  rawVersion: unknown,
): string | null {
  const version = parseNumber(rawVersion)
  if (version === null || version !== card.version) return null
  if (typeof rawDid !== 'string' || !(DONE_KINDS as readonly string[]).includes(rawDid)) return null
  const n = card.number
  switch (rawDid as DoneKind) {
    case 'blocked':
      return card.blockedReason !== null ? `Card #${n} is blocked.` : null
    case 'unblocked':
      return card.blockedReason === null ? `Card #${n} is not blocked.` : null
    case 'archived':
      return card.archivedAt !== null ? `Card #${n} is archived.` : null
    case 'restored':
      return card.archivedAt === null ? `Card #${n} is on the board in ${card.stage.name}.` : null
    case 'stage': {
      const last = card.history.at(-1)
      if (!last || last.cardVersion !== card.version) return null
      const from = last.fromStage ?? 'nowhere'
      if (last.kind === 'approve') return `Card #${n} was approved and moved from ${from} to ${last.toStage}.`
      if (last.kind === 'send_back') return `Card #${n} was sent back from ${from} to ${last.toStage}.`
      if (last.kind !== 'move') return null
      const cleared = last.fromStageKey !== null && isApprovedStage(last.fromStageKey) && (card.stage.key === 'refining' || card.stage.key === 'backlog')
      return `Card #${n} moved from ${from} to ${last.toStage}.${cleared ? ' Its approval was removed.' : ''}`
    }
  }
}

/**
 * A stored address as a link target, or null. Only `http:` and `https:` become links; anything else (a `javascript:` or `data:`
 * address, or something that is not an address at all) is shown as plain text. The data layer only stores web addresses,
 * but the page does not rely on that.
 */
export function safeHref(value: string): string | null {
  try {
    const url = new URL(value)
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : null
  } catch {
    return null
  }
}

export type EditMode =
  /** Backlog, Refining: a change is saved as it is. */
  | 'free'
  /** Awaiting approval: a change that leaves the checklist incomplete returns the card to Refining. */
  | 'may-return'
  /** Ready and later: a change needs the person's confirmation and returns the card to Refining. */
  | 'confirm'

export const editMode = (stageKey: string): EditMode =>
  isApprovedStage(stageKey) ? 'confirm' : stageKey === 'awaiting-approval' ? 'may-return' : 'free'

export const RETURN_WARNING = 'This card is approved. A change sends it back to Refining and removes the approval.'
export const MAY_RETURN_WARNING =
  'This card is waiting for approval. A change that leaves the checklist incomplete sends it back to Refining.'
export const CONFIRM_LABEL = 'Send the card back to Refining and remove its approval'
