import { cardUrl } from '@/lib/cards/form-state'
import { parseNumber } from '@/lib/cards/input'
import type { OpenBlocker } from '@/lib/cards/open-items'
import type { WaitingOn } from '@/lib/cards/workflow'
import { OPEN_COUNT_CAP } from '@/lib/notifications/limits'
import type { Addressees, ThreadEntry, ThreadPerson } from './data'
import { HINT_NUMBERS } from './limits'

// What the card page says about each kind of thread entry, as pure functions of the data: no database, safe in the browser,
// tested without one. Stage and role names are shown as stored.

type Handoff = NonNullable<ThreadEntry['handoff']>
type Event = NonNullable<ThreadEntry['event']>

/** The heading of a handoff entry, from its kind and the names of its stages. */
export function handoffHeading(h: Pick<Handoff, 'kind' | 'fromStage' | 'toStage'>): string {
  const from = h.fromStage?.name ?? 'nowhere'
  const to = h.toStage.name
  switch (h.kind) {
    case 'create':
      return `Created in ${to}`
    case 'move':
      return `Moved from ${from} to ${to}`
    case 'approve':
      return `Approved and moved from ${from} to ${to}`
    case 'send_back':
      return `Sent back from ${from} to ${to}`
    case 'edit_return':
      return `Returned by an edit from ${from} to ${to}`
  }
}

/** The line about the roles a handoff passes between, or null when neither is known. */
export function handoffRoles(h: Pick<Handoff, 'fromRole' | 'toRole'>): string | null {
  if (h.fromRole && h.toRole) return `Handoff from ${h.fromRole.name} to ${h.toRole.name}`
  if (h.toRole) return `Handoff to ${h.toRole.name}`
  if (h.fromRole) return `Handoff from ${h.fromRole.name}`
  return null
}

/** The five texts of a handoff, in the order they are shown, with their labels. `Summary` is `Reason` for a send-back. */
export const HANDOFF_ROWS = [
  { field: 'note', label: 'Summary' },
  { field: 'verified', label: 'What was verified' },
  { field: 'notVerified', label: 'What was not verified' },
  { field: 'changesMade', label: 'What was changed' },
  { field: 'nextStep', label: 'Next step' },
] as const

/** The rows of a handoff that have text, with their labels: the only ones the page shows. */
export function handoffRows(h: Pick<Handoff, 'kind' | 'note' | 'verified' | 'notVerified' | 'changesMade' | 'nextStep'>): { field: string; label: string; text: string }[] {
  return HANDOFF_ROWS.flatMap((r) => {
    const text = h[r.field]
    if (text === null || text === undefined) return []
    return [{ field: r.field, label: r.field === 'note' && h.kind === 'send_back' ? 'Reason' : r.label, text }]
  })
}

export function eventHeading(e: Pick<Event, 'type' | 'version'>): string {
  switch (e.type) {
    case 'blocked':
      return 'Blocked'
    case 'unblocked':
      return 'Unblocked'
    case 'archived':
      return 'Archived'
    case 'restored':
      return 'Restored'
    case 'card_changed':
      return e.version === null ? 'Card changed' : `Card changed (version ${e.version})`
  }
}

/** The plain heading of the kinds this page does not draw in full yet. */
export const FALLBACK_HEADINGS = { comment: 'Comment', question: 'Question', answer: 'Answer', decision: 'Decision' } as const

/** The `before` of an address: a digit string that is a valid entry number, or undefined. An array (a repeated parameter) is not one. */
export function parseBefore(raw: unknown): string | undefined {
  return typeof raw === 'string' && parseNumber(raw) !== null ? raw : undefined
}

/** The card page at its thread: the latest entries, or the ones before entry `before`. */
export function threadUrl(slug: string, number: number, before?: number | string): string {
  const base = cardUrl(slug, number)
  return before === undefined ? `${base}#thread` : `${base}?before=${before}#thread`
}

// ---------------------------------------------------------------- messages: questions, answers, tags, tools

type Question = Pick<ThreadEntry, 'addressee' | 'blocking' | 'closed'>

/** The heading of a question: whom it is for. */
export function questionHeading(e: Pick<ThreadEntry, 'addressee'>): string {
  if (e.addressee?.kind === 'role') return `Question to ${e.addressee.role.name}`
  if (e.addressee?.kind === 'user') return `Question to ${e.addressee.user.displayName}`
  return 'Question'
}

/** The heading of an answer: the number of its question is a link the view draws. */
export function answerHeading(e: Pick<ThreadEntry, 'answersNumber'>): { text: string; question: number | null } {
  return { text: 'Answer to', question: e.answersNumber }
}

