import { APPROVER_KEY } from '@/lib/members/data'
import type { Hold, ThreadPerson } from './data'

// Who can lift each hold of a card (specs/features/threads.md, "Waiting on on the page"): a pure function of `openHolds`' answer, so
// the card page says, per open blocking question or Decision, who can answer or pick it and who can withdraw it. Server side only
// (the Approver key lives in lib/members/data.ts); the thread's forms, which run in the browser, never import it.

/** A person in a hold's line: the viewer ("you"), someone else (a glyph, a name), or a role or a rule written in words. */
export type HoldWho =
  | { kind: 'you' }
  | { kind: 'member'; name: string; agent: boolean; disabled: boolean; owner: boolean }
  /** The owner, who can always answer and withdraw (decision 34), named for a viewer who is not him. */
  | { kind: 'owner' }
  /** A role as the addressee ("to Developer", with " (archived role)" when it is archived). */
  | { kind: 'role'; name: string; archived: boolean }
  /** A role as the people who can answer ("Developer (role)"). */
  | { kind: 'holders'; name: string }
  /** The Approver rule in words, "a person with the Approver role", with " (you)" when the viewer is one. */
  | { kind: 'approver'; you: boolean }
  /** Nobody can: the people it names are disabled or the role is archived (the owner can still, and is then "you" or "the owner"). */
  | { kind: 'none' }

/** One row of the holds list, in parts so the page can link the entry and draw the glyphs. */
export type HoldRow = {
  number: number
  kind: 'question' | 'decision'
  from: HoldWho
  /** Who a question is put to; null for a Decision. */
  to: HoldWho | null
  /** "Answer" for a question, "Pick" for a Decision. */
  verb: 'Answer' | 'Pick'
  /** Who can answer or pick, in the order they are said. */
  lifts: HoldWho[]
  withdraw: HoldWho[]
}

const who = (p: ThreadPerson, viewerId: string | null, disabled: boolean, owner: boolean): HoldWho =>
  p.id === viewerId ? { kind: 'you' } : { kind: 'member', name: p.displayName, agent: p.kind === 'agent', disabled, owner }
const isYou = (w: HoldWho) => w.kind === 'you'

/**
 * The owner can always answer a question and withdraw a question or a Decision (decision 34), whatever the rest of the list says. For a
 * viewer who is not him the list names him ("the owner"), unless it already does (he is the asker or the addressee), and a list that
 * would have been empty is no longer. For the owner as viewer the list is as it is: "you" is in it when `youCan` says so.
 */
const withOwner = (list: HoldWho[], viewerIsOwner: boolean): HoldWho[] => {
  if (viewerIsOwner || list.some((w) => w.kind === 'member' && w.owner && !w.disabled)) return list
  return [...list.filter((w) => w.kind !== 'none'), { kind: 'owner' }]
}
/** A list of people who can act; "no one" when it is empty. */
const orNone = (l: HoldWho[]): HoldWho[] => (l.length > 0 ? l : [{ kind: 'none' }])

/**
 * One hold of a card, as the people who can lift it. The facts come only from `Hold` (`addressee`, `askedBy`, `youCan` and whether
 * the asker or the addressed user is disabled or the owner and the addressed role archived, all columns `openHolds` already reads),
 * which it computes with the rule functions the writes call; no right is derived here except the one the rules state outright: the
 * owner can always answer and withdraw (decision 34), so a viewer who is not the owner reads "the owner" in those lists. "You" replaces
 * the viewer's own name; the viewer is added to a list only when `youCan` says they can. A disabled member and an archived role are
 * marked and are not among the people who can act. A question to the Approver role reads "Answer: you" for someone who can answer it
 * and "a person with the Approver role" for someone who cannot; a Decision names the rule and adds " (you)". **Known limit:** a role
 * that is not archived but that nobody holds still reads "Developer (role)": telling it would be one more query on the card page's path.
 */
export function holdLine(hold: Hold, viewerId: string | null, viewerIsOwner = false): HoldRow {
  const from = who(hold.askedBy, viewerId, hold.askedByDisabled, hold.askedByOwner)
  const asker: HoldWho[] = isYou(from) ? [from] : hold.askedByDisabled ? [] : [from]
  const withdraw = orNone(withOwner(hold.youCan.withdraw && !isYou(from) ? [...asker, { kind: 'you' }] : asker, viewerIsOwner))
  if (hold.kind === 'decision') {
    const pick = 'pick' in hold.youCan ? hold.youCan.pick : false
    return { number: hold.number, kind: 'decision', from, to: null, verb: 'Pick', lifts: [{ kind: 'approver', you: pick }], withdraw }
  }
  const canAnswer = 'answer' in hold.youCan ? hold.youCan.answer : false
  const a = hold.addressee
  if (a.kind === 'user') {
    const to = who(a.user, viewerId, a.disabled, a.owner)
    const named: HoldWho[] = isYou(to) || !a.disabled ? [to] : []
    const lifts = orNone(withOwner(canAnswer && !isYou(to) ? [...named, { kind: 'you' }] : named, viewerIsOwner))
    return { number: hold.number, kind: 'question', from, to, verb: 'Answer', lifts, withdraw }
  }
  const to: HoldWho = { kind: 'role', name: a.role.name, archived: a.archived }
  const you: HoldWho[] = canAnswer ? [{ kind: 'you' }] : []
  let lifts: HoldWho[]
  if (a.archived) lifts = you
  else if (a.role.key === APPROVER_KEY) lifts = canAnswer ? you : [{ kind: 'approver', you: false }]
  else lifts = [{ kind: 'holders', name: a.role.name }, ...you]
  return { number: hold.number, kind: 'question', from, to, verb: 'Answer', lifts: orNone(withOwner(lifts, viewerIsOwner)), withdraw }
}
