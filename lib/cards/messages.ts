import { FORBIDDEN_MESSAGE } from '@/lib/members/messages'
import type { Refusal } from './data'
import { CHECKLIST_LABELS } from './checklist'
import { moveRule, type HandoffField } from './workflow'

export const STALE_MESSAGE =
  'This card changed since you opened it. Reload the page to see the latest version, then make your change again.'
export const ARCHIVED_MESSAGE = "This card is archived, so it can't be changed."
/** What the card page adds to a refusal that has a next step there (the board's texts stay as they are). */
const RELOAD_TO_RESTORE = ' Reload the page to restore it.'

/**
 * `no-stage` for the actions of the card page: the project lacks the stage the action needs, so nothing was changed. Each
 * names the stage; restore is about the card's own stage, which is no longer usable.
 */
export const PANEL_NO_STAGE_MESSAGES = {
  approve: "This project has no Ready stage, so the card can't be approved. Nothing was changed.",
  send_back: "This project has no Refining stage, so the card can't be sent back. Nothing was changed.",
  restore: "This card's stage is no longer on the board, so it can't be restored. Nothing was changed.",
  other: "A stage of this project is missing, so nothing was changed. Reload the page and try again.",
} as const

export const NO_REFINING_MESSAGE =
  'This change would send the card back to Refining, but this project has no Refining stage, so nothing was saved.'
export const NO_STAGE_MESSAGE = "This project has no Backlog stage, so a card can't be created."

/** What each handoff field is called in a sentence. */
export const HANDOFF_FIELD_LABELS: Record<HandoffField, string> = {
  note: 'a summary',
  verified: 'what was verified',
  notVerified: 'what was not verified',
  nextStep: 'the next step',
}

/** `blocking-open`: names the entries by number (`m4`) and the Decisions as Decisions. */
function blockingOpenMessage(refusal: Extract<Refusal, { reason: 'blocking-open' }>): string {
  const { open } = refusal
  const numbers = open.map((o) => `m${o.number}`).join(', ')
  const many = open.length > 1
  const questions = open.some((o) => o.kind === 'question')
  const decisions = open.some((o) => o.kind === 'decision')
  const what = questions && decisions ? 'blocking questions and Decisions' : decisions ? (many ? 'blocking Decisions' : 'blocking Decision') : many ? 'blocking questions' : 'blocking question'
  const lead = many ? `This card has open ${what} (${numbers}).` : `This card has an open ${what} (${numbers}).`
  const close = questions && !decisions ? 'Answer or withdraw' : 'Resolve'
  const them = many ? 'them' : 'it'
  return `${lead} ${close} ${them} before ${refusal.action === 'approve' ? 'approving the card' : 'moving the card forward'}.`
}

/**
 * The form-level message for a refusal, or undefined when it is shown elsewhere:
 * `invalid` is shown on its fields and `not-found` is the not-found page.
 */
export function refusalMessage(refusal: Refusal, place: 'board' | 'page' = 'board'): string | undefined {
  switch (refusal.reason) {
    case 'forbidden':
      return FORBIDDEN_MESSAGE
    case 'stale':
      return STALE_MESSAGE
    case 'archived':
      return place === 'page' ? `${ARCHIVED_MESSAGE}${RELOAD_TO_RESTORE}` : ARCHIVED_MESSAGE
    case 'no-stage':
      return NO_STAGE_MESSAGE
    case 'stage-changed': {
      const reload = place === 'page' ? 'the page' : 'the board'
      // A `from` that is no stage of this project is not echoed back: the page that sent it is not showing what it should.
      return refusal.fromName === null
        ? `This card is not where this page shows it. It is now in ${refusal.currentName}. Reload ${reload} to see it.`
        : `This card is no longer in ${refusal.fromName}. It is now in ${refusal.currentName}. Reload ${reload} to see it.`
    }
    case 'refining-full':
      return `Refining holds ${refusal.count} cards and its limit is ${refusal.limit}. Move one on or back before pulling in another.`
    case 'not-ready':
      return `This card is not ready for approval. Still missing: ${refusal.missing.map((k) => CHECKLIST_LABELS[k]).join(', ')}.${place === 'page' ? ' Fill them in, then send it for approval again.' : ''}`
    case 'blocking-open':
      return blockingOpenMessage(refusal)
    case 'handoff-incomplete':
      return `An agent's move needs a handoff with a summary, what was verified, what was not verified and the next step. Missing: ${refusal.missing.map((f) => HANDOFF_FIELD_LABELS[f]).join(', ')}.`
    case 'not-approver':
      return 'Only a member with the Approver role can approve a card or send it back.'
    case 'needs-confirmation':
      return 'This card is approved. Changing it sends it back to Refining and removes the approval. Tick the box above to save the change.'
    case 'not-allowed': {
      const where = place === 'page' ? ' Reload the page to see where it is now.' : ''
      if (refusal.action === 'approve') return `Only a card that is awaiting approval can be approved.${where}`
      if (refusal.action === 'send_back') return `Only a card that is awaiting approval can be sent back.${where}`
      const base = `A card can't be moved from ${refusal.fromName} to ${refusal.toName}.`
      const rule = moveRule(refusal.from, refusal.to)
      if (rule?.kind !== 'refused') return base
      if (rule.why === 'ready-by-approval') return `${base} A card reaches Ready only by being approved.`
      if (rule.why === 'awaiting-from-refining') return `${base} A card can be sent for approval only from Refining.`
      return base
    }
    default:
      return undefined
  }
}