export type QuestionState =
  | { open: true; blocking: boolean }
  | { open: false; how: 'answered'; answerNumber: number | null; by: ThreadPerson; at: Date; wasBlocking: boolean }
  | { open: false; how: 'withdrawn'; by: ThreadPerson; at: Date; wasBlocking: boolean }

/** Where a question stands: open (blocking or not), answered (by which entry, who, when) or withdrawn. */
export function questionState(e: Question): QuestionState {
  if (e.closed === null) return { open: true, blocking: e.blocking }
  if (e.closed.how === 'answered') return { open: false, how: 'answered', answerNumber: e.closed.answerNumber, by: e.closed.by, at: e.closed.at, wasBlocking: e.blocking }
  return { open: false, how: 'withdrawn', by: e.closed.by, at: e.closed.at, wasBlocking: e.blocking }
}

/** The heading of a Decision: the role it is asked of, which is always the project's Approver role. */
export function decisionHeading(e: Pick<ThreadEntry, 'addressee'>): string {
  if (e.addressee?.kind === 'role') return `Decision for ${e.addressee.role.name}`
  if (e.addressee?.kind === 'user') return `Decision for ${e.addressee.user.displayName}`
  return 'Decision'
}

export type DecisionState =
  | { open: true; blocking: boolean }
  | { open: false; how: 'picked'; option: number | null; label: string | null; by: ThreadPerson; at: Date; wasBlocking: boolean }
  | { open: false; how: 'withdrawn'; by: ThreadPerson; at: Date; wasBlocking: boolean }

/** Where a Decision stands: open (blocking or not), picked (which option, by whom, when) or withdrawn. */
export function decisionState(e: Pick<ThreadEntry, 'blocking' | 'closed' | 'decision'>): DecisionState {
  if (e.closed === null) return { open: true, blocking: e.blocking }
  if (e.closed.how === 'picked') {
    const option = e.closed.optionPosition
    const label = e.decision?.options.find((o) => o.position === option)?.label ?? null
    return { open: false, how: 'picked', option, label, by: e.closed.by, at: e.closed.at, wasBlocking: e.blocking }
  }
  return { open: false, how: 'withdrawn', by: e.closed.by, at: e.closed.at, wasBlocking: e.blocking }
}

/**
 * Whether the entry holds text that "Remove text" would remove: not removed already, and either a body, a handoff with at least
 * one of its five texts, or a Decision with an option that has a label. The same decision as `removeEntryText` makes in data.ts
 * (which has the last word); used only to decide whether to offer the button.
 */
export function holdsText(e: Pick<ThreadEntry, 'removed' | 'body' | 'handoff'> & { decision?: ThreadEntry['decision'] }): boolean {
  if (e.removed) return false
  if (e.decision?.options.some((o) => o.label !== null)) return true
  if (e.handoff) return [e.handoff.note, e.handoff.verified, e.handoff.notVerified, e.handoff.changesMade, e.handoff.nextStep].some((v) => v !== null)
  return e.body !== null
}

/**
 * The address of entry `target`: a hash link when the page shows it (`shown` is the first and last number on the page), or the
 * page that ends just after it (`?before=target+1` contains it) with the hash on it.
 */
