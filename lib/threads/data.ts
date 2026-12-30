import 'server-only'
import { createHash } from 'node:crypto'
import { and, asc, desc, eq, gt, inArray, isNull, lt, sql, type SQL } from 'drizzle-orm'
import { alias } from 'drizzle-orm/pg-core'
import { writeAudit } from '@/lib/audit'
import { insertEntry } from '@/lib/cards/entries'
import { openProject, visibleProject } from '@/lib/cards/data'
import { parseNumber } from '@/lib/cards/input'
import { openBlockingOf } from '@/lib/cards/open-items'
import { OPEN_ITEM_KINDS } from '@/lib/cards/workflow'
import { canApproveCards } from '@/lib/cards/rights'
import {
  cardDecisionOptions,
  cardEntries,
  cardEntryTags,
  cards,
  cardStageChanges,
  projectMemberRoles,
  projectMembers,
  projectRoles,
  projects,
  projectStages,
  users,
} from '@/lib/db/schema'
import type { Db, Tx } from '@/lib/db/types'
import { APPROVER_KEY } from '@/lib/members/data'
import { OPEN_COUNT_CAP } from '@/lib/notifications/limits'
import { closeEntryItems, closeQuestionItems, notify, type NotifyTarget } from '@/lib/notifications/notify'
import { parseSlug } from '@/lib/members/input'
import { dbFailure, visibleTo, type Actor } from '@/lib/projects/data'
import { parseUuid } from '@/lib/uuid'
import {
  CONTEXT_EMPTY,
  OPTIONS_COUNT,
  parseAnswerInput,
  parseCommentInput,
  parseDecisionInput,
  parseEntryNumber,
  parsePickInput,
  parseQuestionInput,
  parseQuestionToInput,
  type AddresseeRef,
  type ThreadFieldErrors,
} from './input'
import { findTags } from './tags'

// The thread's data layer (specs/features/threads.md). Same conventions as lib/cards/data.ts and lib/members/data.ts: pure
// functions that take the database handle and the acting user, never read the session, and enforce the rules themselves.
//
// - Reading: anyone who can see the project. Unknown, archived or invisible project and unknown card answer `not-found`.
// - Writing a message, a question, an answer or a withdrawal: whoever may write cards (`canWriteCards`: the owner, or an
//   agent that can see the project), on a card that is not archived. Answering a question is narrower (decision 34): the
//   owner, the addressed user, or a holder of the addressed role. Withdrawing one: whoever asked it, or the owner.
// - Removing the text of an entry: the owner only, on any card, an archived one included.
// - Every write is one transaction that first takes the project lock, like every card write (specs/features/cards.md), so
//   a write here and a move or a block of the same project never run at the same time, and two answers to one
//   question are decided one after the other: the second one sees the question closed. Every entry is numbered by
//   `insertEntry` (lib/cards/entries.ts) and writes its audit row in the same transaction. None of it changes the
//   card's version: a message is not content.
// - Order of checks: input (no database) -> access -> card exists -> not archived -> the rest -> write.

export const THREAD_COMMENT = 'thread.comment'
export const THREAD_QUESTION = 'thread.question'
export const THREAD_ANSWER = 'thread.answer'
export const THREAD_WITHDRAW = 'thread.withdraw'
export const THREAD_REMOVE = 'thread.remove'
export const THREAD_DECISION = 'thread.decision'
export const THREAD_PICK = 'thread.pick'
export const THREAD_DECISION_WITHDRAW = 'thread.decision_withdraw'

export type ThreadRefusal =
  | {
      ok: false
      reason:
        | 'forbidden'
        | 'not-found'
        | 'archived'
        | 'bad-addressee'
        | 'not-a-question'
        | 'not-a-decision'
        | 'not-approver'
        | 'no-approver-role'
        | 'already-removed'
        | 'nothing-to-remove'
    }
  /** The question or Decision (`what`) is closed already; `how` says how, or is null when only the database's refusal told us. */
  | { ok: false; reason: 'already-closed'; what: 'question' | 'decision'; how: 'answered' | 'withdrawn' | 'picked' | null }
  | { ok: false; reason: 'invalid'; fields: ThreadFieldErrors }
export type ThreadResult<T> = { ok: true; value: T } | ThreadRefusal

const NOT_FOUND = { ok: false, reason: 'not-found' } as const
const FORBIDDEN = { ok: false, reason: 'forbidden' } as const

/** Who may remove the text of an entry. Not `canWriteCards`: an agent writes cards, but removal stays with the owner (decision 33). */
export function canRemoveEntryText(me: { isOwner: boolean }): boolean {
  return me.isOwner
}

/**
 * Who may answer an open question (decision 34): the owner; else the addressed user; else a holder of the addressed role,
 * except that an agent never answers a question addressed to the Approver role (decision 33: every approval stays with the
 * owner; an answer can clear a blocking question and so open the way to Done, as `pickOption` is refused to an agent).
 * `addressedRoleKey` is the key of the addressed role, which the project fixes at `approver` for that role; the display name
 * can be anything, so the rule never looks at it.
 */
export function canAnswerQuestion(
  me: { id: string; isOwner: boolean; kind: 'human' | 'agent' },
  question: { addressedUserId: string | null; addressedRoleId: string | null },
  holdsAddressedRole: boolean,
  addressedRoleKey: string | null = null,
): boolean {
  if (me.isOwner) return true
  if (question.addressedUserId !== null) return question.addressedUserId === me.id
  if (me.kind === 'agent' && addressedRoleKey === APPROVER_KEY) return false
  return question.addressedRoleId !== null && holdsAddressedRole
}

/** Who may withdraw an open question (decision 34): whoever asked it, or the owner. */
export function canWithdrawQuestion(me: { id: string; isOwner: boolean }, question: { authorUserId: string }): boolean {
  return me.isOwner || question.authorUserId === me.id
}

/** Who may withdraw an open Decision (SPEC section 7): whoever asked it, or the owner. */
export function canWithdrawDecision(me: { id: string; isOwner: boolean }, decision: { authorUserId: string }): boolean {
  return me.isOwner || decision.authorUserId === me.id
}

// ---------------------------------------------------------------- refusals of the database

/** The checks and keys of the options and the messages of the shape triggers (specs/features/threads.md, "Decisions"): all of them are `invalid` options. */
const OPTION_CONSTRAINTS = [
  'card_decision_options_position_check',
  'card_decision_options_label_check',
  'card_decision_options_trade_off_check',
  'card_decision_options_entry_position_key',
  'card_decision_options_one_recommended_idx',
  'card_decision_options_removed_check',
]
const SHAPE_MESSAGES = ['card_decision_options belong to a decision entry', 'a decision has 2 to 4 options and exactly one recommended']

/** The SQLSTATE, constraint and message of a postgres.js error, which Drizzle wraps as `cause`. */
function dbError(error: unknown): { code?: string; constraint?: string; message?: string } {
  const { code, constraint } = dbFailure(error)
  for (let e: unknown = error, i = 0; e && typeof e === 'object' && i < 4; i++) {
    const err = e as { code?: unknown; message?: unknown; cause?: unknown }
    if (typeof err.code === 'string') return { code, constraint, message: typeof err.message === 'string' ? err.message : undefined }
    e = err.cause
  }
  return {}
}

/**
 * The refusal for an error the database raised when the code's own checks did not predict it, or null for any other
 * error (which is rethrown). A forbidden update is refused either by a trigger (SQLSTATE 23001, fixed message) or by a
 * named check (23514), depending on its shape (specs/features/threads.md). Both are handled; so is the unique key that allows
 * one answer per question.
 */
export function refusalFromDbError(error: unknown): ThreadRefusal | null {
  const { code, constraint, message } = dbError(error)
  if (code === '23001') {
    if (message === 'card_entries closing fields are set once') return { ok: false, reason: 'already-closed', what: 'question', how: null }
    if (message === 'card_entries removal fields are set once') return { ok: false, reason: 'already-removed' }
    return null
  }
  if (code === '23514') {
    if (constraint === 'card_entries_body_check' || constraint === 'card_entries_body_required_check') {
      return { ok: false, reason: 'invalid', fields: { body: 'Write something' } }
    }
    if (constraint === 'card_entries_removed_check' || constraint === 'card_entries_removed_body_check') {
      return { ok: false, reason: 'already-removed' }
    }
    if (constraint === 'card_entries_closed_check' || constraint === 'card_entries_closed_answer_check') {
      return { ok: false, reason: 'already-closed', what: 'question', how: null }
    }
    if (constraint === 'card_entries_closed_option_check') return { ok: false, reason: 'already-closed', what: 'decision', how: null }
    if (constraint === 'card_entries_decision_body_check') return invalid({ context: CONTEXT_EMPTY })
    if (constraint && OPTION_CONSTRAINTS.includes(constraint)) return invalid({ options: OPTIONS_COUNT })
    if (message && SHAPE_MESSAGES.includes(message)) return invalid({ options: OPTIONS_COUNT })
    return null
  }
  if (code === '23505' && constraint === 'card_entries_answers_entry_id_key') return { ok: false, reason: 'already-closed', what: 'question', how: 'answered' }
  if (code === '23505' && constraint && OPTION_CONSTRAINTS.includes(constraint)) return invalid({ options: OPTIONS_COUNT })
  return null
}

