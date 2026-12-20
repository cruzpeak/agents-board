// Who may write cards, who may archive them and who may approve. Pure: no database. Kept in its own module so the
// rules sit in one place; lib/cards/data.ts imports them and re-exports them.

/**
 * Who may write cards (decision 33): the owner, or an agent. PRECONDITION: the caller has already
 * applied `visibleTo` (lib/projects/data.ts) to this row in the same statement, so "an agent" here
 * means an enabled agent that is a member of a project that is not archived. Never call it on a
 * user row that did not come through `visibleTo`. A person who is not the owner is read-only
 * (decision 11). Reads return it as `canManage`.
 */
export function canWriteCards(me: { isOwner: boolean; kind: 'human' | 'agent' }): boolean {
  return me.isOwner || me.kind === 'agent'
}

/** Archiving and restoring a card: the owner only (decision 33). Also needs `canWriteCards`, decided first. */
export function canArchiveCards(me: { isOwner: boolean }): boolean {
  return me.isOwner
}

/**
 * The approver right, next to the write right and nowhere else: the actor may write cards AND is an
 * enabled Approver of the project (`enabledApprovers` in lib/members/data.ts: holds the not archived
 * approver role, user not disabled) AND a person (`users.kind = 'human'`: the spec says no agent can
 * approve, even one that holds the role). Reads return it as `canApprove`.
 */
export function canApproveCards(me: { isOwner: boolean; isApprover: boolean; kind: 'human' | 'agent' }): boolean {
  return canWriteCards(me) && me.kind === 'human' && me.isApprover
}
