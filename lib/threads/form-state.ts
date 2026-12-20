import { cardUrl } from '@/lib/cards/form-state'
import type { ThreadFieldErrors } from './input'

// What the thread's forms keep between submits. Pure and browser-safe: the forms and the actions both import it.

export type ComposerValues = { kind: 'comment' | 'question'; body: string; to: string; blocking: boolean }

/** The writing box: what was typed (kept on every refusal), the refusals by field, and what a success did. */
export type ComposerState = {
  values: ComposerValues
  fields: ThreadFieldErrors
  /** An error that belongs to no field. */
  form?: string
  /** "Posted as m14." and the tags stored; set only by a success. */
  saved?: string
  /** The number of the entry just posted, set only by a success. */
  posted?: number
}

export const emptyComposerState: ComposerState = { values: { kind: 'comment', body: '', to: '', blocking: false }, fields: {} }

/** What the forms of one entry keep (Answer, Withdraw, Remove text): the answer's text as typed, the refusals, a form-level sentence. */
export type EntryFormState = { values: { body: string }; fields: ThreadFieldErrors; form?: string }

export const emptyEntryFormState: EntryFormState = { values: { body: '' }, fields: {} }

/** The things a thread action that leaves the page can say it did. */
export const THREAD_DONE = ['answered', 'withdrawn', 'removed', 'picked'] as const
export type ThreadDone = (typeof THREAD_DONE)[number]

/**
 * Where the card page is shown after an answer, a withdrawal or a removal: the number only names the entry, the page states
 * what it reads about that entry (`threadNote`), never what the address says.
 */
export const threadDoneUrl = (slug: string, number: number, done: ThreadDone, entry: number) => `${cardUrl(slug, number)}?done=${done}&entry=${entry}#thread-status`

/** The rows of the "Ask for a Decision" form, as typed: the option rows are always four, the radio is the row number as text. */
export type OptionRowName = `option${1 | 2 | 3 | 4}` | `option${1 | 2 | 3 | 4}TradeOff`
export type DecisionValues = { context: string; blocking: boolean; recommended: string } & Record<OptionRowName, string>

/** The Decision form: what was typed (kept on every refusal), the refusals by field, a form-level sentence, and what a success did. */
export type DecisionState = {
  values: DecisionValues
  fields: ThreadFieldErrors
  form?: string
  /** "Asked as m9."; set only by a success. */
  saved?: string
  /** The number of the Decision just asked, set only by a success. */
  posted?: number
}

export const emptyDecisionValues: DecisionValues = {
  context: '',
  blocking: false,
  recommended: '',
  option1: '',
  option1TradeOff: '',
  option2: '',
  option2TradeOff: '',
  option3: '',
  option3TradeOff: '',
  option4: '',
  option4TradeOff: '',
}
export const emptyDecisionState: DecisionState = { values: emptyDecisionValues, fields: {} }

/** The pick form: the option chosen (its position as text, kept on a refusal), the refusals, a form-level sentence. */
export type PickState = { values: { option: string }; fields: ThreadFieldErrors; form?: string }

export const emptyPickState: PickState = { values: { option: '' }, fields: {} }

/** The Decisions page after a pick from it: the project, card and entry the pick was about. The page states only what it reads (`inboxNote`). */
export const decisionsUrl = (slug: string, number: number, entry: number) =>
  `/decisions?project=${encodeURIComponent(slug)}&card=${number}&entry=${entry}#decisions-status`