/** Thrown inside a transaction to abort it with a refusal that was found after something was written. */
class Refused extends Error {
  constructor(readonly refusal: ThreadRefusal) {
    super('refused')
  }
}

// ---------------------------------------------------------------- the frame of a write

type CardRow = typeof cards.$inferSelect
type Ctx = { tx: Tx; actorId: string; actorKind: 'human' | 'agent'; projectId: string; card: CardRow; isOwner: boolean; canApprove: boolean }

/**
 * Transaction, project lock and access, the card exists, and (unless `allowArchived`) is not archived. `ownerOnly` adds the
 * owner right, decided after the lock. `body` does the rest; a refusal thrown as `Refused` aborts the transaction.
 */
async function inCard<T>(
  db: Db,
  actor: Actor,
  rawSlug: string,
  rawNumber: unknown,
  o: { allowArchived?: boolean; ownerOnly?: boolean; needApprover?: boolean },
  body: (ctx: Ctx) => Promise<ThreadResult<T>>,
): Promise<ThreadResult<T>> {
  const slug = parseSlug(rawSlug)
  const number = parseNumber(rawNumber)
  try {
    return await db.transaction(async (tx): Promise<ThreadResult<T>> => {
      const open = slug ? await openProject(tx, actor.id, slug, true, o.needApprover) : NOT_FOUND
      if (!open.ok) return open
      if (o.ownerOnly && !canRemoveEntryText(open)) return FORBIDDEN
      if (number === null) return NOT_FOUND
      const [card] = await tx
        .select()
        .from(cards)
        .where(and(eq(cards.projectId, open.projectId), eq(cards.number, number)))
        .limit(1)
      if (!card) return NOT_FOUND
      if (card.archivedAt !== null && !o.allowArchived) return { ok: false, reason: 'archived' }
      return body({ tx, actorId: actor.id, actorKind: open.kind, projectId: open.projectId, card, isOwner: open.isOwner, canApprove: open.canApprove })
    })
  } catch (error) {
    if (error instanceof Refused) return error.refusal
    const refusal = refusalFromDbError(error)
    if (refusal) return refusal
    throw error
  }
}

const audit = (ctx: Ctx, action: string, details: Record<string, unknown>) =>
  writeAudit(ctx.tx, {
    actorUserId: ctx.actorId,
    action,
    targetType: 'card',
    targetId: ctx.card.id,
    projectId: ctx.projectId,
    // Never the text of an entry: removing it must not leave it behind in the log.
    details: { number: ctx.card.number, ...details },
  })

const invalid = (fields: ThreadFieldErrors): ThreadRefusal => ({ ok: false, reason: 'invalid', fields })

// ---------------------------------------------------------------- tags

export type Tagged = { users: string[]; roles: string[] }

/**
 * Resolves the tags of `text` against the project and stores them for the entry: a candidate that is the handle of a
 * member of the project, or the key of a role of the project that is not archived, becomes a row; anything else stays
 * plain text and stores nothing. A user or role is stored once. Tags can be neither changed nor deleted, so this is
 * called in the transaction that inserts the entry. Returns the handles and keys stored (`tagged`, the public shape) and, for
 * `notify`, one `tag` target per user and role stored (`targets`, internal: they hold ids).
 */
async function storeTags(ctx: Ctx, entryId: string, text: string): Promise<{ tagged: Tagged; targets: NotifyTarget[] }> {
  const candidates = findTags(text)
  if (candidates.length === 0) return { tagged: { users: [], roles: [] }, targets: [] }
  const members = await ctx.tx
    .select({ id: users.id, handle: users.handle })
    .from(projectMembers)
    .innerJoin(users, eq(users.id, projectMembers.userId))
    .where(and(eq(projectMembers.projectId, ctx.projectId), inArray(users.handle, candidates)))
  const roles = await ctx.tx
    .select({ id: projectRoles.id, key: projectRoles.key })
    .from(projectRoles)
    .where(and(eq(projectRoles.projectId, ctx.projectId), inArray(projectRoles.key, candidates), isNull(projectRoles.archivedAt)))
  const rows = [
    ...members.map((m) => ({ projectId: ctx.projectId, entryId, taggedUserId: m.id })),
    ...roles.map((r) => ({ projectId: ctx.projectId, entryId, taggedRoleId: r.id })),
  ]
  if (rows.length > 0) await ctx.tx.insert(cardEntryTags).values(rows)
  return {
    tagged: { users: members.map((m) => m.handle), roles: roles.map((r) => r.key) },
    targets: [
      ...members.map((m): NotifyTarget => ({ cause: 'tag', userId: m.id })),
      ...roles.map((r): NotifyTarget => ({ cause: 'tag', roleId: r.id })),
    ],
  }
}

/** Tells the members the entry reaches (specs/features/threads.md, "Notifications"), in the transaction that wrote it, after the project lock `inCard` took. */
const tell = (ctx: Ctx, entryId: string, targets: NotifyTarget[]) =>
  notify(ctx.tx, { projectId: ctx.projectId, cardId: ctx.card.id, entryId, actorId: ctx.actorId, targets })

// ---------------------------------------------------------------- writing

export type Posted = { entry: number; tagged: Tagged }

/** Posts a comment. Allowed to whoever may write cards, on a card that is not archived. */
export async function postComment(db: Db, actor: Actor, slug: string, cardNumber: unknown, raw: unknown): Promise<ThreadResult<Posted>> {
  const parsed = parseCommentInput(raw)
  if (!parsed.ok) return invalid(parsed.fields)
  return inCard(db, actor, slug, cardNumber, {}, async (ctx) => {
    const { id, number } = await insertEntry(ctx.tx, {
      projectId: ctx.projectId,
      cardId: ctx.card.id,
      kind: 'comment',
      authorUserId: ctx.actorId,
      body: parsed.data.body,
    })
    const { tagged, targets } = await storeTags(ctx, id, parsed.data.body)
    await tell(ctx, id, targets)
    await audit(ctx, THREAD_COMMENT, { entry: number, tags: tagged.users.length + tagged.roles.length })
    return { ok: true, value: { entry: number, tagged } }
  })
}

/** The members of a project who can be addressed: enabled people and agents. Shared by the check and the list, so they cannot drift apart. */
const addressableMembers = (projectId: string) => and(eq(projectMembers.projectId, projectId), isNull(users.disabledAt))
/** The roles of a project who can be addressed: the ones that are not archived. */
const addressableRoles = (projectId: string) => and(eq(projectRoles.projectId, projectId), isNull(projectRoles.archivedAt))

/** True when the user is a member of the project (and not disabled), or the role is one of the project's, not archived. */
async function canBeAddressed(tx: Tx, projectId: string, to: { kind: 'user' | 'role'; id: string }): Promise<boolean> {
  if (to.kind === 'user') {
    const [row] = await tx
      .select({ id: users.id })
      .from(projectMembers)
      .innerJoin(users, eq(users.id, projectMembers.userId))
      .where(and(addressableMembers(projectId), eq(projectMembers.userId, to.id)))
      .limit(1)
    return row !== undefined
  }
  const [row] = await tx
    .select({ id: projectRoles.id })
    .from(projectRoles)
    .where(and(addressableRoles(projectId), eq(projectRoles.id, to.id)))
    .limit(1)
  return row !== undefined
}

export type Addressees = { roles: ThreadRole[]; people: (ThreadPerson & { you: boolean })[] }

/**
 * Who a question can be addressed to, for the writing box: the project's roles that are not archived (by position, then key) and
 * its members who are not disabled, people and agents (by name, then handle), the acting user marked `you`. It uses the same
 * conditions as `askQuestion`, so a listed addressee is accepted and anyone else is `bad-addressee`. Two queries. Read with the
 * viewer's access: an unknown or invisible project is `not-found`.
 */
export async function listAddressees(db: Db, actor: Actor, slug: string): Promise<{ ok: true; value: Addressees } | { ok: false; reason: 'not-found' }> {
  const project = await visibleProject(db, actor.id, slug)
  if (!project) return NOT_FOUND
  const [roleRows, memberRows] = await Promise.all([
    db
      .select({ id: projectRoles.id, key: projectRoles.key, name: projectRoles.name })
      .from(projectRoles)
      .where(addressableRoles(project.id))
      .orderBy(asc(projectRoles.position), asc(projectRoles.key)),
    db
      .select({ id: users.id, displayName: users.displayName, handle: users.handle, kind: users.kind })
      .from(projectMembers)
      .innerJoin(users, eq(users.id, projectMembers.userId))
      .where(addressableMembers(project.id))
      .orderBy(asc(sql`lower(${users.displayName})`), asc(users.handle)),
  ])
  return { ok: true, value: { roles: roleRows, people: memberRows.map((m) => ({ ...m, you: m.id === actor.id })) } }
}

/**
 * Asks a question of exactly one member or one role of the project, optionally blocking. An addressee that is not a
 * member (or is disabled) or a role that is not the project's, or is archived, is `bad-addressee`.
 */
export async function askQuestion(db: Db, actor: Actor, slug: string, cardNumber: unknown, raw: unknown): Promise<ThreadResult<Posted>> {
  const parsed = parseQuestionInput(raw)
  if (!parsed.ok) return invalid(parsed.fields)
  const { body, blocking, to } = parsed.data
  return inCard(db, actor, slug, cardNumber, {}, async (ctx) => {
    if (!(await canBeAddressed(ctx.tx, ctx.projectId, to))) return { ok: false, reason: 'bad-addressee' }
    return writeQuestion(ctx, { body, blocking, to })
  })
}