export function entryHref(slug: string, cardNumber: number, target: number, shown: { first: number; last: number } | null): string {
  if (shown && target >= shown.first && target <= shown.last) return `#m${target}`
  return threadUrl(slug, cardNumber, target + 1).replace(/#.*$/, `#m${target}`)
}

/** `Tagged: Ana Gomez (@ana), QA (role)`, or null when the entry tags nobody. */
export function taggedLine(e: Pick<ThreadEntry, 'tags'>): string | null {
  const parts = [...e.tags.users.map((u) => `${u.displayName} (@${u.handle})`), ...e.tags.roles.map((r) => `${r.name} (role)`)]
  return parts.length > 0 ? `Tagged: ${parts.join(', ')}` : null
}

/**
 * The sentence after an Answer, Withdraw or Remove text: a fact read from the entry the address names, or null. `done` and the
 * entry come from the address, so the sentence is built only when the entry's own state says it: a question closed `answered`
 * for `answered`, closed `withdrawn` for `withdrawn`, an entry with its text removed for `removed`. Anything else, a missing
 * entry, a repeated or unknown `done`, says nothing.
 */
export function threadNote(entry: Pick<ThreadEntry, 'number' | 'kind' | 'closed' | 'removed' | 'decision'> | null, done: unknown): string | null {
  if (!entry) return null
  if (done === 'answered' && entry.kind === 'question' && entry.closed?.how === 'answered' && entry.closed.answerNumber !== null) {
    return `m${entry.number} is answered by m${entry.closed.answerNumber}.`
  }
  if (done === 'withdrawn' && (entry.kind === 'question' || entry.kind === 'decision') && entry.closed?.how === 'withdrawn') return `m${entry.number} is withdrawn.`
  if (done === 'picked' && entry.kind === 'decision' && entry.closed?.how === 'picked') {
    const state = decisionState({ blocking: false, closed: entry.closed, decision: entry.decision })
    if (state.open || state.how !== 'picked' || state.option === null) return `m${entry.number} is decided.`
    return `m${entry.number} is decided: option ${state.option}${state.label !== null ? `, ${state.label}` : ''}.`
  }
  if (done === 'removed' && entry.removed) return `The text of m${entry.number} is removed.`
  return null
}

/**
 * The sentence on the Decisions page after a pick from it: a fact read from the entry the address names, or null. The address
 * only names the project, the card and the entry; the sentence is built when the entry itself is a Decision that was picked
 * ("m9 on #12 in Alpha is decided: option 2."; the project is named because two projects can both have an m9 on #12, and it is read by the page, so a project the viewer cannot see says nothing). A missing entry, a question, or a Decision that is not picked says nothing.
 */
export function inboxNote(entry: Pick<ThreadEntry, 'number' | 'kind' | 'closed' | 'decision'> | null, card: number, project: string | null): string | null {
  if (!entry || project === null || entry.kind !== 'decision' || entry.closed?.how !== 'picked') return null
  const state = decisionState({ blocking: false, closed: entry.closed, decision: entry.decision })
  if (state.open || state.how !== 'picked' || state.option === null) return `m${entry.number} on #${card} in ${project} is decided.`
  return `m${entry.number} on #${card} in ${project} is decided: option ${state.option}.`
}

export type AddresseeOptions = {
  roles: { value: string; label: string }[]
  people: { value: string; label: string }[]
}

/** The options of the "Question for" select: `role:<id>` and `user:<id>`, with a person's handle, `, agent` for an agent and `(you)`. */
export function addresseeOptions(a: Addressees): AddresseeOptions {
  return {
    roles: a.roles.map((r) => ({ value: `role:${r.id}`, label: r.name })),
    people: a.people.map((p) => ({ value: `user:${p.id}`, label: `${p.displayName} (@${p.handle})${p.kind === 'agent' ? ', agent' : ''}${p.you ? ' (you)' : ''}` })),
  }
}

/** The target of "Waiting on": a person or an agent (with the handle), or a role. */
export type WaitingWho = { kind: 'user'; name: string; handle: string; agent: boolean } | { kind: 'role'; name: string }

/**
 * The sentence of the "Waiting on" sheet, in parts so the page can link the entry and mark who it is: `{who}{lead}{entry}{after}`.
 * A question: "Ana Gomez (@ana) to answer m5."; the stage's role: "Developer, the role that acts in In development."
 */
export function waitingLine(w: WaitingOn, stageName: string): { who: WaitingWho; lead: string; entry: number | null; after: string } {
  const who: WaitingWho =
    w.target.kind === 'user'
      ? { kind: 'user', name: w.target.displayName, handle: w.target.handle, agent: w.target.userKind === 'agent' }
      : { kind: 'role', name: w.target.name }
  if (w.because === 'question' && w.entry !== null) {
    // A target that cannot answer any more is still named, and the sentence says so: "Ana Gomez (@ana), who is disabled, to answer m5."
    const gone = !w.target.inactive ? '' : w.target.kind === 'user' ? ', who is disabled,' : ' (archived role)'
    const verb = w.kind === 'decision' ? ' to pick an option in ' : ' to answer '
    return { who, lead: `${gone}${verb}`, entry: w.entry, after: '.' }
  }
  return { who, lead: `, the role that acts in ${stageName}.`, entry: null, after: '' }
}

/** What kinds of entry hold a card: from all of them (`openHolds` reads it in the same bounded query as the count), not only the rows shown. */
export type Kinds = { questions: boolean; decisions: boolean }
const kindsOf = (open: OpenBlocker[]): Kinds => ({ questions: open.some((o) => o.kind === 'question'), decisions: open.some((o) => o.kind === 'decision') })

const THOUSAND = OPEN_COUNT_CAP.toLocaleString('en-US')

/**
 * The first sentence of the "Waiting on" callout: "Blocking: 3 open items stop Moving forward, Send for approval and Approve until
 * they are answered, picked or withdrawn." The count is `openHolds`' (capped at 1,000: "more than 1,000"). Null when nothing blocks.
 * What ends the hold is named by the kinds that block: questions are answered or withdrawn, Decisions picked or withdrawn.
 */
export function blockingSummary(open: { count: number; capped: boolean }, kinds: Kinds): string | null {
  if (open.count <= 0 && !open.capped) return null
  const { questions, decisions } = kinds
  const end = questions && decisions ? 'answered, picked or withdrawn' : decisions ? 'picked or withdrawn' : 'answered or withdrawn'
  const one = open.count === 1 && !open.capped
  const how = open.capped ? `more than ${THOUSAND} open items stop` : one ? '1 open item stops' : `${open.count.toLocaleString('en-US')} open items stop`
  return `Blocking: ${how} Moving forward, Send for approval and Approve until ${one ? 'it is' : 'they are'} ${end}.`
}

/** The last line of the holds list: "and 2,980 more. The thread lists every entry."; null when every hold is listed. */
export function holdsMoreLine(shown: number, open: { count: number; capped: boolean }): string | null {
  const rest = open.count - shown
  if (open.capped) return 'and many more. The thread lists every entry.'
  return rest > 0 ? `and ${rest.toLocaleString('en-US')} more. The thread lists every entry.` : null
}

/** The first `max` numbers and how many more there are: what the hint and the board's Blocking badge name. */
export function shortNumbers(numbers: number[], max: number): { shown: number[]; more: number } {
  return { shown: numbers.slice(0, max), more: Math.max(numbers.length - max, 0) }
}

/** " and 17 more", or "" when none (the words after the last number). */
export const moreWords = (more: number) => (more > 0 ? ` and ${more.toLocaleString('en-US')} more` : '')

/** "m5, m7, m9 and 17 more": the plain text of `shortNumbers`, for a screen reader on the board's Blocking badge. */
export function shortNumbersText(numbers: number[], max: number): string {
  const { shown, more } = shortNumbers(numbers, max)
  return `${shown.map((n) => `m${n}`).join(', ')}${moreWords(more)}`
}

/**
 * The short hint at the top of the actions panel: "Blocked by m5, m7, m9 and 17 more: see Waiting on." At most `HINT_NUMBERS` numbers
 * (the page links them), then "and N more"; the full list, 20 at most, is in the Waiting on sheet. Null when nothing blocks.
 */
export function blockingHint(facts: BlockingFacts): { lead: string; numbers: number[]; more: string; tail: string } | null {
  if (facts.count <= 0 && !facts.capped) return null
  const numbers = facts.numbers.slice(0, HINT_NUMBERS)
  const rest = facts.count - numbers.length
  const more = facts.capped ? ' and many more' : moreWords(Math.max(rest, 0))
  return { lead: 'Blocked by ', numbers, more, tail: ': see Waiting on.' }
}

/**
 * What the card page says about the holds, from ONE source: `openHolds`' answer (the first 20 rows, the total counted up to 1,000).
 * The numbers (lowest first) and kinds are those of the rows read, the count and `capped` are the total. When the holds could not be
 * read, the card's own list of open numbers stands in, cut to the same 20 and 1,000, so the page never holds more than that.
 */
export type BlockingFacts = { numbers: number[]; kinds: Kinds; count: number; capped: boolean }
export function blockingFacts(
  holds: { items: { number: number; kind: 'question' | 'decision' }[]; count: number; countCapped: boolean; kinds?: Kinds } | null,
  fallback: OpenBlocker[],
): BlockingFacts {
  // `openHolds` always gives the kinds of ALL the open holds; without them (a caller that has only the rows) the rows' own are used.
  if (holds) return { numbers: holds.items.map((h) => h.number), kinds: holds.kinds ?? kindsOf(holds.items), count: holds.count, capped: holds.countCapped }
  const shown = fallback.slice(0, 20)
  return { numbers: shown.map((o) => o.number), kinds: kindsOf(fallback), count: Math.min(fallback.length, OPEN_COUNT_CAP), capped: fallback.length > OPEN_COUNT_CAP }
}

/**
 * The line on a board card: "2 open questions, waiting on Ana Gomez", or "1 open question · 1 open Decision, waiting on Approver".
 * Null with nothing open; names the target only when the wait is on a question or a Decision.
 */
export function boardWaitingLine(open: { questions: number; decisions: number }, waiting: WaitingOn | null): string | null {
  const parts = [
    open.questions > 0 ? `${open.questions} open ${open.questions === 1 ? 'question' : 'questions'}` : null,
    open.decisions > 0 ? `${open.decisions} open ${open.decisions === 1 ? 'Decision' : 'Decisions'}` : null,
  ].filter((p): p is string => p !== null)
  if (parts.length === 0) return null
  const count = parts.join(' · ')
  if (waiting?.because !== 'question') return count
  return `${count}, waiting on ${waiting.target.kind === 'user' ? waiting.target.displayName : waiting.target.name}`
}
