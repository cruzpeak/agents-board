// The move rules, as ONE table that `moveCard` (data.ts) and `allowedMoves` (the helper for screens)
// both read. Pure: no database. Safe to import in the browser. Rules are keyed on the eight default
// stage keys; a stage with any other key can be neither source nor target of a hand move.

export const STAGE_KEYS = ['backlog', 'refining', 'awaiting-approval', 'ready', 'in-development', 'in-review', 'qa-on-pre', 'done'] as const
export type StageKey = (typeof STAGE_KEYS)[number]

/** The stages where an approval holds. */
export const APPROVED_STAGES = ['ready', 'in-development', 'in-review', 'qa-on-pre', 'done'] as const satisfies readonly StageKey[]

export const isStageKey = (key: string): key is StageKey => (STAGE_KEYS as readonly string[]).includes(key)
export const isApprovedStage = (key: string): boolean => (APPROVED_STAGES as readonly string[]).includes(key)

export type NotAllowedWhy = 'ready-by-approval' | 'awaiting-from-refining' | 'other'

export type MoveRule =
  /** Same stage: nothing to do. */
  | { kind: 'same' }
  /** Allowed. `clearsApproval` when the card leaves the approved stages for Backlog or Refining. */
  | { kind: 'free'; clearsApproval: boolean }
  /** Backlog to Refining: only while Refining is under its limit. */
  | { kind: 'limit' }
  /** Refining to Awaiting approval: only when the checklist is complete. */
  | { kind: 'checklist' }
  | { kind: 'refused'; why: NotAllowedWhy }

function ruleFor(from: StageKey, to: StageKey): MoveRule {
  if (from === to) return { kind: 'same' }
  // Ready is reached only by approveCard, except from another approved stage.
  if (to === 'ready' && !isApprovedStage(from)) return { kind: 'refused', why: 'ready-by-approval' }
  if (to === 'awaiting-approval') return from === 'refining' ? { kind: 'checklist' } : { kind: 'refused', why: 'awaiting-from-refining' }
  if (from === 'backlog' && to === 'refining') return { kind: 'limit' }
  if (isApprovedStage(from) && isApprovedStage(to)) return { kind: 'free', clearsApproval: false }
  // Back to Refining or Backlog from any stage: free, and not subject to the Refining limit.
  if (to === 'refining' || to === 'backlog') return { kind: 'free', clearsApproval: isApprovedStage(from) }
  return { kind: 'refused', why: 'other' }
}

/** The whole table: RULES[from][to]. */
export const MOVE_RULES: Record<StageKey, Record<StageKey, MoveRule>> = Object.fromEntries(
  STAGE_KEYS.map((from) => [from, Object.fromEntries(STAGE_KEYS.map((to) => [to, ruleFor(from, to)]))]),
) as Record<StageKey, Record<StageKey, MoveRule>>

/** The rule for a move by hand, or null when either key is not one of the eight (never allowed). */
export function moveRule(from: string, to: string): MoveRule | null {
  return isStageKey(from) && isStageKey(to) ? MOVE_RULES[from][to] : null
}

export type MoveOption = { key: string; name: string; depends: 'limit' | 'checklist' | null }

/**
 * The stages a card in `currentKey` may be moved to by hand, in the order given, each marked with what
 * the move depends on (the Refining limit or the checklist). Reads the same table as `moveCard`.
 */
export function allowedMoves(currentKey: string, stages: readonly { key: string; name: string }[]): MoveOption[] {
  const options: MoveOption[] = []
  for (const s of stages) {
    const rule = moveRule(currentKey, s.key)
    if (!rule || rule.kind === 'same' || rule.kind === 'refused') continue
    options.push({ key: s.key, name: s.name, depends: rule.kind === 'limit' || rule.kind === 'checklist' ? rule.kind : null })
  }
  return options
}

// ---------------------------------------------------------------- the handoff of a move (decision 17)

/** The handoff texts an agent's move must carry, in the order a refusal names them. `changesMade` stays optional. */
export const HANDOFF_FIELDS = ['note', 'verified', 'notVerified', 'nextStep'] as const
export type HandoffField = (typeof HANDOFF_FIELDS)[number]