/** Inserts the question, stores its tags and writes the audit row. The addressee is already known to be one (by `canBeAddressed` or `findAddressee`). */
async function writeQuestion(
  ctx: Ctx,
  q: { body: string; blocking: boolean; to: { kind: 'user' | 'role'; id: string } },
): Promise<ThreadResult<Posted>> {
  const { body, blocking, to } = q
  const { id, number } = await insertEntry(ctx.tx, {
    projectId: ctx.projectId,
    cardId: ctx.card.id,
    kind: 'question',
    authorUserId: ctx.actorId,
    body,
    blocking,
    addressedUserId: to.kind === 'user' ? to.id : null,
    addressedRoleId: to.kind === 'role' ? to.id : null,
  })
  const { tagged, targets } = await storeTags(ctx, id, body)
  await tell(ctx, id, [{ cause: 'question', ...(to.kind === 'user' ? { userId: to.id } : { roleId: to.id }) }, ...targets])
  await audit(ctx, THREAD_QUESTION, { entry: number, to: to.kind, toId: to.id, blocking, tags: tagged.users.length + tagged.roles.length })
  return { ok: true, value: { entry: number, tagged } }
}

/**
 * The addressee named by a handle or a role key, with the same conditions as `canBeAddressed` and `listAddressees`
 * (`addressableMembers`, `addressableRoles`): a member of this project who is not disabled, or a role of this project that is not
 * archived. ONE statement per kind, so an unknown handle and a handle that is not a member take the same path and give the same
 * null. Read under the project lock that `inCard` holds; takes no lock of its own.
 */
async function findAddressee(tx: Tx, projectId: string, to: AddresseeRef): Promise<{ kind: 'user' | 'role'; id: string } | null> {
  if (to.kind === 'user') {
    const [row] = await tx
      .select({ id: users.id })
      .from(projectMembers)
      .innerJoin(users, eq(users.id, projectMembers.userId))
      .where(and(addressableMembers(projectId), eq(users.handle, to.handle)))
      .limit(1)
    return row ? { kind: 'user', id: row.id } : null
  }
  const [row] = await tx
    .select({ id: projectRoles.id })
    .from(projectRoles)
    .where(and(addressableRoles(projectId), eq(projectRoles.key, to.key)))
    .limit(1)
  return row ? { kind: 'role', id: row.id } : null
}

/**
 * Asks a question of the member or role named by handle or key (the REST API's way; it has no ids). A name that is not an
 * addressee of the project is `bad-addressee`, whatever the reason: unknown, not a member, disabled, archived. The lookup runs
 * after the project lock, so a member removed or disabled while the call waited is seen.
 */
export async function askQuestionTo(db: Db, actor: Actor, slug: string, cardNumber: unknown, raw: unknown): Promise<ThreadResult<Posted>> {
  const parsed = parseQuestionToInput(raw)
  if (!parsed.ok) return invalid(parsed.fields)
  const { body, blocking, to } = parsed.data
  return inCard(db, actor, slug, cardNumber, {}, async (ctx) => {
    const found = await findAddressee(ctx.tx, ctx.projectId, to)
    if (found === null) return { ok: false, reason: 'bad-addressee' }
    return writeQuestion(ctx, { body, blocking, to: found })
  })
}

type OpenRow = {
  id: string
  number: number
  kind: string
  authorUserId: string
  addressedUserId: string | null
  addressedRoleId: string | null
  closedAt: Date | null
  closedHow: 'answered' | 'withdrawn' | 'picked' | null
}

/**
 * An entry of this card by its number, if it is an open question (`what` 'question') or an open Decision. Anything else is the
 * refusal to give: an entry number that is not in this card is not a question or a Decision either (`not-found` would show the
 * card's 404).
 */
async function openTarget(ctx: Ctx, number: number, what: 'question' | 'decision'): Promise<{ ok: true; target: OpenRow } | ThreadRefusal> {
  const [q] = await ctx.tx
    .select({ id: cardEntries.id, number: cardEntries.number, kind: cardEntries.kind, authorUserId: cardEntries.authorUserId, addressedUserId: cardEntries.addressedUserId, addressedRoleId: cardEntries.addressedRoleId, closedAt: cardEntries.closedAt, closedHow: cardEntries.closedHow })
    .from(cardEntries)
    .where(and(eq(cardEntries.cardId, ctx.card.id), eq(cardEntries.number, number)))
    .limit(1)
  if (!q || q.kind !== what) return { ok: false, reason: what === 'question' ? 'not-a-question' : 'not-a-decision' }
  if (q.closedAt !== null) return { ok: false, reason: 'already-closed', what, how: q.closedHow }
  return { ok: true, target: q }
}

/** The key of `roleId` when the actor holds it in this project and the role is not archived, else null. Read after the project lock. */
async function heldRoleKey(ctx: Ctx, roleId: string): Promise<string | null> {
  const [row] = await ctx.tx
    .select({ key: projectRoles.key })
    .from(projectMemberRoles)
    .innerJoin(projectMembers, eq(projectMembers.id, projectMemberRoles.memberId))
    .innerJoin(projectRoles, eq(projectRoles.id, projectMemberRoles.roleId))
    .where(
      and(
        eq(projectMemberRoles.projectId, ctx.projectId),
        eq(projectMembers.projectId, ctx.projectId),
        eq(projectMembers.userId, ctx.actorId),
        eq(projectMemberRoles.roleId, roleId),
        eq(projectRoles.projectId, ctx.projectId),
        isNull(projectRoles.archivedAt),
      ),
    )
    .limit(1)
  return row?.key ?? null
}

const openQuestion = async (ctx: Ctx, number: number): Promise<{ ok: true; question: OpenRow } | ThreadRefusal> => {
  const r = await openTarget(ctx, number, 'question')
  return r.ok ? { ok: true, question: r.target } : r
}

/** Closes the question or Decision in the transaction that wrote the reason; zero rows means somebody closed it first. */
async function closeEntry(
  ctx: Ctx,
  id: string,
  what: 'question' | 'decision',
  close: { how: 'answered'; answerId: string } | { how: 'withdrawn' } | { how: 'picked'; optionId: string },
): Promise<void> {
  const closed = await ctx.tx
    .update(cardEntries)
    .set({
      closedAt: sql`now()`,
      closedByUserId: ctx.actorId,
      closedHow: close.how,
      closedAnswerEntryId: close.how === 'answered' ? close.answerId : null,
      closedOptionId: close.how === 'picked' ? close.optionId : null,
    })
    .where(and(eq(cardEntries.id, id), isNull(cardEntries.closedAt)))
    .returning({ id: cardEntries.id })
  if (closed.length === 0) throw new Refused({ ok: false, reason: 'already-closed', what, how: null })
  // A question that is over is over for everyone it was put to: `acted` for the member who answered, `obsolete` for the rest.
  if (what === 'question') {
    await closeQuestionItems(ctx.tx, {
      cardId: ctx.card.id,
      entryId: id,
      how: close.how === 'answered' ? 'answered' : 'withdrawn',
      actingUserId: ctx.actorId,
    })
  }
}

/**
 * Answers the question `raw.question` (its number in the card). The target must be a question of this card and still
 * open: the answer is inserted and the question closed as answered in one transaction. A second answer, or an answer to a
 * withdrawn question, is `already-closed`; a target that is not a question is `not-a-question`. Who answers (decision 34):
 * the owner, the addressed user, or a holder of the addressed role (a role that is not archived); anyone else is `forbidden`,
 * checked after the target and before anything is written.
 */
export async function answerQuestion(db: Db, actor: Actor, slug: string, cardNumber: unknown, raw: unknown): Promise<ThreadResult<Posted>> {
  const parsed = parseAnswerInput(raw)
  if (!parsed.ok) return invalid(parsed.fields)
  const { question: questionNumber, body } = parsed.data
  return inCard(db, actor, slug, cardNumber, {}, async (ctx) => {
    const target = await openQuestion(ctx, questionNumber)
    if (!target.ok) return target
    const q = target.question
    const key = !ctx.isOwner && q.addressedUserId === null && q.addressedRoleId !== null ? await heldRoleKey(ctx, q.addressedRoleId) : null
    if (!canAnswerQuestion({ id: ctx.actorId, isOwner: ctx.isOwner, kind: ctx.actorKind }, q, key !== null, key)) return FORBIDDEN
    const { id, number } = await insertEntry(ctx.tx, {
      projectId: ctx.projectId,
      cardId: ctx.card.id,
      kind: 'answer',
      authorUserId: ctx.actorId,
      body,
      answersEntryId: target.question.id,
    })
    await closeEntry(ctx, target.question.id, 'question', { how: 'answered', answerId: id })
    const { tagged, targets } = await storeTags(ctx, id, body)
    await tell(ctx, id, [{ cause: 'answer', userId: q.authorUserId }, ...targets])
    await audit(ctx, THREAD_ANSWER, { entry: number, question: questionNumber, tags: tagged.users.length + tagged.roles.length })
    return { ok: true, value: { entry: number, tagged } }
  })
}

