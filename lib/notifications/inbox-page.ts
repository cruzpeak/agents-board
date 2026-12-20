import { parseNumber } from '@/lib/cards/input'
import type { NotificationClosedHow } from '@/lib/db/schema'
import { parseSlug } from '@/lib/members/input'
import type { OwnerInboxItem } from './data'
import { inboxLinkParts, THOUSANDS } from './inbox-link'

// The words of the owner's inbox page (specs/features/threads.md, "The owner's inbox"). Pure: no database, no React.
// Everything a name or a title adds is passed on as it is stored; the page renders it as text with `dir="auto"`.

/** What the page says about a cause it does not know (a release that added one, rolled back): never an error. */
export const UNKNOWN_CAUSE_LINE = 'Something about this entry changed.'

type Item = Pick<OwnerInboxItem, 'cause' | 'via'> & { withdrawnBy?: OwnerInboxItem['withdrawnBy']; entry?: { kind: OwnerInboxItem['entry']['kind'] } }

/**
 * A sentence in parts: plain words, and a name an agent or the owner wrote (a role, a stage, a project, a person). The page draws a
 * name in its own `<bdi>`, so a right-to-left override inside a name cannot reorder the sentence around it.
 */
export type Segment = string | { name: string }
export type Segments = Segment[]
/** The sentence as plain text (what a test or a log compares). */
export const plain = (s: Segments): string => s.map((x) => (typeof x === 'string' ? x : x.name)).join('')

/**
 * The one sentence of why an item is in the inbox. An exhaustive switch: adding a cause to `NotificationCause` fails the type check
 * here until it has its sentence. At run time an unknown cause is the neutral sentence.
 */
export function inboxCauseParts(item: Item): Segments {
  const role = item.via?.name
  switch (item.cause) {
    case 'question':
      return role ? ['Question to ', { name: role }, ', your role'] : ['Question to you']
    case 'handoff':
      return role ? ['Handed to ', { name: role }, ', your role'] : ['Handed to you']
    case 'tag':
      return role ? [{ name: role }, ', your role, was tagged'] : ['You were tagged']
    case 'answer':
      return ['Your question was answered']
    case 'decision_picked':
      return ['Your Decision was decided']
    case 'withdrawn': {
      // Who withdrew it, when it is known (the name is written by a person: drawn apart, in its own bdi); without a name, no "by".
      const by: Segments = item.withdrawnBy ? [' by ', { name: item.withdrawnBy.displayName }] : []
      return [item.entry?.kind === 'decision' ? 'Your Decision was withdrawn' : 'Your question was withdrawn', ...by]
    }
    default: {
      const unknown: never = item.cause
      void unknown
      return [UNKNOWN_CAUSE_LINE]
    }
  }
}
export const inboxCauseLine = (item: Item): string => plain(inboxCauseParts(item))

/** What the viewer can do about a question item ("You can answer it or withdraw it on the card."); null for any other cause. */
export function inboxCanParts(item: Pick<OwnerInboxItem, 'youCan' | 'addressee'>): Segments | null {
  const can = item.youCan
  if (can === null) return null
  if (can.answer && can.withdraw) return ['You can answer it or withdraw it on the card.']
  if (can.answer) return ['You can answer it on the card.']
  if (can.withdraw) return ['You can withdraw it on the card.']
  const who: Segment = item.addressee === null ? 'the person it is addressed to' : { name: item.addressee.kind === 'user' ? item.addressee.user.displayName : item.addressee.role.name }
  return ['Only ', who, ' can answer it.']
}
export const inboxCanLine = (item: Pick<OwnerInboxItem, 'youCan' | 'addressee'>): string | null => {
  const parts = inboxCanParts(item)
  return parts === null ? null : plain(parts)
}

/** "3 open items.", "1 open item.", "More than 1,000 open items."; null when there are none (the page shows the empty box instead). */
export function inboxCountLine(c: { count: number; capped: boolean }): string | null {
  if (c.capped) return `More than ${THOUSANDS} open items.`
  if (c.count <= 0) return null
  return c.count === 1 ? '1 open item.' : `${c.count.toLocaleString('en-US')} open items.`
}

export { inboxLinkParts }

/**
 * The step before a dismissal that is not harmless: a question or a handed-over card stays open and keeps holding after its item
 * leaves the inbox. Null for every other cause (one press dismisses).
 */
export function inboxConfirm(item: { cause: OwnerInboxItem['cause']; entry: { number: number; blocking: boolean }; card: { stage: { name: string } } }): { sentence: string; parts: Segments; button: string } | null {
  const m = `m${item.entry.number}`
  if (item.cause === 'question') {
    const parts: Segments = [`Dismiss ${m} without answering? It leaves your inbox, but the question stays open on the card${item.entry.blocking ? ' and still holds it' : ''}.`]
    return { sentence: plain(parts), parts, button: `Yes, dismiss ${m}` }
  }
  if (item.cause === 'handoff') {
    const parts: Segments = [`Dismiss ${m}? The card stays in `, { name: item.card.stage.name }, ' until someone moves it.']
    return { sentence: plain(parts), parts, button: `Yes, dismiss ${m}` }
  }
  return null
}

/** `?dismissed=<slug>.<card>.<entry>`: exactly that, or null. A slug has no dots, so the split is unambiguous. */
export function parseDismissed(raw: unknown): { slug: string; card: number; entry: number } | null {
  if (typeof raw !== 'string' || raw.length > 120) return null
  const parts = raw.split('.')
  if (parts.length !== 3) return null
  const slug = parseSlug(parts[0])
  const card = parseNumber(parts[1])
  const entry = parseNumber(parts[2])
  // `parseNumber` accepts digits only; a leading zero or a plus sign would be a second spelling of one number.
  if (slug === null || card === null || entry === null || String(card) !== parts[1] || String(entry) !== parts[2]) return null
  return { slug, card, entry }
}

/**
 * The sentence after a dismissal, built only from what `inboxItemState` read for the item the address names: dismissed, or already
 * gone (with no reason: it is not known). Open, missing, hidden or invisible: nothing.
 */
export function inboxDismissedNote(state: DismissedState | null): string | null {
  const parts = inboxDismissedParts(state)
  return parts === null ? null : plain(parts)
}

export type DismissedState = { project: { name: string }; card: number; entry: number; closedHow: NotificationClosedHow | null }

/** The same sentence in parts, the project's name apart (it is written by a person: drawn in its own `<bdi>`). */
export function inboxDismissedParts(state: DismissedState | null): Segments | null {
  if (state === null) return null
  const what: Segments = [`m${state.entry} on #${state.card} in `, { name: state.project.name }]
  if (state.closedHow === 'dismissed') return ['Dismissed ', ...what, '.']
  // No reason: an item closes as acted or obsolete for several causes (answered, withdrawn, text removed, a card moved on, a hidden tag replaced).
  if (state.closedHow === 'acted' || state.closedHow === 'obsolete') return [...what, ' already left your inbox.']
  return null
}