/**
 * Whether a text has a character a reader can see. White space, the format characters (`Cf`: zero-width space and joiner, word
 * joiner, the direction marks) and the blank fillers that are neither of those (U+2800 braille blank, U+115F, U+1160, U+3164 and
 * U+FFA0 Hangul fillers) are not visible. Thread bodies use `[^\s\p{Cf}]`, which lets the fillers through; a handoff text is
 * stricter.
 */
export const hasVisibleCharacter = (text: string): boolean => /[^\s\p{Cf}\u2800\u115F\u1160\u3164\uFFA0]/u.test(text)

/**
 * The handoff fields a move by this actor still needs. A person's move needs none, so the answer is `[]`. An agent's
 * move needs a summary (`note`), what was verified, what was not and the next step: each with a visible character (a text of
 * white space or invisible characters counts as empty). The check is on the moves by hand only; approve, send back, create and the return by an
 * edit ask nobody for fields.
 */
export function missingHandoffFields(
  actorKind: 'human' | 'agent',
  handoff: Partial<Record<HandoffField, string | null | undefined>>,
): HandoffField[] {
  if (actorKind !== 'agent') return []
  return HANDOFF_FIELDS.filter((f) => !hasVisibleCharacter(handoff[f] ?? ''))
}

// ---------------------------------------------------------------- forward moves and open items

/** Whether a move is forward: the target stage's position is strictly higher than the source's. Equal or lower is not. */
export const isForward = (fromPosition: number, toPosition: number): boolean => toPosition > fromPosition

/** The kinds of entry that can be open (waiting for an answer or a pick). */
export const OPEN_ITEM_KINDS = ['question', 'decision'] as const
export type OpenItemKind = (typeof OPEN_ITEM_KINDS)[number]

/** `inactive`: the user is disabled or the role is archived, so nobody can answer for it (it is still named: the card is stuck). */
export type WaitingTarget =
  | { kind: 'user'; id: string; displayName: string; handle: string; userKind: 'human' | 'agent'; inactive: boolean }
  | { kind: 'role'; id: string; key: string; name: string; inactive: boolean }

/**
 * Who a card waits on, and why: the addressee of its oldest open question or Decision, else the acting role of its stage.
 * `kind` is the kind of that open item, null when it is the stage.
 */
export type WaitingOn = { because: 'question' | 'stage'; kind: OpenItemKind | null; entry: number | null; target: WaitingTarget }

/**
 * "Waiting on" (SPEC section 6, Tags and notifications). An archived card waits on nobody. With an open item
 * (`oldestOpen`: the lowest entry number among the open ones, blocking or not) it is the item's addressee. With none
 * open, or an open item that has no addressee, it is the acting role of the card's stage. With neither, null.
 */
export function waitingOn(
  oldestOpen: { number: number; kind: OpenItemKind; target: WaitingTarget | null } | null,
  stageRole: { id: string; key: string; name: string; inactive?: boolean } | null,
  archived: boolean,
): WaitingOn | null {
  if (archived) return null
  if (oldestOpen?.target) return { because: 'question', kind: oldestOpen.kind, entry: oldestOpen.number, target: oldestOpen.target }
  if (stageRole) return { because: 'stage', kind: null, entry: null, target: { kind: 'role', ...stageRole, inactive: stageRole.inactive ?? false } }
  return null
}

/**
 * Whether a card's "Waiting on" names this agent (`specs/features/agents.md`, `waiting=me`): the user itself, or a role it holds that is
 * not archived (`heldRoleIds`). Never an inactive target, and never a Decision (an agent never picks an option, decision 33).
 */
export function waitsOnMe(w: WaitingOn | null, actorId: string, heldRoleIds: ReadonlySet<string>): boolean {
  if (!w || w.target.inactive || w.kind === 'decision') return false
  return w.target.kind === 'user' ? w.target.id === actorId : heldRoleIds.has(w.target.id)
}