/** Withdraws the open question numbered `rawQuestion`: whoever asked it, or the owner (`forbidden` for anyone else). A closed question is `already-closed`. */
export async function withdrawQuestion(db: Db, actor: Actor, slug: string, cardNumber: unknown, rawQuestion: unknown): Promise<ThreadResult<{ question: number }>> {
  const parsed = parseEntryNumber(rawQuestion, 'question')
  if (!parsed.ok) return invalid(parsed.fields)
  return inCard(db, actor, slug, cardNumber, {}, async (ctx) => {
    const target = await openQuestion(ctx, parsed.data)
    if (!target.ok) return target
    if (!canWithdrawQuestion({ id: ctx.actorId, isOwner: ctx.isOwner }, target.question)) return FORBIDDEN
    await closeEntry(ctx, target.question.id, 'question', { how: 'withdrawn' })
    // Decision 49: the asker hears of a withdrawal by someone else (`notify` drops the actor, so a self-withdrawal tells nobody).
    // The insert cannot meet a row (asker, this entry) under `notifications_user_entry_key`: the only other calls on this entry
    // are the one that wrote it (actor = asker, dropped), for a Decision a pick, and the removal of an open entry's text
    // (decision 55); each closes the entry first, and the project lock serializes them (specs/features/threads.md,
    // "Notifications"). Tests pin every combination.
    await tell(ctx, target.question.id, [{ cause: 'withdrawn', userId: target.question.authorUserId }])
    await audit(ctx, THREAD_WITHDRAW, { question: parsed.data })
    return { ok: true, value: { question: parsed.data } }
  })
}

// ---------------------------------------------------------------- Decisions

/** The project's Approver role, when it exists and is not archived. */
async function approverRole(tx: Tx, projectId: string): Promise<string | null> {
  const [role] = await tx
    .select({ id: projectRoles.id })
    .from(projectRoles)
    .where(and(eq(projectRoles.projectId, projectId), eq(projectRoles.key, APPROVER_KEY), isNull(projectRoles.archivedAt)))
    .limit(1)
  return role?.id ?? null
}

/**
 * Asks a Decision of the project's Approver role: the context (Markdown, up to 2,000 characters), 2 to 4 options, each with a
 * label and a trade-off, one of them recommended, and whether it blocks. Allowed to whoever may write cards (`canWriteCards`),
 * on a card that is not archived; the project must have an Approver role that is not archived (`no-approver-role`). One
 * transaction writes the entry, its options (positions from 1) and the tags of the context (the options are not tagged);
 * the database checks the shape of the Decision at commit.
 */
export async function openDecision(db: Db, actor: Actor, slug: string, cardNumber: unknown, raw: unknown): Promise<ThreadResult<Posted>> {
  const parsed = parseDecisionInput(raw)
  if (!parsed.ok) return invalid(parsed.fields)
  const { context, blocking, options, recommended } = parsed.data
  return inCard(db, actor, slug, cardNumber, {}, async (ctx) => {
    const roleId = await approverRole(ctx.tx, ctx.projectId)
    if (!roleId) return { ok: false, reason: 'no-approver-role' }
    const { id, number } = await insertEntry(ctx.tx, {
      projectId: ctx.projectId,
      cardId: ctx.card.id,
      kind: 'decision',
      authorUserId: ctx.actorId,
      body: context,
      blocking,
      addressedRoleId: roleId,
    })
    await ctx.tx.insert(cardDecisionOptions).values(
      options.map((o, i) => ({
        projectId: ctx.projectId,
        cardId: ctx.card.id,
        entryId: id,
        position: i + 1,
        label: o.label,
        tradeOff: o.tradeOff,
        recommended: i + 1 === recommended,
      })),
    )
    const { tagged, targets } = await storeTags(ctx, id, context)
    // The tags only: the Approver role's own list is the Decisions page (`docs/product/decisions.md`, decision 47: no item for the Decision itself).
    await tell(ctx, id, targets)
    await audit(ctx, THREAD_DECISION, { entry: number, blocking, options: options.length, recommended, tags: tagged.users.length + tagged.roles.length })
    return { ok: true, value: { entry: number, tagged } }
  })
}

/**
 * Picks option `raw.option` (a position, 1 to 4) of the open Decision `raw.decision` (its number in the card), closing it as
 * picked. Only a person who holds the Approver role of the project (`canApproveCards`: an agent never picks, even one holding
 * the role) and may write cards: anyone else who can write is `not-approver`. The card must not be archived. The target must
 * be a Decision of this card (`not-a-decision`), open (`already-closed`, with how it was closed), and have that option
 * (`invalid` `option`). It writes no new entry: the closing is the record. Two picks at once are decided one after the other
 * by the project lock, so the second one is `already-closed`.
 */
export async function pickOption(db: Db, actor: Actor, slug: string, cardNumber: unknown, raw: unknown): Promise<ThreadResult<{ decision: number; option: number }>> {
  const parsed = parsePickInput(raw)
  if (!parsed.ok) return invalid(parsed.fields)
  const { decision, option } = parsed.data
  return inCard(db, actor, slug, cardNumber, { needApprover: true }, async (ctx) => {
    if (!ctx.canApprove) return { ok: false, reason: 'not-approver' }
    const target = await openTarget(ctx, decision, 'decision')
    if (!target.ok) return target
    const [chosen] = await ctx.tx
      .select({ id: cardDecisionOptions.id, recommended: cardDecisionOptions.recommended })
      .from(cardDecisionOptions)
      .where(and(eq(cardDecisionOptions.entryId, target.target.id), eq(cardDecisionOptions.position, option)))
      .limit(1)
    if (!chosen) return invalid({ option: 'Choose an option' })
    await closeEntry(ctx, target.target.id, 'decision', { how: 'picked', optionId: chosen.id })
    // A pick writes no entry (decision 27): the asker's item points at the Decision's own entry.
    await tell(ctx, target.target.id, [{ cause: 'decision_picked', userId: target.target.authorUserId }])
    await audit(ctx, THREAD_PICK, { decision, option, recommended: chosen.recommended })
    return { ok: true, value: { decision, option } }
  })
}

/**
 * Withdraws the open Decision numbered `rawDecision`, closing it as withdrawn, no option picked. Whoever asked it, or the owner
 * (SPEC section 7): anyone else is `forbidden` (an agent may withdraw its own Decision and nobody else's). The card must not be
 * archived. A target that is not a Decision is `not-a-decision`, a closed one `already-closed`.
 */
export async function withdrawDecision(db: Db, actor: Actor, slug: string, cardNumber: unknown, rawDecision: unknown): Promise<ThreadResult<{ decision: number }>> {
  const parsed = parseEntryNumber(rawDecision, 'decision')
  if (!parsed.ok) return invalid(parsed.fields)
  return inCard(db, actor, slug, cardNumber, {}, async (ctx) => {
    const target = await openTarget(ctx, parsed.data, 'decision')
    if (!target.ok) return target
    if (!canWithdrawDecision({ id: ctx.actorId, isOwner: ctx.isOwner }, target.target)) return FORBIDDEN
    await closeEntry(ctx, target.target.id, 'decision', { how: 'withdrawn' })
    // Decision 49, as in `withdrawQuestion`: the asker hears of it unless the asker withdrew it.
    await tell(ctx, target.target.id, [{ cause: 'withdrawn', userId: target.target.authorUserId }])
    await audit(ctx, THREAD_DECISION_WITHDRAW, { decision: parsed.data })
    return { ok: true, value: { decision: parsed.data } }
  })
}

/**
 * Removes the text of entry `rawEntry`: owner only, on any card (an archived one too). One update sets `removed_at` and
 * `removed_by_user_id` and clears the body; for an open question or Decision it also closes it as withdrawn in that update and tells its asker (decision 55). For a
 * handoff it clears the five text fields of its stage change (`note`, `verified`, `not_verified`, `changes_made`,
 * `next_step`) and marks the entry removed. For a Decision it also clears the label and the trade-off of its options, and an open one is withdrawn. An entry that holds no text is `nothing-to-remove`, one removed before is
 * `already-removed`. Removing a "blocked" event's reason does not touch `cards.blocked_reason`.
 */
