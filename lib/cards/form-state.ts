import type { FieldErrors } from './input'

/** What the new-card form keeps between submits, so a refusal never loses what was typed. */
export type NewCardValues = { title: string; type: string; priority: string }

export type NewCardState = {
  values: NewCardValues
  fields: FieldErrors
  /** An error that belongs to no field. */
  form?: string
}

export const emptyNewCardValues: NewCardValues = { title: '', type: '', priority: '' }

/** The five handoff texts of a move as typed (an empty string for none). */
export type HandoffValues = { note: string; verified: string; notVerified: string; changesMade: string; nextStep: string }

/** The five handoff fields, in the order the forms show them. */
export const HANDOFF_FIELDS = ['note', 'verified', 'notVerified', 'changesMade', 'nextStep'] as const

/** What a Move control keeps: the stage that was chosen, the handoff texts typed (card page only), and the sentence for a refusal. */
export type MoveState = {
  to: string
  /** Why the move was not made. A move that worked redirects to the board, so there is no success state. */
  form?: string
  /** The handoff texts as typed, kept on every refusal of the card page's move. */
  values?: HandoffValues
  /** A refusal of one of the five handoff texts, shown at its field. */
  fields?: FieldErrors
}

export const emptyMoveState: MoveState = { to: '' }

/**
 * Where the board is shown after a create or a move. `card` is the card to show and focus; `gone` is a card
 * that a move was refused for because it is not on the board any more (archived meanwhile). The page reads
 * each as a plain number and builds its sentence from the board it has just loaded (`targetFor` and
 * `goneFor` in board.ts), never from the address.
 */
export const boardUrl = (slug: string, target: { card?: number; gone?: number } = {}) => {
  const query = target.card !== undefined ? `?card=${target.card}` : target.gone !== undefined ? `?gone=${target.gone}#board-refusal` : ''
  return `/projects/${encodeURIComponent(slug)}/board${query}`
}

/** What the edit-card form keeps between submits. Texts are strings as typed; the flags are what was ticked. */
export type EditCardValues = {
  title: string
  type: string
  priority: string
  problem: string
  technicalApproach: string
  testPlan: string
  qaPlan: string
  releaseNotes: string
  designNotes: string
  touchesUi: boolean
  securityRelevant: boolean
  confirmReturn: boolean
}

export type EditCardState = {
  values: EditCardValues
  fields: FieldErrors
  /** An error that belongs to no field. */
  form?: string
  /** The refusal was `stale`: the card changed since the form was loaded. The form offers the current card in a new tab. */
  stale?: boolean
  /** What the action did when it did not redirect: "Nothing changed, so nothing was saved." */
  saved?: string
  /** Set only by a refused post: the version it carried. The form posts this again while it shows the refused values. */
  version?: number
}

/** What a criterion form keeps: the text and whether the return to Refining was confirmed. */
export type CriterionValues = { text: string; confirmReturn: boolean }

export type CriterionState = {
  values: CriterionValues
  fields: FieldErrors
  form?: string
  stale?: boolean
  /** What the action did, in its own words ("AC4 added."). Only the action sets it, so it is always true. */
  saved?: string
  /** Set only by a refused post: the version it carried. The form posts this again while it shows the refused values. */
  version?: number
}

export const emptyCriterionState: CriterionState = { values: { text: '', confirmReturn: false }, fields: {} }

/** What "just happened" the card page may say after a redirect from an action (`doneNote` in card-page.ts). */
export const DONE_KINDS = ['stage', 'blocked', 'unblocked', 'archived', 'restored'] as const
export type DoneKind = (typeof DONE_KINDS)[number]

/**
 * The card page. `saved` (after an edit) and `removed` (after a criterion was removed) name a version or a
 * criterion number; `did` and `v` (after an action of the actions panel) name a kind of change and the version it made.
 * The page reads each as a plain value and states only what the data shows (`savedNote`, `removedNote`, `doneNote` in
 * card-page.ts), never what the address claims.
 */
export const cardUrl = (
  slug: string,
  number: number,
  target: { saved?: number; removed?: number; done?: { kind: DoneKind; version: number } } = {},
) => {
  const base = `/projects/${encodeURIComponent(slug)}/cards/${number}`
  if (target.saved !== undefined) return `${base}?saved=${target.saved}#card-status`
  if (target.removed !== undefined) return `${base}?removed=${target.removed}#criteria-status`
  if (target.done) return `${base}?did=${target.done.kind}&v=${target.done.version}#card-status`
  return base
}

/**
 * What the one-button and reason forms of the actions panel keep (approve, send back, block, unblock, archive, restore).
 * `values.reason` is the reason as typed; the rest is the shape every card form answers with (`Answer` in use-answer.tsx).
 */
export type PanelState = {
  values: { reason: string }
  fields: FieldErrors
  form?: string
  stale?: boolean
  saved?: string
}
export const emptyPanelState: PanelState = { values: { reason: '' }, fields: {} }

/** What the links form keeps: the four values as typed. */
export type LinksValues = { branch: string; prUrl: string; stagingUrl: string; commitSha: string }
export type LinksState = {
  values: LinksValues
  fields: FieldErrors
  form?: string
  stale?: boolean
  saved?: string
  /** Set only by a refused post: the version it carried. The form starts its base there while it shows the refused values (`initialBase`). */
  version?: number
}

export const editCardUrl = (slug: string, number: number) => `${cardUrl(slug, number)}/edit`