export async function removeEntryText(
  db: Db,
  actor: Actor,
  slug: string,
  cardNumber: unknown,
  rawEntry: unknown,
): Promise<ThreadResult<{ entry: number; withdrew: boolean }>> {
  const parsed = parseEntryNumber(rawEntry)
  if (!parsed.ok) return invalid(parsed.fields)
  return inCard(db, actor, slug, cardNumber, { allowArchived: true, ownerOnly: true }, async (ctx) => {
    const [entry] = await ctx.tx
      .select({
        id: cardEntries.id,
        kind: cardEntries.kind,
        authorUserId: cardEntries.authorUserId,
        body: cardEntries.body,
        removedAt: cardEntries.removedAt,
        closedAt: cardEntries.closedAt,
        stageChangeId: cardEntries.stageChangeId,
      })
      .from(cardEntries)
      .where(and(eq(cardEntries.cardId, ctx.card.id), eq(cardEntries.number, parsed.data)))
      .limit(1)
    if (!entry) return invalid({ entry: 'There is no such entry' })
    if (entry.removedAt !== null) return { ok: false, reason: 'already-removed' }

    let holdsText = entry.body !== null
    if (entry.kind === 'decision') {
      // A Decision also holds the text of its options.
      const [held] = await ctx.tx
        .select({ n: sql<number>`count(*)::int` })
        .from(cardDecisionOptions)
        .where(and(eq(cardDecisionOptions.entryId, entry.id), sql`${cardDecisionOptions.label} is not null`))
      holdsText = holdsText || (held?.n ?? 0) > 0
    }
    if (entry.stageChangeId !== null) {
      const [sc] = await ctx.tx
        .select({ note: cardStageChanges.note, verified: cardStageChanges.verified, notVerified: cardStageChanges.notVerified, changesMade: cardStageChanges.changesMade, nextStep: cardStageChanges.nextStep })
        .from(cardStageChanges)
        .where(eq(cardStageChanges.id, entry.stageChangeId))
      holdsText = Object.values(sc!).some((v) => v !== null)
    }
    if (!holdsText) return { ok: false, reason: 'nothing-to-remove' }

    if (entry.stageChangeId !== null) {
      await ctx.tx
        .update(cardStageChanges)
        .set({ note: null, verified: null, notVerified: null, changesMade: null, nextStep: null })
        .where(eq(cardStageChanges.id, entry.stageChangeId))
    }
    if (entry.kind === 'decision') {
      await ctx.tx
        .update(cardDecisionOptions)
        .set({ label: null, tradeOff: null })
        .where(and(eq(cardDecisionOptions.entryId, entry.id), sql`${cardDecisionOptions.label} is not null`))
    }
    const withdrew = (entry.kind === 'question' || entry.kind === 'decision') && entry.closedAt === null
    await ctx.tx
      .update(cardEntries)
      .set({
        body: null,
        removedAt: sql`now()`,
        removedByUserId: ctx.actorId,
        ...(withdrew ? { closedAt: sql`now()`, closedByUserId: ctx.actorId, closedHow: 'withdrawn' as const } : {}),
      })
      .where(eq(cardEntries.id, entry.id))
    // The text is gone, so is every item that pointed at it (the question items of a withdrawn question included), except a
    // `withdrawn` item (decision 55; `closeEntryItems` skips it).
    await closeEntryItems(ctx.tx, { cardId: ctx.card.id, entryId: entry.id })
    // Decision 55: removing the text of an OPEN question or Decision withdraws it, and the asker is told as for any withdrawal
    // (nobody when the owner is the asker; `notify` drops the actor). Written after `closeEntryItems` (which leaves a
    // `withdrawn` item alone, so the order of the two does not decide whether the item survives). The order against the entry
    // UPDATE does not matter either: `withdrawnBy` is read at list time from `closed_by_user_id`. The removal is a fourth call on the entry that closes it under the project lock, so
    // `(asker, entry)` still meets no existing row. A closed entry writes nothing.
    if (withdrew) await tell(ctx, entry.id, [{ cause: 'withdrawn', userId: entry.authorUserId }])
    await audit(ctx, THREAD_REMOVE, { entry: parsed.data, kind: entry.kind, withdrew })
    return { ok: true, value: { entry: parsed.data, withdrew } }
  })
}

// ---------------------------------------------------------------- reading

export type ThreadPerson = { id: string; displayName: string; handle: string; kind: 'human' | 'agent' }
export type ThreadRole = { id: string; key: string; name: string }
export type ThreadStage = { key: string; name: string }

export type DecisionOption = { position: number; label: string | null; tradeOff: string | null; recommended: boolean }

export type ThreadEntry = {
  id: string
  number: number
  kind: 'comment' | 'question' | 'answer' | 'decision' | 'handoff' | 'event'
  at: Date
  author: ThreadPerson
  /** The text; null when it was removed (see `removed`) and for entries that have none (a handoff, most events). */
  body: string | null
  removed: { at: Date; by: ThreadPerson } | null
  /** A question's addressee. */
  addressee: { kind: 'user'; user: ThreadPerson } | { kind: 'role'; role: ThreadRole } | null
  blocking: boolean
  /** A question's or Decision's closing: when, by whom, how, the number of the answer when it was answered, the position of the option when it was picked. */
  closed: { at: Date; by: ThreadPerson; how: 'answered' | 'withdrawn' | 'picked'; answerNumber: number | null; optionPosition: number | null } | null
  /** A Decision's options by position; null for any other entry. Label and trade-off are null once the text was removed. */
  decision: { options: DecisionOption[] } | null
  /** An answer's question, by number. */
  answersNumber: number | null
  handoff: {
    kind: 'create' | 'move' | 'approve' | 'send_back' | 'edit_return'
    fromStage: ThreadStage | null
    toStage: ThreadStage
    fromRole: ThreadRole | null
    toRole: ThreadRole | null
    note: string | null
    verified: string | null
    notVerified: string | null
    changesMade: string | null
    nextStep: string | null
    cardVersion: number
  } | null
  event: { type: 'blocked' | 'unblocked' | 'archived' | 'restored' | 'card_changed'; version: number | null } | null
  tags: { users: ThreadPerson[]; roles: ThreadRole[] }
}

/** Entries on a page of a thread (`loadThread`). */
export const THREAD_PAGE_SIZE = 100
/** Most entries `entriesSince` returns in one answer; `hasMore` says to ask again from the last number. */
export const SINCE_LIMIT = 200

/** `hasApproverRole`: the project has an Approver role that is not archived, so a Decision can be asked. `canPick`: the viewer may pick an option of an open Decision on this card (they hold the Approver role, the card is not archived). */
export type ThreadRead<T> = { ok: true; value: T; canWrite: boolean; canRemove: boolean; canPick: boolean; hasApproverRole: boolean } | { ok: false; reason: 'not-found' | 'invalid'; fields?: ThreadFieldErrors }

/** Turns rows (already in the order to show) into entries; at most seven queries however many rows there are. */
async function hydrate(db: Db, cardId: string, rows: (typeof cardEntries.$inferSelect)[]): Promise<ThreadEntry[]> {
  if (rows.length === 0) return []
  const ids = rows.map((r) => r.id)
  const changeIds = rows.flatMap((r) => (r.stageChangeId ? [r.stageChangeId] : []))
  const changes = changeIds.length
    ? await db.select().from(cardStageChanges).where(and(eq(cardStageChanges.cardId, cardId), inArray(cardStageChanges.id, changeIds)))
    : []
  const tagRows = await db.select().from(cardEntryTags).where(inArray(cardEntryTags.entryId, ids))
  const refIds = rows.flatMap((r) => [r.answersEntryId, r.closedAnswerEntryId].filter((v): v is string => v !== null))
  const refs = refIds.length
    ? await db.select({ id: cardEntries.id, number: cardEntries.number }).from(cardEntries).where(and(eq(cardEntries.cardId, cardId), inArray(cardEntries.id, refIds)))
    : []
  const decisionIds = rows.filter((r) => r.kind === 'decision').map((r) => r.id)
  const optionRows = decisionIds.length
    ? await db.select().from(cardDecisionOptions).where(inArray(cardDecisionOptions.entryId, decisionIds)).orderBy(asc(cardDecisionOptions.position))
    : []
  const optionById = new Map(optionRows.map((o) => [o.id, o.position]))
  const userIds = new Set<string>()
  const roleIds = new Set<string>()
  const stageIds = new Set<string>()
  for (const r of rows) {
    for (const u of [r.authorUserId, r.removedByUserId, r.closedByUserId, r.addressedUserId]) if (u) userIds.add(u)
    if (r.addressedRoleId) roleIds.add(r.addressedRoleId)
  }
  for (const c of changes) {
    for (const s of [c.fromStageId, c.toStageId]) if (s) stageIds.add(s)
    for (const r of [c.fromRoleId, c.toRoleId]) if (r) roleIds.add(r)
  }
  for (const t of tagRows) {
    if (t.taggedUserId) userIds.add(t.taggedUserId)
    if (t.taggedRoleId) roleIds.add(t.taggedRoleId)
  }
  const people = new Map(
    (userIds.size
      ? await db.select({ id: users.id, displayName: users.displayName, handle: users.handle, kind: users.kind }).from(users).where(inArray(users.id, [...userIds]))
      : []
    ).map((u) => [u.id, u as ThreadPerson]),
  )
  const roles = new Map(
    (roleIds.size
      ? await db.select({ id: projectRoles.id, key: projectRoles.key, name: projectRoles.name }).from(projectRoles).where(inArray(projectRoles.id, [...roleIds]))
      : []
    ).map((r) => [r.id, r as ThreadRole]),
  )
  const stages = new Map(
    (stageIds.size
      ? await db.select({ id: projectStages.id, key: projectStages.key, name: projectStages.name }).from(projectStages).where(inArray(projectStages.id, [...stageIds]))
      : []
    ).map((s) => [s.id, { key: s.key, name: s.name }]),
  )
  const changeById = new Map(changes.map((c) => [c.id, c]))
  const numberOf = new Map(refs.map((r) => [r.id, r.number]))
  const person = (id: string) => people.get(id)!

  return rows.map((r): ThreadEntry => {
    const change = r.stageChangeId ? changeById.get(r.stageChangeId) : undefined
    const mine = tagRows.filter((t) => t.entryId === r.id)
    return {
      id: r.id,
      number: r.number,
      kind: r.kind,
      at: r.createdAt,
      author: person(r.authorUserId),
      body: r.body,
      removed: r.removedAt && r.removedByUserId ? { at: r.removedAt, by: person(r.removedByUserId) } : null,
      addressee: r.addressedUserId
        ? { kind: 'user', user: person(r.addressedUserId) }
        : r.addressedRoleId
          ? { kind: 'role', role: roles.get(r.addressedRoleId)! }
          : null,
      blocking: r.blocking,
      closed:
        r.closedAt && r.closedByUserId && r.closedHow
          ? {
              at: r.closedAt,
              by: person(r.closedByUserId),
              how: r.closedHow,
              answerNumber: r.closedAnswerEntryId ? (numberOf.get(r.closedAnswerEntryId) ?? null) : null,
              optionPosition: r.closedOptionId ? (optionById.get(r.closedOptionId) ?? null) : null,
            }
          : null,
      decision:
        r.kind === 'decision'
          ? {
              options: optionRows
                .filter((o) => o.entryId === r.id)
                .map((o) => ({ position: o.position, label: o.label, tradeOff: o.tradeOff, recommended: o.recommended })),
            }
          : null,
      answersNumber: r.answersEntryId ? (numberOf.get(r.answersEntryId) ?? null) : null,
      handoff: change
        ? {
            kind: change.kind,
            fromStage: change.fromStageId ? (stages.get(change.fromStageId) ?? null) : null,
            toStage: stages.get(change.toStageId)!,
            fromRole: change.fromRoleId ? (roles.get(change.fromRoleId) ?? null) : null,
            toRole: change.toRoleId ? (roles.get(change.toRoleId) ?? null) : null,
            note: change.note,
            verified: change.verified,
            notVerified: change.notVerified,
            changesMade: change.changesMade,
            nextStep: change.nextStep,
            cardVersion: change.cardVersion,
          }
        : null,
      event: r.eventType ? { type: r.eventType, version: r.cardVersion } : null,
      tags: {
        users: mine.flatMap((t) => (t.taggedUserId ? [person(t.taggedUserId)] : [])),
        roles: mine.flatMap((t) => (t.taggedRoleId ? [roles.get(t.taggedRoleId)!] : [])),
      },
    }
  })
}

async function readCard(db: Db, actor: Actor, rawSlug: string, rawNumber: unknown) {
  const project = await visibleProject(db, actor.id, rawSlug)
  const number = parseNumber(rawNumber)
  if (!project || number === null) return null
  const [card] = await db
    .select({ id: cards.id, archivedAt: cards.archivedAt, lastEntryNumber: cards.lastEntryNumber })
    .from(cards)
    .where(and(eq(cards.projectId, project.id), eq(cards.number, number)))
    .limit(1)
  return card ? { project, card } : null
}

const clampLimit = (limit: unknown, fallback: number, max: number) =>
  typeof limit === 'number' && Number.isInteger(limit) && limit >= 1 ? Math.min(limit, max) : fallback

export type ThreadPage = {
  /** In number order, oldest first. */
  entries: ThreadEntry[]
  /** True when entries older than the first one shown exist: ask again with `before` set to its number. */
  hasEarlier: boolean
  /** The number of the card's latest entry (0 for none). */
  lastNumber: number
  archived: boolean
}

/**
 * A card's thread in number order: the latest `limit` entries (default 100, at most 500), or, with `before`, the latest
 * ones with a number below it, which is how a screen asks for earlier ones. Read with the viewer's access.
 */
export async function loadThread(
  db: Db,
  actor: Actor,
  slug: string,
  cardNumber: unknown,
  opts: { before?: unknown; limit?: number } = {},
): Promise<ThreadRead<ThreadPage>> {
  const found = await readCard(db, actor, slug, cardNumber)
  if (!found) return NOT_FOUND
  const before = opts.before === undefined ? null : parseNumber(opts.before)
  if (opts.before !== undefined && before === null) return { ok: false, reason: 'invalid', fields: { entry: 'The entry number is not valid' } }
  const limit = clampLimit(opts.limit, THREAD_PAGE_SIZE, 500)
  const where: SQL | undefined = and(eq(cardEntries.cardId, found.card.id), before === null ? undefined : lt(cardEntries.number, before))
  const rows = await db.select().from(cardEntries).where(where).orderBy(desc(cardEntries.number)).limit(limit + 1)
  const page = rows.slice(0, limit).reverse()
  return {
    ok: true,
    canWrite: found.project.canManage && found.card.archivedAt === null,
    canRemove: canRemoveEntryText(found.project),
    canPick: found.project.canApprove && found.card.archivedAt === null,
    hasApproverRole: found.project.hasApproverRole,
    value: {
      entries: await hydrate(db, found.card.id, page),
      hasEarlier: rows.length > limit,
      lastNumber: found.card.lastEntryNumber,
      archived: found.card.archivedAt !== null,
    },
  }
}

export type ThreadSince = { entries: ThreadEntry[]; hasMore: boolean; lastNumber: number }

/**
 * The entries of a card with a number above `since` (0 for all), oldest first, at most `limit` (default 200): what milestone 4's
 * `get_messages` returns. `hasMore` says more exist: ask again with the last number returned. An entry whose text was removed
 * comes back with no text, like on the page.
 */
export async function entriesSince(
  db: Db,
  actor: Actor,
  slug: string,
  cardNumber: unknown,
  since: unknown,
  opts: { limit?: number } = {},
): Promise<ThreadRead<ThreadSince>> {
  const found = await readCard(db, actor, slug, cardNumber)
  if (!found) return NOT_FOUND
  const after = since === 0 || since === '0' ? 0 : parseNumber(since)
  if (after === null) return { ok: false, reason: 'invalid', fields: { entry: 'The entry number is not valid' } }
  const limit = clampLimit(opts.limit, SINCE_LIMIT, 500)
  const rows = await db
    .select()
    .from(cardEntries)
    .where(and(eq(cardEntries.cardId, found.card.id), gt(cardEntries.number, after)))
    .orderBy(asc(cardEntries.number))
    .limit(limit + 1)
  return {
    ok: true,
    canWrite: found.project.canManage && found.card.archivedAt === null,
    canRemove: canRemoveEntryText(found.project),
    canPick: found.project.canApprove && found.card.archivedAt === null,
    hasApproverRole: found.project.hasApproverRole,
    value: { entries: await hydrate(db, found.card.id, rows.slice(0, limit)), hasMore: rows.length > limit, lastNumber: found.card.lastEntryNumber },
  }
}

/**
 * One open blocking question or Decision of a card, with who asked it, who it is put to and what the reader can do about it now.
 * `youCan` is computed by the rule functions the writes themselves call (`canAnswerQuestion`, `canWithdrawQuestion`,
 * `canApproveCards` through `visibleProject`, `canWithdrawDecision`), so it equals what the write then decides on rights. It is a
 * hint: the write decides again, and also looks at the state (an archived card, a closed entry).
 */
export type Hold = {
  number: number
  kind: 'question' | 'decision'
  askedBy: ThreadPerson
  /** The asker is a disabled user: they cannot withdraw it. Read from the row `openHolds` already joins. */
  askedByDisabled: boolean
  /** The asker is the owner (who can always answer and withdraw, decision 34): the page does not name him twice. */
  askedByOwner: boolean
  /** Who it is put to. A user may be disabled and a role archived: then they cannot answer (the page says so, `holdLine`). */
  addressee: { kind: 'user'; user: ThreadPerson; disabled: boolean; owner: boolean } | { kind: 'role'; role: ThreadRole; archived: boolean }
  youCan: { answer: boolean; withdraw: boolean } | { pick: boolean; withdraw: boolean }
}

/**
 * The open blocking entries of a card (the predicate of `openBlockers`), the lowest numbers first, at most `limit`, with their
 * total count, and what the reader can do about each. Read with the viewer's access; an unknown card or project is `not-found`.
 * Bounded: one query for the page (`limit` rows, by `card_entries_open_blocking_idx`) and one for the count, which stops after
 * `OPEN_COUNT_CAP + 1` rows (`countCapped` says there are more), never every row. Plain `Db`, no lock, writes nothing.
 * On an archived card every write refuses with `archived`, so every hint is false there (the rule `loadThread`'s `canPick` applies).
 */
export async function openHolds(
  db: Db,
  actor: Actor,
  slug: string,
  cardNumber: unknown,
  o: { limit: number },
): Promise<{ ok: true; value: { items: Hold[]; count: number; countCapped: boolean; kinds: { questions: boolean; decisions: boolean } } } | { ok: false; reason: 'not-found' }> {
  const found = await readCard(db, actor, slug, cardNumber)
  if (!found) return NOT_FOUND
  const { project, card } = found
  const limit = clampLimit(o.limit, 20, 100)
  const where = openBlockingOf(eq(cardEntries.cardId, card.id))
  const author = alias(users, 'hold_author')
  const addressedUser = alias(users, 'hold_addressed_user')
  const addressedRole = alias(projectRoles, 'hold_addressed_role')
  const rows = await db
      .select({
        number: cardEntries.number,
        kind: cardEntries.kind,
        authorUserId: cardEntries.authorUserId,
        addressedUserId: cardEntries.addressedUserId,
        addressedRoleId: cardEntries.addressedRoleId,
        authorId: author.id,
        authorName: author.displayName,
        authorHandle: author.handle,
        authorKind: author.kind,
        authorDisabledAt: author.disabledAt,
        authorIsOwner: author.isOwner,
        userId: addressedUser.id,
        userName: addressedUser.displayName,
        userHandle: addressedUser.handle,
        userKind: addressedUser.kind,
        userDisabledAt: addressedUser.disabledAt,
        userIsOwner: addressedUser.isOwner,
        roleId: addressedRole.id,
        roleKey: addressedRole.key,
        roleName: addressedRole.name,
        roleArchivedAt: addressedRole.archivedAt,
      })
      .from(cardEntries)
      .innerJoin(author, eq(author.id, cardEntries.authorUserId))
      .leftJoin(addressedUser, eq(addressedUser.id, cardEntries.addressedUserId))
      .leftJoin(addressedRole, and(eq(addressedRole.projectId, cardEntries.projectId), eq(addressedRole.id, cardEntries.addressedRoleId)))
      .where(where)
      .orderBy(asc(cardEntries.number))
      .limit(limit)
  // The count and the KINDS of the open holds come from the same bounded read (at most OPEN_COUNT_CAP + 1 rows), so the page's sentence
  // ("answered", "picked", "withdrawn") names what all of them need, not only the 20 shown.
  const bounded = db.select({ kind: cardEntries.kind }).from(cardEntries).where(where).limit(OPEN_COUNT_CAP + 1).as('bounded')
  const [counted] = await db
    .select({ n: sql<number>`count(*)::int`, questions: sql<boolean>`coalesce(bool_or(${bounded.kind} = 'question'), false)`, decisions: sql<boolean>`coalesce(bool_or(${bounded.kind} = 'decision'), false)` })
    .from(bounded)
  const total = counted?.n ?? 0
  const archived = card.archivedAt !== null
  const held = await db
    .select({ id: projectMemberRoles.roleId })
    .from(projectMemberRoles)
    .innerJoin(projectMembers, eq(projectMembers.id, projectMemberRoles.memberId))
    .innerJoin(projectRoles, eq(projectRoles.id, projectMemberRoles.roleId))
    .where(
      and(
        eq(projectMemberRoles.projectId, project.id),
        eq(projectMembers.projectId, project.id),
        eq(projectMembers.userId, actor.id),
        eq(projectRoles.projectId, project.id),
        isNull(projectRoles.archivedAt),
      ),
    )
  const heldIds = new Set(held.map((h) => h.id))
  const me = { id: actor.id, isOwner: project.isOwner, kind: project.kind }
  const items = rows.map((r): Hold => {
    const askedBy: ThreadPerson = { id: r.authorId, displayName: r.authorName, handle: r.authorHandle, kind: r.authorKind }
    const addressee: Hold['addressee'] =
      r.userId !== null
        ? { kind: 'user', user: { id: r.userId, displayName: r.userName!, handle: r.userHandle!, kind: r.userKind! }, disabled: r.userDisabledAt !== null, owner: r.userIsOwner === true }
        : { kind: 'role', role: { id: r.roleId!, key: r.roleKey!, name: r.roleName! }, archived: r.roleArchivedAt !== null }
    const askedByDisabled = r.authorDisabledAt !== null
    const askedByOwner = r.authorIsOwner
    if (r.kind === 'decision') {
      return { number: r.number, kind: 'decision', askedBy, askedByDisabled, askedByOwner, addressee, youCan: { pick: !archived && project.canApprove, withdraw: !archived && canWithdrawDecision(me, r) } }
    }
    // The same inputs the write gives `canAnswerQuestion`: the addressed role's key only when the reader holds it.
    const holds = r.addressedRoleId !== null && heldIds.has(r.addressedRoleId)
    return {
      number: r.number,
      kind: 'question',
      askedBy,
      askedByDisabled,
      askedByOwner,
      addressee,
      youCan: { answer: !archived && canAnswerQuestion(me, r, holds, holds ? r.roleKey : null), withdraw: !archived && canWithdrawQuestion(me, r) },
    }
  })
  return {
    ok: true,
    value: { items, count: Math.min(total, OPEN_COUNT_CAP), countCapped: total > OPEN_COUNT_CAP, kinds: { questions: counted?.questions === true, decisions: counted?.decisions === true } },
  }
}

/**
 * The people part of a stamp (task A9b, decision 54): one `md5` over the ids and `updated_at` times of what the pages show about the
 * people and the shape of a project: each member (`project_members` and `users`: a disable, an enable or a rename moves the user's
 * `updated_at`), each role given to a member (`project_member_roles` has no `updated_at`: a role is given or taken by insert and
 * delete, so its ids are hashed), each role (rename, archive) and each stage (rename, archive, acting role, WIP limit). Only ids and
 * times enter the hash: never a name, a handle, a key or a text. Tens of rows in a project. `projectId` is a column of the query
 * the fragment is used in, so it reads the project of each row.
 */
function peoplePart(projectId: SQL): SQL {
  return sql`(select md5(concat_ws('|',
    (select coalesce(string_agg(m.id::text || ':' || extract(epoch from m.updated_at)::text || ':' || m.user_id::text || ':' || extract(epoch from pu.updated_at)::text, ',' order by m.id), '')
      from public.project_members m join public.users pu on pu.id = m.user_id where m.project_id = ${projectId}),
    (select coalesce(string_agg(mr.member_id::text || ':' || mr.role_id::text, ',' order by mr.member_id, mr.role_id), '')
      from public.project_member_roles mr where mr.project_id = ${projectId}),
    (select coalesce(string_agg(pr.id::text || ':' || extract(epoch from pr.updated_at)::text, ',' order by pr.id), '')
      from public.project_roles pr where pr.project_id = ${projectId}),
    (select coalesce(string_agg(ps.id::text || ':' || extract(epoch from ps.updated_at)::text, ',' order by ps.id), '')
      from public.project_stages ps where ps.project_id = ${projectId})
  )))`
}

/**
 * What the open card page compares to know whether it is out of date (specs/features/threads.md, "Live updates"): one query, readable by
 * whoever can see the project, an archived card included (its restore must show). `stamp` joins three numbers that only grow: the
 * card's `version` (every content, link, stage, block and archive change), `last_entry_number` (every new entry) and how many
 * entries are closed or have their text removed (every answer, withdrawal and removal; set once, never unset), and the people part
 * (a member disabled, enabled or renamed, roles given or taken, an agent added, a role or stage renamed or archived; decision 54).
 * It says nothing about who wrote and holds no name. An unknown card, a malformed slug or number, and an invisible or archived
 * project all answer `not-found`.
 */
export async function cardStamp(
  db: Db,
  actor: Actor,
  rawSlug: string,
  rawNumber: unknown,
): Promise<{ ok: true; value: { stamp: string; lastEntry: number } } | { ok: false; reason: 'not-found' }> {
  const slug = parseSlug(rawSlug)
  const number = parseNumber(rawNumber)
  if (!slug || number === null || !parseUuid(actor.id)) return NOT_FOUND
  const rule = visibleTo(db, actor.id)
  const [row] = await db
    .select({
      version: cards.version,
      lastEntry: cards.lastEntryNumber,
      settled: sql<number>`(select count(${cardEntries.closedAt}) + count(${cardEntries.removedAt}) from ${cardEntries} where ${cardEntries.cardId} = ${cards.id})::int`,
      people: sql<string>`${peoplePart(sql`${cards.projectId}`)}`,
    })
    .from(cards)
    .innerJoin(projects, eq(cards.projectId, projects.id))
    .innerJoin(users, rule.join)
    .where(and(eq(projects.slug, slug), eq(cards.number, number), rule.where))
    .limit(1)
  if (!row) return NOT_FOUND
  return { ok: true, value: { stamp: `${row.version}.${row.lastEntry}.${row.settled}.${row.people}`, lastEntry: row.lastEntry } }
}

/**
 * The board's stamp for project `slug` (task A9b): one md5 over the people part; over all the project's cards (archived included: an
 * archive bumps the version) `count(*)`, `sum(version)` and `sum(last_entry_number)`; `projects.updated_at` (a rename shows in the
 * project header); and the count of the project's open items (`closed_at is null and removed_at is null and (kind in OPEN_ITEM_KINDS
 * or blocking)`, the predicate of `openSummaries`): a withdrawal, a pick or a removal of a question's text closes an item without
 * writing an entry or bumping the card, and lowers this count; every new entry moves `sum(last_entry_number)`. Only ids, integers
 * and times enter the hash. One statement behind `visibleTo`. Unknown, invisible or archived project, malformed slug, disabled or
 * unknown actor: `not-found`. Cost: every card of the project (`cards_stage_position_idx`), every entry of the project filtered to
 * the open ones (`card_entries_project_card_idx`), the people part.
 */
export async function projectStamp(db: Db, actor: Actor, rawSlug: string): Promise<{ ok: true; value: { stamp: string } } | { ok: false; reason: 'not-found' }> {
  const slug = parseSlug(rawSlug)
  if (!slug || !parseUuid(actor.id)) return NOT_FOUND
  const rule = visibleTo(db, actor.id)
  const kinds = sql.join(
    OPEN_ITEM_KINDS.map((k) => sql`${k}`),
    sql`, `,
  )
  // The subqueries below name the outer project as `${projects.id}`: Drizzle renders it qualified (`"projects"."id"`), and that is
  // what keeps `c.project_id = ...` from binding to the subquery's own column. Do not shorten it to a bare column name.
  const [row] = await db
    .select({
      stamp: sql<string>`md5(concat_ws('|',
        ${peoplePart(sql`${projects.id}`)},
        (select count(*)::text || ':' || coalesce(sum(c.version), 0)::text || ':' || coalesce(sum(c.last_entry_number), 0)::text from public.cards c where c.project_id = ${projects.id}),
        extract(epoch from ${projects.updatedAt})::text,
        (select count(*)::text from public.card_entries e where e.project_id = ${projects.id} and e.closed_at is null and e.removed_at is null and (e.kind in (${kinds}) or e.blocking))
      ))`,
    })
    .from(projects)
    .innerJoin(users, rule.join)
    .where(and(eq(projects.slug, slug), rule.where))
    .limit(1)
  if (!row) return NOT_FOUND
  return { ok: true, value: { stamp: row.stamp } }
}

// ---------------------------------------------------------------- the inbox of Decisions

/** Open Decisions `listOpenDecisions` returns at most. */
export const INBOX_LIMIT = 200

export type OpenDecision = {
  project: { slug: string; name: string }
  card: { number: number; title: string }
  /** The Decision's entry number in its card. */
  entry: number
  context: string
  blocking: boolean
  askedBy: ThreadPerson
  at: Date
  options: DecisionOption[]
  /** The actor is a person, may write cards and holds the enabled Approver role of this project. */
  canPick: boolean
}

/**
 * The open Decisions of every project the actor can see (not archived), on cards that are not archived, oldest first (time,
 * then id), at most 200 with `hasMore` when there are more. Three queries however many there are: the Decisions with their cards,
 * projects and askers under the visibility rule; their options; and the projects where the actor holds the enabled Approver
 * role. A disabled or unknown actor sees nothing. Removed Decisions are closed, so they never appear.
 */
export async function listOpenDecisions(db: Db, actor: Actor): Promise<{ items: OpenDecision[]; hasMore: boolean }> {
  if (!parseUuid(actor.id)) return { items: [], hasMore: false }
  const rule = visibleTo(db, actor.id)
  const asker = alias(users, 'asker')
  const rows = await db
    .select({
      entryId: cardEntries.id,
      entry: cardEntries.number,
      context: cardEntries.body,
      blocking: cardEntries.blocking,
      at: cardEntries.createdAt,
      projectId: projects.id,
      projectSlug: projects.slug,
      projectName: projects.name,
      cardNumber: cards.number,
      cardTitle: cards.title,
      isOwner: users.isOwner,
      kind: users.kind,
      askerId: asker.id,
      askerName: asker.displayName,
      askerHandle: asker.handle,
      askerKind: asker.kind,
    })
    .from(cardEntries)
    .innerJoin(cards, and(eq(cards.id, cardEntries.cardId), isNull(cards.archivedAt)))
    .innerJoin(projects, eq(projects.id, cardEntries.projectId))
    .innerJoin(users, rule.join)
    .innerJoin(asker, eq(asker.id, cardEntries.authorUserId))
    .where(and(eq(cardEntries.kind, 'decision'), isNull(cardEntries.closedAt), isNull(cardEntries.removedAt), rule.where))
    .orderBy(asc(cardEntries.createdAt), asc(cardEntries.id))
    .limit(INBOX_LIMIT + 1)
  const shown = rows.slice(0, INBOX_LIMIT)
  if (shown.length === 0) return { items: [], hasMore: false }

  const optionRows = await db
    .select()
    .from(cardDecisionOptions)
    .where(inArray(cardDecisionOptions.entryId, shown.map((r) => r.entryId)))
    .orderBy(asc(cardDecisionOptions.position))
  const approverIn = await db
    .select({ projectId: projectMemberRoles.projectId })
    .from(projectMemberRoles)
    .innerJoin(projectRoles, eq(projectRoles.id, projectMemberRoles.roleId))
    .innerJoin(projectMembers, eq(projectMembers.id, projectMemberRoles.memberId))
    .where(
      and(
        eq(projectMembers.userId, actor.id),
        eq(projectRoles.key, APPROVER_KEY),
        isNull(projectRoles.archivedAt),
        inArray(projectMemberRoles.projectId, [...new Set(shown.map((r) => r.projectId))]),
      ),
    )
    .groupBy(projectMemberRoles.projectId)
  const approver = new Set(approverIn.map((r) => r.projectId))
  return {
    hasMore: rows.length > INBOX_LIMIT,
    items: shown.map((r) => ({
      project: { slug: r.projectSlug, name: r.projectName },
      card: { number: r.cardNumber, title: r.cardTitle },
      entry: r.entry,
      context: r.context ?? '',
      blocking: r.blocking,
      askedBy: { id: r.askerId, displayName: r.askerName, handle: r.askerHandle, kind: r.askerKind },
      at: r.at,
      options: optionRows
        .filter((o) => o.entryId === r.entryId)
        .map((o) => ({ position: o.position, label: o.label, tradeOff: o.tradeOff, recommended: o.recommended })),
      canPick: canApproveCards({ isOwner: r.isOwner, kind: r.kind, isApprover: approver.has(r.projectId) }),
    })),
  }
}

/** The stamp of an empty list, `md5('|')`: what a disabled or unknown actor gets (no statement needed for a malformed id). */
const EMPTY_DECISIONS_STAMP = createHash('md5').update('|').digest('hex')

/**
 * The Decisions page's stamp for the actor (task A9b): one md5 over the rows `listOpenDecisions` would list (its predicate and
 * order, at most INBOX_LIMIT + 1 rows): entry id, the card's version, the md5 of the project's name and the asker's
 * `updated_at`; plus the projects (not archived) where the actor holds the enabled Approver role (the pick forms), by project id,
 * role id and role `updated_at`. The project enters as the md5 of its name, not as `projects.updated_at`: a card created in the
 * project moves that, and the page does not show it. The output carries no name, only the md5 of the whole input. Only ids,
 * integers, times and that md5 enter the hash. A disabled or unknown actor gets the stamp of an empty list. One
 * statement; `card_entries_open_decisions_idx` serves the rows.
 */
export async function decisionsStamp(db: Db, actor: Actor): Promise<{ stamp: string }> {
  if (!parseUuid(actor.id)) return { stamp: EMPTY_DECISIONS_STAMP }
  const rule = visibleTo(db, actor.id)
  const asker = alias(users, 'asker')
  const rows = db
    .select({
      x: sql<string>`${cardEntries.id}::text || ':' || ${cards.version}::text || ':' || md5(${projects.name}) || ':' || extract(epoch from ${asker.updatedAt})::text`.as('x'),
    })
    .from(cardEntries)
    .innerJoin(cards, and(eq(cards.id, cardEntries.cardId), isNull(cards.archivedAt)))
    .innerJoin(projects, eq(projects.id, cardEntries.projectId))
    .innerJoin(users, rule.join)
    .innerJoin(asker, eq(asker.id, cardEntries.authorUserId))
    .where(and(eq(cardEntries.kind, 'decision'), isNull(cardEntries.closedAt), isNull(cardEntries.removedAt), rule.where))
    .orderBy(asc(cardEntries.createdAt), asc(cardEntries.id))
    .limit(INBOX_LIMIT + 1)
    .as('rows')
  const [row] = await db
    .select({
      stamp: sql<string>`md5(concat_ws('|',
        coalesce(string_agg(${rows.x}, ',' order by ${rows.x}), ''),
        (select coalesce(string_agg(pmr.project_id::text || ':' || r.id::text || ':' || extract(epoch from r.updated_at)::text, ',' order by pmr.project_id, r.id), '')
          from public.project_member_roles pmr
          join public.project_roles r on r.id = pmr.role_id
          join public.project_members pm on pm.id = pmr.member_id
          join public.users me on me.id = pm.user_id
          join public.projects ap on ap.id = pmr.project_id and ap.archived_at is null
          where pm.user_id = ${actor.id}::uuid and me.disabled_at is null and r.key = ${APPROVER_KEY} and r.archived_at is null)
      ))`,
    })
    .from(rows)
  return { stamp: row!.stamp }
}

/**
 * How many open Decisions the actor can pick, for the header: one query that uses `card_entries_open_decisions_idx`.
 * Open Decisions on cards that are not archived, in projects that are not archived, in projects where the actor is a person who
 * may write cards and holds the enabled Approver role. 0 for an agent, a disabled or unknown user.
 */
export async function countDecisionsToPick(db: Db, actor: Actor): Promise<number> {
  if (!parseUuid(actor.id)) return 0
  const rule = visibleTo(db, actor.id)
  const [row] = await db
    .select({ isOwner: users.isOwner, kind: users.kind, n: sql<number>`count(*)::int` })
    .from(cardEntries)
    .innerJoin(cards, and(eq(cards.id, cardEntries.cardId), isNull(cards.archivedAt)))
    .innerJoin(projects, eq(projects.id, cardEntries.projectId))
    .innerJoin(users, rule.join)
    .where(
      and(
        eq(cardEntries.kind, 'decision'),
        isNull(cardEntries.closedAt),
        isNull(cardEntries.removedAt),
        rule.where,
        sql`exists (
          select 1 from ${projectMemberRoles}
          join ${projectRoles} on ${projectRoles.id} = ${projectMemberRoles.roleId}
          join ${projectMembers} on ${projectMembers.id} = ${projectMemberRoles.memberId}
          where ${projectMemberRoles.projectId} = ${cardEntries.projectId}
            and ${projectMembers.userId} = ${actor.id}
            and ${projectRoles.key} = ${APPROVER_KEY}
            and ${projectRoles.archivedAt} is null
        )`,
      ),
    )
    .groupBy(users.isOwner, users.kind)
  if (!row || !canApproveCards({ isOwner: row.isOwner, kind: row.kind, isApprover: true })) return 0
  return row.n
}
