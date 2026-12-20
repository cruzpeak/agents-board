import 'server-only'
import { and, asc, eq, gt, inArray, isNull, sql, type SQL } from 'drizzle-orm'
import { alias } from 'drizzle-orm/pg-core'
import { writeAudit } from '@/lib/audit'
import {
  cardAcceptanceCriteria,
  cardStageChanges,
  cards,
  projectMemberRoles,
  projectMembers,
  projectRoles,
  projectStages,
  projects,
  users,
} from '@/lib/db/schema'
import type { Db, Tx } from '@/lib/db/types'
import { dbFailure, visibleTo, type Actor } from '@/lib/projects/data'
import { APPROVER_KEY, enabledApprovers } from '@/lib/members/data'
import { parseSlug } from '@/lib/members/input'
import { parseUuid } from '@/lib/uuid'
import {
  parseBaseVersion,
  parseBlockInput,
  parseCardInput,
  parseConfirmReturn,
  parseCriterionInput,
  parseLinksInput,
  parseMoveInput,
  parseCardPatch,
  parseNumber,
  parseSendBackInput,
  CONTENT_FIELDS,
  type CardFields,
  type CardType,
  type FieldErrors,
  type Priority,
} from './input'
import {
  checklistFor,
  doneCount,
  isComplete,
  missingKeys,
  type ChecklistFields,
  type ChecklistItem,
  type ChecklistKey,
} from './checklist'
import { recordEvent, recordStageChange, type EventType, type HandoffTexts } from './entries'
import { CARDS_SCAN_MAX } from './limits'
import { openBlockers, openSummaries, type OpenBlocker, type OpenSummary } from './open-items'
import { canApproveCards, canArchiveCards, canWriteCards } from './rights'
import {
  isApprovedStage,
  isForward,
  isStageKey,
  missingHandoffFields,
  MOVE_RULES,
  waitingOn,
  waitsOnMe,
  type HandoffField,
  type WaitingOn,
} from './workflow'

// Pure data functions, same conventions as lib/projects/data.ts and lib/members/data.ts: they take
// the database handle and the acting user, never read the session, and enforce the rules themselves.
// The rules (specs/features/cards.md):
//
// - Reading: anyone who can see the project (`visibleTo`). Unknown, archived or invisible project, and
//   unknown card, all answer `not-found`.
// - Writing: ONE rule, `canWriteCards` (the owner or an agent that can see the project), decided in
//   `openProject`; every write goes through it. Archiving and restoring also need the owner.
// - Every write is one transaction that first locks the project row (`for no key update`; creating a
//   card gets the same lock from the counter update). That lock is the concurrency rule for all card
//   writes in a project: a second writer waits, then sees the first one's version and gets `stale`.
// - Order of checks: input (no database) -> access (`not-found`, `forbidden`) -> the owner right for archive and
//   restore (`forbidden`) -> card exists -> not archived -> version matches ->
//   nothing changed (`changed: false`: no bump, no audit row) -> write.

export const CARD_CREATE = 'card.create'
export const CARD_EDIT = 'card.edit'
export const CARD_SET_LINKS = 'card.set_links'
export const CARD_CRITERION_ADD = 'card.criterion_add'
export const CARD_CRITERION_EDIT = 'card.criterion_edit'
export const CARD_CRITERION_REMOVE = 'card.criterion_remove'
export const CARD_BLOCK = 'card.block'
export const CARD_UNBLOCK = 'card.unblock'
export const CARD_ARCHIVE = 'card.archive'
export const CARD_UNARCHIVE = 'card.unarchive'
export const CARD_MOVE = 'card.move'
export const CARD_APPROVE = 'card.approve'
export const CARD_SEND_BACK = 'card.send_back'

export type Refusal =
  | { ok: false; reason: 'forbidden' | 'not-found' | 'archived' | 'no-stage' | 'not-approver' | 'needs-confirmation' }
  /** The card changed since the caller read it. `currentVersion` is what it is now. */
  | { ok: false; reason: 'stale'; currentVersion: number }
  | { ok: false; reason: 'invalid'; fields: FieldErrors }
  /** A move was asked from a stage the card is no longer in: the caller's board is stale. Nothing was written. */
  | { ok: false; reason: 'stage-changed'; from: string; fromName: string | null; current: string; currentName: string }
  /** Refining already holds `count` cards and its limit is `limit` (count may be above it), so nothing can be pulled in from Backlog. */
  | { ok: false; reason: 'refining-full'; limit: number; count: number }
  /** The checklist is not complete. `missing` are the keys of the items not done, in checklist order. */
  | { ok: false; reason: 'not-ready'; missing: ChecklistKey[] }
  /** An agent's move lacks part of its handoff. `missing` are the fields, in the order summary, verified, not verified, next step. */
  | { ok: false; reason: 'handoff-incomplete'; missing: HandoffField[] }
  /**
   * The card has open blocking questions (or Decisions) and the change would move it forward or approve it. `open` are
   * their entry numbers and kinds, by number. `action` is `approve` for an approval.
   */
  | { ok: false; reason: 'blocking-open'; open: OpenBlocker[]; action?: 'approve' }
  /** The move is not in the table (or is not a move at all, for approve and send back). Carries the two stage keys and names. */
  | {
      ok: false
      reason: 'not-allowed'
      from: string
      to: string
      fromName: string
      toName: string
      /** Set when the refusal is of an approval or a send-back and not of a move by hand. */
      action?: 'approve' | 'send_back'
    }
export type Result<T> = { ok: true; value: T } | Refusal
export type ReadResult<T> = { ok: true; value: T; canManage: boolean; canApprove: boolean } | { ok: false; reason: 'not-found' }

/** What a successful write returns. `changed: false` means nothing was written: version unchanged, no audit row. */
/** `entry` is the number of the entry the write made; set exactly when `changed` is true. */
export type Written = { number: number; version: number; changed: boolean; entry?: number }
/** A write that changes what the card says: `returned` is true when it also sent the card back to Refining. */
export type ContentWritten = Written & { returned: boolean }
export type CriterionWritten = ContentWritten & { criterionNumber: number }

const NOT_FOUND = { ok: false, reason: 'not-found' } as const
const FORBIDDEN = { ok: false, reason: 'forbidden' } as const

// The rights live in rights.ts; re-exported so every import keeps working.
export { canApproveCards, canArchiveCards, canWriteCards }

// ---------------------------------------------------------------- shared steps

type CardRow = typeof cards.$inferSelect
type CardSet = { [K in keyof typeof cards.$inferInsert]?: (typeof cards.$inferInsert)[K] | SQL }

export type Access = { ok: true; projectId: string; isOwner: boolean; kind: 'human' | 'agent'; canApprove: boolean } | { ok: false; reason: 'forbidden' | 'not-found' }

/**
 * One statement: the project by slug if the actor can see it (existing, not archived, actor active and
 * owner or member), then the write rule. Takes no lock, on the project or on the user.
 */
async function decideAccess(tx: Tx, actorId: string, slug: string, needApprover = false): Promise<Access> {
  if (!parseUuid(actorId)) return NOT_FOUND
  const rule = visibleTo(tx, actorId)
  const [row] = await tx
    .select({ id: projects.id, isOwner: users.isOwner, kind: users.kind })
    .from(projects)
    .innerJoin(users, rule.join)
    .where(and(eq(projects.slug, slug), rule.where))
    .limit(1)
  if (!row) return NOT_FOUND
  if (!canWriteCards(row)) return FORBIDDEN
  // The approver lookup costs a statement, so only the writes that use it (approve, send back) ask for it.
  const isApprover = needApprover && (await enabledApprovers(tx, row.id)).includes(actorId)
  return { ok: true, projectId: row.id, isOwner: row.isOwner, kind: row.kind, canApprove: canApproveCards({ ...row, isApprover }) }
}

/**
 * Access, then (when `lock`) the project row `for no key update`, then access AGAIN with a fresh
 * statement: while this call waited for the lock, another transaction may have disabled the actor,
 * archived the project or changed who the owner is, and READ COMMITTED shows it to the new statement.
 * The user row is never locked (`disableUser` locks user then projects; locking the other way round
 * could form a cycle), so the second look is a plain read. Refusals are the same as at the start.
 */
export async function openProject(tx: Tx, actorId: string, slug: string, lock: boolean, needApprover = false): Promise<Access> {
  const first = await decideAccess(tx, actorId, slug)
  if (!first.ok || !lock) return first
  await tx.select({ id: projects.id }).from(projects).where(eq(projects.id, first.projectId)).for('no key update')
  return decideAccess(tx, actorId, slug, needApprover)
}

/** Thrown inside a transaction to abort it with a refusal that was only found after something was written. */
class Refused extends Error {
  constructor(readonly refusal: Refusal) {
    super('refused')
  }
}

class NoStage extends Error {}

/** Turns the database's own refusals into field errors. Anything else is rethrown. */
function toFieldErrors(error: unknown): FieldErrors {
  const { code, constraint } = dbFailure(error)
  const BAD = 'That value is not allowed'
  if (code === '23514' && constraint) {
    const fields: Record<string, keyof FieldErrors> = {
      cards_title_check: 'title',
      cards_type_check: 'type',
      cards_priority_check: 'priority',
      cards_problem_check: 'problem',
      cards_technical_approach_check: 'technicalApproach',
      cards_test_plan_check: 'testPlan',
      cards_qa_plan_check: 'qaPlan',
      cards_release_notes_check: 'releaseNotes',
      cards_design_notes_check: 'designNotes',
      cards_branch_check: 'branch',
      cards_pr_url_check: 'prUrl',
      cards_staging_url_check: 'stagingUrl',
      cards_commit_sha_check: 'commitSha',
      cards_blocked_reason_check: 'reason',
      card_acceptance_criteria_text_check: 'text',
    }
    const field = fields[constraint]
    if (field) return { [field]: BAD }
  }
  throw error
}

/** Runs a write; a refusal by the database that the input rules did not predict becomes a field error. */
async function guarded<T>(fn: () => Promise<Result<T>>): Promise<Result<T>> {
  try {
    return await fn()
  } catch (error) {
    if (error instanceof NoStage) return { ok: false, reason: 'no-stage' }
    if (error instanceof Refused) return error.refusal
    return { ok: false, reason: 'invalid', fields: toFieldErrors(error) }
  }
}

type Ctx = { tx: Tx; actorId: string; actorKind: 'human' | 'agent'; projectId: string; card: CardRow; canApprove: boolean }

/**
 * The shared frame of every write to an existing card: transaction, project lock and access,
 * card exists, not archived, version matches (when `baseVersion` is given). `body` does the rest.
 */
async function withCard<T>(
  db: Db,
  actor: Actor,
  rawSlug: string,
  rawNumber: unknown,
  baseVersion: number | null,
  body: (ctx: Ctx) => Promise<Result<T>>,
  opts: { allowArchived?: boolean; approver?: boolean; ownerOnly?: boolean } = {},
): Promise<Result<T>> {
  const slug = parseSlug(rawSlug)
  const number = parseNumber(rawNumber)
  return guarded(() =>
    db.transaction(async (tx): Promise<Result<T>> => {
      const open = slug ? await openProject(tx, actor.id, slug, true, opts.approver ?? false) : NOT_FOUND
      if (!open.ok) return open
      if (opts.ownerOnly && !canArchiveCards(open)) return FORBIDDEN
      if (number === null) return NOT_FOUND
      const [card] = await tx
        .select()
        .from(cards)
        .where(and(eq(cards.projectId, open.projectId), eq(cards.number, number)))
        .limit(1)
      if (!card) return NOT_FOUND
      if (card.archivedAt !== null && !opts.allowArchived) return { ok: false, reason: 'archived' }
      if (baseVersion !== null && card.version !== baseVersion) {
        return { ok: false, reason: 'stale', currentVersion: card.version }
      }
      return body({ tx, actorId: actor.id, actorKind: open.kind, projectId: open.projectId, card, canApprove: open.canApprove })
    }),
  )
}

/** Applies `set` to the card and bumps its version by one. Returns the new version. */
async function bump(tx: Tx, card: CardRow, set: CardSet = {}): Promise<number> {
  const [row] = await tx
    .update(cards)
    .set({ ...set, version: sql`${cards.version} + 1` })
    .where(eq(cards.id, card.id))
    .returning({ version: cards.version })
  return row!.version
}

const unchanged = (card: CardRow): Result<Written> => ({
  ok: true,
  value: { number: card.number, version: card.version, changed: false },
})

const audit = (ctx: Ctx, action: string, details: Record<string, unknown>) =>
  writeAudit(ctx.tx, {
    actorUserId: ctx.actorId,
    action,
    targetType: 'card',
    targetId: ctx.card.id,
    projectId: ctx.projectId,
    details: { number: ctx.card.number, ...details },
  })

type StageRow = { id: string; key: string; name: string; position: number; wipLimit: number | null; archived: boolean }

const STAGE_COLUMNS = {
  id: projectStages.id,
  key: projectStages.key,
  name: projectStages.name,
  position: projectStages.position,
  wipLimit: projectStages.wipLimit,
  archived: sql<boolean>`${projectStages.archivedAt} is not null`,
}

/** The project's stage with this key when it is not archived. */
async function stageByKey(tx: Tx, projectId: string, key: string): Promise<StageRow | null> {
  const [row] = await tx
    .select(STAGE_COLUMNS)
    .from(projectStages)
    .where(and(eq(projectStages.projectId, projectId), eq(projectStages.key, key), isNull(projectStages.archivedAt)))
    .limit(1)
  return row ?? null
}

/** A stage of the project by id, archived or not (a card may sit in an archived stage). */
async function stageById(tx: Tx, projectId: string, id: string): Promise<StageRow> {
  const [row] = await tx
    .select(STAGE_COLUMNS)
    .from(projectStages)
    .where(and(eq(projectStages.projectId, projectId), eq(projectStages.id, id)))
    .limit(1)
  return row!
}

/** The position after the last card of the stage (archived cards keep their place). */
async function endPosition(tx: Tx, projectId: string, stageId: string): Promise<number> {
  const [last] = await tx
    .select({ next: sql<number>`coalesce(max(${cards.position}) + 1, 0)` })
    .from(cards)
    .where(and(eq(cards.projectId, projectId), eq(cards.stageId, stageId)))
  return last!.next
}

async function criteriaCountOf(tx: Pick<Db, 'select'>, cardId: string): Promise<number> {
  const [row] = await tx
    .select({ n: sql<number>`count(*)::int` })
    .from(cardAcceptanceCriteria)
    .where(eq(cardAcceptanceCriteria.cardId, cardId))
  return row!.n
}

const CLEAR_APPROVAL = { approvedByUserId: null, approvedAt: null, approvedVersion: null } as const

const notAllowed = (from: StageRow, to: StageRow, action?: 'approve' | 'send_back'): Refusal => ({
  ok: false,
  reason: 'not-allowed',
  from: from.key,
  to: to.key,
  fromName: from.name,
  toName: to.name,
  ...(action ? { action } : {}),
})

const writeHistory = (
  ctx: Ctx,
  from: string,
  to: string,
  kind: 'move' | 'approve' | 'send_back' | 'edit_return',
  note: string | null,
  cardVersion: number,
  handoff: HandoffTexts = {},
) => recordStageChange(ctx.tx, { projectId: ctx.projectId, cardId: ctx.card.id, actorId: ctx.actorId, fromStageId: from, toStageId: to, kind, note, ...handoff, cardVersion })

/** One of the app's own entries for the change being written, authored by the member who made it. */
const writeEvent = (ctx: Ctx, type: EventType, o: { body?: string; cardVersion?: number } = {}) =>
  recordEvent(ctx.tx, { projectId: ctx.projectId, cardId: ctx.card.id, actorId: ctx.actorId, type, ...o })

/** The checklist of the card as it is stored. */
async function checklistOf(ctx: Ctx): Promise<ChecklistItem[]> {
  return checklistFor(ctx.card, await criteriaCountOf(ctx.tx, ctx.card.id))
}

const invalid = (...parts: (FieldErrors | undefined)[]): Refusal => ({
  ok: false,
  reason: 'invalid',
  fields: Object.assign({}, ...parts.map((p) => p ?? {})),
})

// ---------------------------------------------------------------- reading

export type BoardCard = {
  number: number
  title: string
  type: CardType
  priority: Exclude<Priority, null> | null
  blocked: boolean
  blockedReason: string | null
  touchesUi: boolean
  securityRelevant: boolean
  version: number
  criteriaCount: number
  /** Definition of Ready: items done, and how many there are. */
  readyDone: number
  readyTotal: number
  /** Who the card waits on: the addressee of its oldest open question, else the acting role of its stage. Null for none. */
  waitingOn: WaitingOn | null
  /** Open questions on the card, blocking or not. */
  openQuestions: number
  /** Open Decisions on the card, blocking or not (counted apart from the questions). */
  openDecisions: number
  /** Entry numbers of the open blocking questions and Decisions. */
  blockingOpen: number[]
}
export type BoardStage = { id: string; key: string; name: string; position: number; wipLimit: number | null; cards: BoardCard[] }

export async function visibleProject(db: Db, actorId: string, rawSlug: string) {
  const slug = parseSlug(rawSlug)
  if (!slug || !parseUuid(actorId)) return null
  const rule = visibleTo(db, actorId)
  const [row] = await db
    .select({
      id: projects.id,
      isOwner: users.isOwner,
      kind: users.kind,
      hasApproverRole: sql<boolean>`exists (select 1 from ${projectRoles} where ${projectRoles.projectId} = ${projects.id} and ${projectRoles.key} = ${APPROVER_KEY} and ${projectRoles.archivedAt} is null)`,
    })
    .from(projects)
    .innerJoin(users, rule.join)
    .where(and(eq(projects.slug, slug), rule.where))
    .limit(1)
  if (!row) return null
  const canManage = canWriteCards(row)
  const isApprover = canManage && (await enabledApprovers(db, row.id)).includes(actorId)
  return { id: row.id, isOwner: row.isOwner, kind: row.kind, canManage, hasApproverRole: row.hasApproverRole, canApprove: canApproveCards({ isOwner: row.isOwner, kind: row.kind, isApprover }) }
}

/**
 * The board: the project's stages that are not archived, by position, each with its cards that are
 * not archived ordered by `position, number` (position is not unique). A project with no stages
 * gives an empty list. Four queries however many cards, entries and questions there are (the fourth reads the open
 * questions of the whole project, for `waitingOn`, `openQuestions` and `blockingOpen`). `canManage` is the write rule.
 */
export async function listBoard(db: Db, actor: Actor, rawSlug: string): Promise<ReadResult<BoardStage[]>> {
  const project = await visibleProject(db, actor.id, rawSlug)
  if (!project) return NOT_FOUND
  return { ok: true, value: await boardOf(db, project.id), canManage: project.canManage, canApprove: project.canApprove }
}

/** The project's stages that are not archived, in board order, each with the role that acts in it. One query. */
async function stagesOf(db: Pick<Db, 'select'>, projectId: string) {
  return db
    .select({
      id: projectStages.id,
      key: projectStages.key,
      name: projectStages.name,
      position: projectStages.position,
      wipLimit: projectStages.wipLimit,
      roleId: projectRoles.id,
      roleKey: projectRoles.key,
      roleName: projectRoles.name,
      roleArchivedAt: projectRoles.archivedAt,
    })
    .from(projectStages)
    .leftJoin(projectRoles, and(eq(projectRoles.projectId, projectStages.projectId), eq(projectRoles.id, projectStages.actingRoleId)))
    .where(and(eq(projectStages.projectId, projectId), isNull(projectStages.archivedAt)))
    .orderBy(asc(projectStages.position), asc(projectStages.key))
}
type StageRows = Awaited<ReturnType<typeof stagesOf>>

/** The role that acts in each stage, by stage id (null for a stage nobody acts in). */
const actingRoles = (stages: StageRows) =>
  new Map(stages.map((s) => [s.id, s.roleId ? { id: s.roleId, key: s.roleKey!, name: s.roleName!, inactive: s.roleArchivedAt !== null } : null]))

/** The columns of a board card, with its six long texts (they feed the checklist and are not part of the card). One query's worth. */
const BOARD_CARD_COLUMNS = {
  id: cards.id,
  stageId: cards.stageId,
  number: cards.number,
  title: cards.title,
  type: cards.type,
  priority: cards.priority,
  blockedReason: cards.blockedReason,
  touchesUi: cards.touchesUi,
  securityRelevant: cards.securityRelevant,
  version: cards.version,
  updatedAt: cards.updatedAt,
  // `cards.id` is written out: Drizzle leaves the table off a column of a query with one table, and `c.id` would answer.
  criteriaCount: sql<number>`(select count(*)::int from card_acceptance_criteria c where c.card_id = "cards"."id")`,
  problem: cards.problem,
  technicalApproach: cards.technicalApproach,
  testPlan: cards.testPlan,
  qaPlan: cards.qaPlan,
  releaseNotes: cards.releaseNotes,
  designNotes: cards.designNotes,
}
type BoardCardRow = Pick<
  typeof cards.$inferSelect,
  | 'id'
  | 'stageId'
  | 'number'
  | 'title'
  | 'type'
  | 'priority'
  | 'blockedReason'
  | 'touchesUi'
  | 'securityRelevant'
  | 'version'
  | 'updatedAt'
  | 'problem'
  | 'technicalApproach'
  | 'testPlan'
  | 'qaPlan'
  | 'releaseNotes'
  | 'designNotes'
> & { criteriaCount: number }
type StageRole = { id: string; key: string; name: string; inactive: boolean } | null

/** One board card from its row, its open items and the role of its stage: the one place a `BoardCard` is made (the board and `listCards`). */
function boardCardOf(row: BoardCardRow, open: OpenSummary | undefined, stageRole: StageRole): BoardCard & { updatedAt: Date } {
  const { id: _id, stageId: _stageId, problem, technicalApproach, testPlan, qaPlan, releaseNotes, designNotes, ...c } = row
  void _id
  void _stageId
  const items = checklistFor({ problem, technicalApproach, testPlan, qaPlan, releaseNotes, designNotes, priority: c.priority, touchesUi: c.touchesUi }, c.criteriaCount)
  return {
    ...c,
    blocked: c.blockedReason !== null,
    readyDone: doneCount(items),
    readyTotal: items.length,
    // The queries leave archived cards out, so none of them is archived here.
    waitingOn: waitingOn(open?.oldest ?? null, stageRole, false),
    openQuestions: open?.questions ?? 0,
    openDecisions: open?.decisions ?? 0,
    blockingOpen: (open?.blocking ?? []).map((b) => b.number),
  }
}

/** The board of a project the caller has already been shown to see (`visibleProject`): see `listBoard`. */
async function boardOf(db: Db, projectId: string): Promise<BoardStage[]> {
  const stages = await stagesOf(db, projectId)
  const rows = await db
    .select(BOARD_CARD_COLUMNS)
    .from(cards)
    .innerJoin(projectStages, and(eq(projectStages.projectId, cards.projectId), eq(projectStages.id, cards.stageId)))
    .where(and(eq(cards.projectId, projectId), isNull(cards.archivedAt), isNull(projectStages.archivedAt)))
    .orderBy(asc(cards.position), asc(cards.number))
  const open = await openSummaries(db, { projectId })
  const roleOf = actingRoles(stages)
  const board: BoardStage[] = stages.map((s) => ({ id: s.id, key: s.key, name: s.name, position: s.position, wipLimit: s.wipLimit, cards: [] }))
  const byId = new Map(board.map((s) => [s.id, s]))
  for (const row of rows) {
    // The board has no use for the time of the last change: it is left off, so the board's cards are what they always were.
    const { updatedAt: _updatedAt, ...card } = boardCardOf(row, open.get(row.id), roleOf.get(row.stageId) ?? null)
    void _updatedAt
    byId.get(row.stageId)?.cards.push(card)
  }
  return board
}

export type ListedCard = BoardCard & { stage: { key: string; name: string }; updatedAt: Date }
export type ListedCards = { stages: { key: string; name: string }[]; cards: ListedCard[] }

/**
 * One page of the project's cards that are not archived, BY CARD NUMBER ascending (a number is unique in the project and never
 * changes, so a page after number `afterNumber` lists each card once even while cards move between stages), at most `limit`,
 * optionally only those in stage `stage` and only those whose "Waiting on" names the actor (`waitsOnMe`, the one rule of the
 * board's chips: it is not copied into SQL). Read with the viewer's access (`visibleProject`). A stage key that is not a
 * non-archived stage of the project is `invalid` on `stage`. `stages` is every stage that is not archived, in board order,
 * whatever the filter. `nextAfter` is the number to ask the next page after, or null when nothing follows.
 *
 * Without `waitingOnMe` a page holds `limit` cards unless the list ends. With it, at most `CARDS_SCAN_MAX` (500) cards are looked
 * at per call, so a page can hold fewer than `limit` cards, even none, while `nextAfter` is not null: ask again until it is null.
 * Plain `Db`, no lock, nothing written. At most seven statements however many cards there are: access, the stages, (the roles
 * the actor holds,) the candidates (an index range of `cards_project_number_key`, no long text), the open items of the candidates
 * only, and the full rows of the cards of the page only.
 */
export async function listCards(
  db: Db,
  actor: Actor,
  rawSlug: string,
  o: { stage?: string; waitingOnMe?: boolean; afterNumber?: number; limit: number },
): Promise<
  | { ok: true; value: { stages: ListedCards['stages']; cards: ListedCard[]; nextAfter: number | null } }
  | { ok: false; reason: 'not-found' }
  | { ok: false; reason: 'invalid'; fields: { stage: string } }
> {
  const project = await visibleProject(db, actor.id, rawSlug)
  if (!project) return NOT_FOUND
  const stages = await stagesOf(db, project.id)
  const stageRow = o.stage === undefined ? undefined : stages.find((s) => s.key === o.stage)
  if (o.stage !== undefined && !stageRow) {
    return { ok: false, reason: 'invalid', fields: { stage: 'There is no such stage in this project.' } }
  }
  const limit = Math.max(1, Math.trunc(o.limit))
  let held: ReadonlySet<string> = new Set()
  if (o.waitingOnMe) {
    const rows = await db
      .select({ id: projectRoles.id })
      .from(projectMemberRoles)
      .innerJoin(
        projectMembers,
        and(eq(projectMembers.id, projectMemberRoles.memberId), eq(projectMembers.projectId, project.id), eq(projectMembers.userId, actor.id)),
      )
      .innerJoin(
        projectRoles,
        and(eq(projectRoles.id, projectMemberRoles.roleId), eq(projectRoles.projectId, project.id), isNull(projectRoles.archivedAt)),
      )
    held = new Set(rows.map((r) => r.id))
  }
  const scan = o.waitingOnMe ? CARDS_SCAN_MAX : limit + 1
  const candidates = await db
    .select({ id: cards.id, number: cards.number, stageId: cards.stageId })
    .from(cards)
    .innerJoin(projectStages, and(eq(projectStages.projectId, cards.projectId), eq(projectStages.id, cards.stageId)))
    .where(
      and(
        eq(cards.projectId, project.id),
        isNull(cards.archivedAt),
        isNull(projectStages.archivedAt),
        o.afterNumber === undefined ? undefined : gt(cards.number, o.afterNumber),
        stageRow ? eq(cards.stageId, stageRow.id) : undefined,
      ),
    )
    .orderBy(asc(cards.number))
    .limit(scan)
  const roleOf = actingRoles(stages)
  const open = await openSummaries(db, { cardIds: candidates.map((c) => c.id) })
  const matching = candidates.filter(
    (c) => !o.waitingOnMe || waitsOnMe(waitingOn(open.get(c.id)?.oldest ?? null, roleOf.get(c.stageId) ?? null, false), actor.id, held),
  )
  const page = matching.slice(0, limit)
  // More follow when the page is cut short of what matched, or when the scan stopped at its limit (more may match beyond it).
  const nextAfter = matching.length > limit ? page[page.length - 1]!.number : candidates.length === scan && o.waitingOnMe ? candidates[candidates.length - 1]!.number : null
  const rows = page.length
    ? await db
        .select(BOARD_CARD_COLUMNS)
        .from(cards)
        .where(and(eq(cards.projectId, project.id), inArray(cards.id, page.map((c) => c.id))))
        .orderBy(asc(cards.number))
    : []
  const stageOfId = new Map(stages.map((s) => [s.id, { key: s.key, name: s.name }]))
  return {
    ok: true,
    value: {
      stages: stages.map((s) => ({ key: s.key, name: s.name })),
      // A card whose stage is not among `stages` (cannot happen inside one snapshot) is left out, never a throw.
      cards: rows.flatMap((row) => {
        const stage = stageOfId.get(row.stageId)
        return stage ? [{ ...boardCardOf(row, open.get(row.id), roleOf.get(row.stageId) ?? null), stage }] : []
      }),
      nextAfter,
    },
  }
}

/**
 * Whether card `rawNumber` of the project is archived, for a page that wants to say so. Read with the viewer's
 * access (`visibleProject`): someone who cannot see the project, and any number that is not a card of it, gets
 * `false`. Archived cards are not on the board, so this is the only way a screen can state that one is.
 */
export async function isCardArchived(db: Db, actor: Actor, rawSlug: string, rawNumber: unknown): Promise<boolean> {
  const project = await visibleProject(db, actor.id, rawSlug)
  const number = parseNumber(rawNumber)
  if (!project || number === null) return false
  const [row] = await db
    .select({ archivedAt: cards.archivedAt })
    .from(cards)
    .where(and(eq(cards.projectId, project.id), eq(cards.number, number)))
    .limit(1)
  return row?.archivedAt != null
}

export type Criterion = { number: number; text: string; position: number }
export type StageChange = {
  kind: 'create' | 'move' | 'approve' | 'send_back' | 'edit_return'
  fromStage: string | null
  /** The key of `fromStage`, for rules that must not depend on a stage's name. */
  fromStageKey: string | null
  toStage: string
  actor: string
  /** Whether the actor is a person or an agent (the history shows a round or a rounded-square glyph). */
  actorKind: 'human' | 'agent'
  note: string | null
  cardVersion: number
  at: Date
}
export type CardDetail = {
  number: number
  title: string
  type: CardType
  priority: Exclude<Priority, null> | null
  problem: string
  technicalApproach: string
  testPlan: string
  qaPlan: string
  releaseNotes: string
  designNotes: string
  touchesUi: boolean
  securityRelevant: boolean
  stage: { key: string; name: string }
  position: number
  blockedReason: string | null
  blockedAt: Date | null
  branch: string | null
  prUrl: string | null
  stagingUrl: string | null
  commitSha: string | null
  version: number
  approvedByUserId: string | null
  approvedAt: Date | null
  approvedVersion: number | null
  archivedAt: Date | null
  createdAt: Date
  updatedAt: Date
  createdBy: { id: string; displayName: string; handle: string; kind: 'human' | 'agent' }
  /** Every criterion by `position, number`; with `getCard`'s `criteriaLimit`, the first ones only (see `criteriaCount`). */
  criteria: Criterion[]
  /** How many criteria the card has (`criteria.length` unless `criteriaLimit` cut the list). */
  criteriaCount: number
  checklist: ChecklistItem[]
  history: StageChange[]
  /** The project's stages that are not archived, in board order: the destinations the card page's Move control offers. */
  stages: { key: string; name: string }[]
  /** Who the card waits on (see `BoardCard.waitingOn`); null for an archived card. */
  waitingOn: WaitingOn | null
  /** The open blocking questions and Decisions, by entry number: what stops a forward move and an approval. */
  openBlocking: OpenBlocker[]
}

/**
 * One card with everything: its stage, criteria by `position, number`, approval columns, creator and
 * stage history, oldest first, the project's stages and what it waits on. Archived cards are returned. Six queries however many
 * entries there are (the last reads the open questions of the card). The browser reads every criterion.
 * With `criteriaLimit` (the agent API) at most that many criteria are read, the first by `position, number`, and `criteriaCount`
 * says how many there are (one more statement, `count(*)`); the checklist reads the count, not the rows.
 */
export async function getCard(
  db: Db,
  actor: Actor,
  rawSlug: string,
  rawNumber: unknown,
  o: { criteriaLimit?: number } = {},
): Promise<ReadResult<CardDetail>> {
  const number = parseNumber(rawNumber)
  const project = number === null ? null : await visibleProject(db, actor.id, rawSlug)
  if (!project || number === null) return NOT_FOUND
  const [row] = await db
    .select({
      card: cards,
      stageKey: projectStages.key,
      stageName: projectStages.name,
      roleId: projectRoles.id,
      roleKey: projectRoles.key,
      roleName: projectRoles.name,
      roleArchivedAt: projectRoles.archivedAt,
      creatorId: users.id,
      creatorName: users.displayName,
      creatorHandle: users.handle,
      creatorKind: users.kind,
    })
    .from(cards)
    .innerJoin(projectStages, and(eq(projectStages.projectId, cards.projectId), eq(projectStages.id, cards.stageId)))
    .innerJoin(users, eq(users.id, cards.createdByUserId))
    .leftJoin(projectRoles, and(eq(projectRoles.projectId, projectStages.projectId), eq(projectRoles.id, projectStages.actingRoleId)))
    .where(and(eq(cards.projectId, project.id), eq(cards.number, number)))
    .limit(1)
  if (!row) return NOT_FOUND
  const { card } = row
  const criteriaQuery = db
    .select({ number: cardAcceptanceCriteria.number, text: cardAcceptanceCriteria.text, position: cardAcceptanceCriteria.position })
    .from(cardAcceptanceCriteria)
    .where(eq(cardAcceptanceCriteria.cardId, card.id))
    .orderBy(asc(cardAcceptanceCriteria.position), asc(cardAcceptanceCriteria.number))
  const criteria = o.criteriaLimit === undefined ? await criteriaQuery : await criteriaQuery.limit(Math.max(0, Math.trunc(o.criteriaLimit)))
  const criteriaCount = o.criteriaLimit === undefined ? criteria.length : await criteriaCountOf(db, card.id)
  const fromStage = alias(projectStages, 'from_stage')
  const toStage = alias(projectStages, 'to_stage')
  const history = await db
    .select({
      kind: cardStageChanges.kind,
      fromStage: fromStage.name,
      fromStageKey: fromStage.key,
      toStage: toStage.name,
      actor: users.displayName,
      actorKind: users.kind,
      note: cardStageChanges.note,
      cardVersion: cardStageChanges.cardVersion,
      at: cardStageChanges.createdAt,
    })
    .from(cardStageChanges)
    .innerJoin(toStage, and(eq(toStage.projectId, cardStageChanges.projectId), eq(toStage.id, cardStageChanges.toStageId)))
    .leftJoin(fromStage, and(eq(fromStage.projectId, cardStageChanges.projectId), eq(fromStage.id, cardStageChanges.fromStageId)))
    .innerJoin(users, eq(users.id, cardStageChanges.actorUserId))
    .where(and(eq(cardStageChanges.projectId, project.id), eq(cardStageChanges.cardId, card.id)))
    .orderBy(asc(cardStageChanges.createdAt), asc(cardStageChanges.cardVersion))
  const stages = await db
    .select({ key: projectStages.key, name: projectStages.name })
    .from(projectStages)
    .where(and(eq(projectStages.projectId, project.id), isNull(projectStages.archivedAt)))
    .orderBy(asc(projectStages.position), asc(projectStages.key))
  const open = (await openSummaries(db, { cardId: card.id })).get(card.id)
  const stageRole = row.roleId ? { id: row.roleId, key: row.roleKey!, name: row.roleName!, inactive: row.roleArchivedAt !== null } : null
  return {
    ok: true,
    canManage: project.canManage,
    canApprove: project.canApprove,
    value: {
      number: card.number,
      title: card.title,
      type: card.type,
      priority: card.priority,
      problem: card.problem,
      technicalApproach: card.technicalApproach,
      testPlan: card.testPlan,
      qaPlan: card.qaPlan,
      releaseNotes: card.releaseNotes,
      designNotes: card.designNotes,
      touchesUi: card.touchesUi,
      securityRelevant: card.securityRelevant,
      stage: { key: row.stageKey, name: row.stageName },
      position: card.position,
      blockedReason: card.blockedReason,
      blockedAt: card.blockedAt,
      branch: card.branch,
      prUrl: card.prUrl,
      stagingUrl: card.stagingUrl,
      commitSha: card.commitSha,
      version: card.version,
      approvedByUserId: card.approvedByUserId,
      approvedAt: card.approvedAt,
      approvedVersion: card.approvedVersion,
      archivedAt: card.archivedAt,
      createdAt: card.createdAt,
      updatedAt: card.updatedAt,
      createdBy: { id: row.creatorId, displayName: row.creatorName, handle: row.creatorHandle, kind: row.creatorKind },
      criteria,
      criteriaCount,
      checklist: checklistFor(card, criteriaCount),
      history,
      stages,
      waitingOn: waitingOn(open?.oldest ?? null, stageRole, card.archivedAt !== null),
      openBlocking: open?.blocking ?? [],
    },
  }
}

/**
 * One page of a card's criteria, by `position, number`, after `(position, number)` of `after` when given, at most `limit`, with
 * how many the card has and whether more follow (the agent API's `GET /cards/{n}/criteria`). An archived card's criteria are
 * returned, as `getCard` does. Read with the viewer's access; an unknown card or project is `not-found`. Four statements: access,
 * the card, the page (`limit + 1` rows, the keyset `(position, number) > after`), the count. Plain `Db`, no lock, nothing written.
 * A criterion's position and number never change today (`criterionEnd` puts a new one last and nothing reorders), so paging lists
 * each criterion that exists for the whole paging once, and one added meanwhile comes last. If a later task adds reordering it must
 * revisit this (specs/features/cards.md).
 */
export async function listCriteria(
  db: Db,
  actor: Actor,
  rawSlug: string,
  rawNumber: unknown,
  o: { after?: { position: number; number: number }; limit: number },
): Promise<{ ok: true; value: { criteria: Criterion[]; count: number; hasMore: boolean } } | { ok: false; reason: 'not-found' }> {
  const number = parseNumber(rawNumber)
  const project = number === null ? null : await visibleProject(db, actor.id, rawSlug)
  if (!project || number === null) return NOT_FOUND
  const [card] = await db
    .select({ id: cards.id })
    .from(cards)
    .where(and(eq(cards.projectId, project.id), eq(cards.number, number)))
    .limit(1)
  if (!card) return NOT_FOUND
  const limit = Math.max(1, Math.trunc(o.limit))
  const rows = await db
    .select({ number: cardAcceptanceCriteria.number, text: cardAcceptanceCriteria.text, position: cardAcceptanceCriteria.position })
    .from(cardAcceptanceCriteria)
    .where(
      and(
        eq(cardAcceptanceCriteria.cardId, card.id),
        o.after
          ? sql`(${cardAcceptanceCriteria.position}, ${cardAcceptanceCriteria.number}) > (${o.after.position}::integer, ${o.after.number}::integer)`
          : undefined,
      ),
    )
    .orderBy(asc(cardAcceptanceCriteria.position), asc(cardAcceptanceCriteria.number))
    .limit(limit + 1)
  const count = await criteriaCountOf(db, card.id)
  return { ok: true, value: { criteria: rows.slice(0, limit), count, hasMore: rows.length > limit } }
}

// ---------------------------------------------------------------- writing: the card

/**
 * Creates a card in the project's Backlog stage (the stage with key `backlog` that is not archived;
 * none means `no-stage`, and nothing is written, not even a number). Its number comes from
 * `projects.last_card_number + 1` in the same transaction, which also locks the project row.
 * It goes after the last card of the stage, starts at version 1, and gets its `create` history row.
 */
export async function createCard(db: Db, actor: Actor, rawSlug: string, raw: unknown): Promise<Result<Written>> {
  const parsed = parseCardInput(raw)
  if (!parsed.ok) return invalid(parsed.fields)
  const input = parsed.data
  const slug = parseSlug(rawSlug)

  return guarded(() =>
    db.transaction(async (tx): Promise<Result<Written>> => {
      // Access first, without the lock: a refused actor must not wait on one.
      const open = slug ? await openProject(tx, actor.id, slug, false) : NOT_FOUND
      if (!open.ok) return open
      // The counter update is the lock (an UPDATE takes the row `for no key update`) and the number.
      const [counter] = await tx
        .update(projects)
        .set({ lastCardNumber: sql`${projects.lastCardNumber} + 1` })
        .where(and(eq(projects.id, open.projectId), isNull(projects.archivedAt)))
        .returning({ number: projects.lastCardNumber })
      if (!counter) return NOT_FOUND
      // The lock is held now: decide access again with a fresh statement (see openProject). The number
      // just taken is not kept, so the transaction is aborted.
      const again = await decideAccess(tx, actor.id, slug!)
      if (!again.ok) throw new Refused(again)
      const [stage] = await tx
        .select({ id: projectStages.id })
        .from(projectStages)
        .where(and(eq(projectStages.projectId, open.projectId), eq(projectStages.key, 'backlog'), isNull(projectStages.archivedAt)))
        .limit(1)
      // Abort the transaction so the number just taken is not burned.
      if (!stage) throw new NoStage()
      const [last] = await tx
        .select({ next: sql<number>`coalesce(max(${cards.position}) + 1, 0)` })
        .from(cards)
        .where(and(eq(cards.projectId, open.projectId), eq(cards.stageId, stage.id)))
      const [card] = await tx
        .insert(cards)
        .values({
          ...input,
          projectId: open.projectId,
          number: counter.number,
          stageId: stage.id,
          position: last!.next,
          createdByUserId: actor.id,
        })
        .returning()
      const entry = await recordStageChange(tx, {
        projectId: open.projectId,
        cardId: card!.id,
        actorId: actor.id,
        fromStageId: null,
        toStageId: stage.id,
        kind: 'create',
        cardVersion: card!.version,
      })
      await audit({ tx, actorId: actor.id, actorKind: open.kind, projectId: open.projectId, card: card!, canApprove: open.canApprove }, CARD_CREATE, {
        title: card!.title,
        type: card!.type,
        stage: 'backlog',
        entry,
      })
      return { ok: true, value: { number: card!.number, version: card!.version, changed: true, entry } }
    }),
  )
}

// ---------------------------------------------------------------- the freeze rule

type ContentChange = {
  /** The caller's confirmation (`confirmReturn`). */
  confirmReturn: boolean
  /** What the card will look like after the change, for the checklist. */
  after: { fields: ChecklistFields; criteriaCount: number }
  /** Writes made before the version bump (the criteria table). Runs only when nothing is refused. */
  apply?: () => Promise<void>
  set?: CardSet
  action: string
  details: (version: number) => Record<string, unknown>
}

/**
 * THE freeze rule, for every write that changes what the card says (editCard and the three criterion
 * writes; not links, block or archive). The caller has already seen that something really changes.
 *   - In an approved stage the change needs `confirmReturn` (else `needs-confirmation`, nothing written).
 *   - In `awaiting-approval` it is written without confirmation, and the card goes back when the
 *     checklist is incomplete after the change.
 *   - A card that goes back needs a usable `refining` stage (else `no-stage`, nothing written). It goes to
 *     the end of Refining (not subject to the limit), its approval columns are cleared, and all of it
 *     is ONE change: one version bump, one `edit_return` history row, `returned` in the audit row.
 */
async function writeContent(ctx: Ctx, o: ContentChange): Promise<Result<ContentWritten>> {
  const stage = await stageById(ctx.tx, ctx.projectId, ctx.card.stageId)
  const approved = isApprovedStage(stage.key)
  if (approved && !o.confirmReturn) return { ok: false, reason: 'needs-confirmation' }
  const returns = approved || (stage.key === 'awaiting-approval' && !isComplete(checklistFor(o.after.fields, o.after.criteriaCount)))
  const refining = returns ? await stageByKey(ctx.tx, ctx.projectId, 'refining') : null
  if (returns && !refining) return { ok: false, reason: 'no-stage' }

  await o.apply?.()
  const set: CardSet = { ...o.set }
  if (refining) {
    Object.assign(set, CLEAR_APPROVAL, { stageId: refining.id, position: await endPosition(ctx.tx, ctx.projectId, refining.id) })
  }
  const version = await bump(ctx.tx, ctx.card, set)
  // A change that also returns the card to Refining is one stage change: its handoff is the only entry (SPEC section 6).
  const entry = refining
    ? await writeHistory(ctx, stage.id, refining.id, 'edit_return', null, version)
    : await writeEvent(ctx, 'card_changed', { cardVersion: version })
  await audit(ctx, o.action, { ...o.details(version), entry, ...(refining ? { returned: true, from: stage.key } : {}) })
  return { ok: true, value: { number: ctx.card.number, version, changed: true, returned: refining !== null, entry } }
}

const unchangedContent = (card: CardRow): Result<ContentWritten> => ({
  ok: true,
  value: { number: card.number, version: card.version, changed: false, returned: false },
})

/** Parses what the four content writes share: the base version and the confirmation. */
function contentInput(baseVersion: unknown, raw: unknown) {
  return { base: parseBaseVersion(baseVersion), confirm: parseConfirmReturn(raw) }
}

// The only fields whose old and new values go in the audit row; long text stays out of the log.
const AUDITED_VALUES = ['title', 'type', 'priority', 'touchesUi', 'securityRelevant'] as const

/**
 * Replaces the card's content fields as a set, based on `baseVersion`. Does NOT change the stage.
 * Saving what is already there is `changed: false`.
 */
export async function editCard(
  db: Db,
  actor: Actor,
  slug: string,
  number: unknown,
  baseVersion: unknown,
  raw: unknown,
): Promise<Result<ContentWritten>> {
  const { base, confirm } = contentInput(baseVersion, raw)
  const parsed = parseCardInput(raw)
  if (!base.ok || !parsed.ok || !confirm.ok) {
    return invalid(!base.ok ? base.fields : undefined, !parsed.ok ? parsed.fields : undefined, !confirm.ok ? confirm.fields : undefined)
  }
  const input = parsed.data

  return withCard(db, actor, slug, number, base.data, (ctx) => applyContent(ctx, input, confirm.data))
}

/** What `editCard` and `patchCard` share once the full set of content fields is known: compare, then the freeze rule. */
async function applyContent(ctx: Ctx, input: CardFields, confirmReturn: boolean): Promise<Result<ContentWritten>> {
  const fields = CONTENT_FIELDS.filter((f) => ctx.card[f] !== input[f])
  if (fields.length === 0) return unchangedContent(ctx.card)
  const changes: Record<string, { from: unknown; to: unknown }> = {}
  for (const f of AUDITED_VALUES) if (fields.includes(f)) changes[f] = { from: ctx.card[f], to: input[f] }
  return writeContent(ctx, {
    confirmReturn,
    after: { fields: input, criteriaCount: await criteriaCountOf(ctx.tx, ctx.card.id) },
    set: input,
    action: CARD_EDIT,
    details: (version) => ({ fields, version, changes }),
  })
}

/**
 * Changes only the content fields present in `raw`, merged over the card as it is under the project lock, based on
 * `baseVersion`; the same freeze rule, entry and audit row as editCard. `raw` may carry `confirmReturn`. Saving what is already
 * there, or sending no content field, is `changed: false`.
 */
export async function patchCard(
  db: Db,
  actor: Actor,
  slug: string,
  number: unknown,
  baseVersion: unknown,
  raw: unknown,
): Promise<Result<ContentWritten>> {
  const { base, confirm } = contentInput(baseVersion, raw)
  const parsed = parseCardPatch(raw)
  if (!base.ok || !parsed.ok || !confirm.ok) {
    return invalid(!base.ok ? base.fields : undefined, !parsed.ok ? parsed.fields : undefined, !confirm.ok ? confirm.fields : undefined)
  }
  const partial = parsed.data

  return withCard(db, actor, slug, number, base.data, (ctx) => {
    // Built from the card as it is under the lock, so a field the caller did not send keeps the value the caller read.
    const merged: Record<string, unknown> = {}
    for (const f of CONTENT_FIELDS) merged[f] = partial[f] !== undefined ? partial[f] : ctx.card[f]
    return applyContent(ctx, merged as CardFields, confirm.data)
  })
}

const LINK_FIELDS = ['branch', 'prUrl', 'stagingUrl', 'commitSha'] as const

/** Sets the branch, pull request, staging URL and commit, based on `baseVersion`. Empty means null. */
export async function setCardLinks(
  db: Db,
  actor: Actor,
  slug: string,
  number: unknown,
  baseVersion: unknown,
  raw: unknown,
): Promise<Result<Written>> {
  const base = parseBaseVersion(baseVersion)
  const parsed = parseLinksInput(raw)
  if (!base.ok || !parsed.ok) return invalid(!base.ok ? base.fields : undefined, !parsed.ok ? parsed.fields : undefined)
  const input = parsed.data

  return withCard(db, actor, slug, number, base.data, async (ctx) => {
    const fields = LINK_FIELDS.filter((f) => ctx.card[f] !== input[f])
    if (fields.length === 0) return unchanged(ctx.card)
    const version = await bump(ctx.tx, ctx.card, input)
    const entry = await writeEvent(ctx, 'card_changed', { cardVersion: version })
    await audit(ctx, CARD_SET_LINKS, { fields, version, entry })
    return { ok: true, value: { number: ctx.card.number, version, changed: true, entry } }
  })
}

// ---------------------------------------------------------------- writing: acceptance criteria

async function criterionEnd(tx: Tx, cardId: string): Promise<number> {
  const [last] = await tx
    .select({ next: sql<number>`coalesce(max(${cardAcceptanceCriteria.position}) + 1, 0)` })
    .from(cardAcceptanceCriteria)
    .where(eq(cardAcceptanceCriteria.cardId, cardId))
  return last!.next
}

/** Adds a criterion after the last one. Its number is `last_criterion_number + 1` and is never reused. */
export async function addCriterion(
  db: Db,
  actor: Actor,
  slug: string,
  number: unknown,
  baseVersion: unknown,
  raw: unknown,
): Promise<Result<CriterionWritten>> {
  const { base, confirm } = contentInput(baseVersion, raw)
  const parsed = parseCriterionInput(raw)
  if (!base.ok || !parsed.ok || !confirm.ok) {
    return invalid(!base.ok ? base.fields : undefined, !parsed.ok ? parsed.fields : undefined, !confirm.ok ? confirm.fields : undefined)
  }

  return withCard<CriterionWritten>(db, actor, slug, number, base.data, async (ctx) => {
    const criterionNumber = ctx.card.lastCriterionNumber + 1
    const r = await writeContent(ctx, {
      confirmReturn: confirm.data,
      after: { fields: ctx.card, criteriaCount: (await criteriaCountOf(ctx.tx, ctx.card.id)) + 1 },
      apply: async () => {
        await ctx.tx.insert(cardAcceptanceCriteria).values({
          cardId: ctx.card.id,
          number: criterionNumber,
          text: parsed.data.text,
          position: await criterionEnd(ctx.tx, ctx.card.id),
        })
      },
      set: { lastCriterionNumber: criterionNumber },
      action: CARD_CRITERION_ADD,
      details: (version) => ({ criterion: criterionNumber, version }),
    })
    return r.ok ? { ok: true, value: { ...r.value, criterionNumber } } : r
  })
}

async function findCriterion(tx: Tx, cardId: string, rawNumber: unknown) {
  const n = parseNumber(rawNumber)
  if (n === null) return null
  const [row] = await tx
    .select({ id: cardAcceptanceCriteria.id, number: cardAcceptanceCriteria.number, text: cardAcceptanceCriteria.text })
    .from(cardAcceptanceCriteria)
    .where(and(eq(cardAcceptanceCriteria.cardId, cardId), eq(cardAcceptanceCriteria.number, n)))
    .limit(1)
  return row ?? null
}

/** Changes the text of criterion `criterionNumber`. The same text is `changed: false`. An unknown criterion is `not-found`. */
export async function editCriterion(
  db: Db,
  actor: Actor,
  slug: string,
  number: unknown,
  baseVersion: unknown,
  criterionNumber: unknown,
  raw: unknown,
): Promise<Result<CriterionWritten>> {
  const { base, confirm } = contentInput(baseVersion, raw)
  const parsed = parseCriterionInput(raw)
  if (!base.ok || !parsed.ok || !confirm.ok) {
    return invalid(!base.ok ? base.fields : undefined, !parsed.ok ? parsed.fields : undefined, !confirm.ok ? confirm.fields : undefined)
  }

  return withCard<CriterionWritten>(db, actor, slug, number, base.data, async (ctx) => {
    const criterion = await findCriterion(ctx.tx, ctx.card.id, criterionNumber)
    if (!criterion) return NOT_FOUND
    if (criterion.text === parsed.data.text) {
      return {
        ok: true,
        value: { number: ctx.card.number, version: ctx.card.version, changed: false, returned: false, criterionNumber: criterion.number },
      }
    }
    const r = await writeContent(ctx, {
      confirmReturn: confirm.data,
      after: { fields: ctx.card, criteriaCount: await criteriaCountOf(ctx.tx, ctx.card.id) },
      apply: async () => {
        await ctx.tx.update(cardAcceptanceCriteria).set({ text: parsed.data.text }).where(eq(cardAcceptanceCriteria.id, criterion.id))
      },
      action: CARD_CRITERION_EDIT,
      details: (version) => ({ criterion: criterion.number, version }),
    })
    return r.ok ? { ok: true, value: { ...r.value, criterionNumber: criterion.number } } : r
  })
}

/** Deletes criterion `criterionNumber`. Its number is not given again. An unknown criterion is `not-found`. `raw` may carry `confirmReturn`. */
export async function removeCriterion(
  db: Db,
  actor: Actor,
  slug: string,
  number: unknown,
  baseVersion: unknown,
  criterionNumber: unknown,
  raw?: unknown,
): Promise<Result<CriterionWritten>> {
  const { base, confirm } = contentInput(baseVersion, raw)
  if (!base.ok || !confirm.ok) return invalid(!base.ok ? base.fields : undefined, !confirm.ok ? confirm.fields : undefined)

  return withCard<CriterionWritten>(db, actor, slug, number, base.data, async (ctx) => {
    const criterion = await findCriterion(ctx.tx, ctx.card.id, criterionNumber)
    if (!criterion) return NOT_FOUND
    const r = await writeContent(ctx, {
      confirmReturn: confirm.data,
      after: { fields: ctx.card, criteriaCount: (await criteriaCountOf(ctx.tx, ctx.card.id)) - 1 },
      apply: async () => {
        await ctx.tx.delete(cardAcceptanceCriteria).where(eq(cardAcceptanceCriteria.id, criterion.id))
      },
      action: CARD_CRITERION_REMOVE,
      details: (version) => ({ criterion: criterion.number, version }),
    })
    return r.ok ? { ok: true, value: { ...r.value, criterionNumber: criterion.number } } : r
  })
}

// ---------------------------------------------------------------- writing: block and archive (no base version)

/**
 * Blocks the card with a reason. Blocking a blocked card replaces the reason and keeps `blocked_at`;
 * the same reason is `changed: false`. No base version: it is a flag, not an edit of content.
 */
export async function blockCard(db: Db, actor: Actor, slug: string, number: unknown, raw: unknown): Promise<Result<Written>> {
  const parsed = parseBlockInput(raw)
  if (!parsed.ok) return invalid(parsed.fields)
  const { reason } = parsed.data

  return withCard(db, actor, slug, number, null, async (ctx) => {
    if (ctx.card.blockedReason === reason) return unchanged(ctx.card)
    const replaced = ctx.card.blockedReason !== null
    const version = await bump(ctx.tx, ctx.card, {
      blockedReason: reason,
      // Kept in SQL: reading it into a JS Date and writing it back would cut microseconds to milliseconds.
      blockedAt: sql`coalesce(${cards.blockedAt}, now())`,
    })
    // The reason itself stays out of the log (up to 2000 characters of free text).
    const entry = await writeEvent(ctx, 'blocked', { body: reason })
    await audit(ctx, CARD_BLOCK, { version, replaced, entry })
    return { ok: true, value: { number: ctx.card.number, version, changed: true, entry } }
  })
}

/** Removes the block. An unblocked card is `changed: false`. */
export async function unblockCard(db: Db, actor: Actor, slug: string, number: unknown): Promise<Result<Written>> {
  return withCard(db, actor, slug, number, null, async (ctx) => {
    if (ctx.card.blockedReason === null) return unchanged(ctx.card)
    const version = await bump(ctx.tx, ctx.card, { blockedReason: null, blockedAt: null })
    const entry = await writeEvent(ctx, 'unblocked')
    await audit(ctx, CARD_UNBLOCK, { version, entry })
    return { ok: true, value: { number: ctx.card.number, version, changed: true, entry } }
  })
}

/**
 * Archives the card (it leaves the board and can still be read). Already archived is `changed: false`.
 * `unarchiveCard` undoes it. No base version.
 */
export async function archiveCard(db: Db, actor: Actor, slug: string, number: unknown): Promise<Result<Written>> {
  return withCard(
    db,
    actor,
    slug,
    number,
    null,
    async (ctx) => {
      if (ctx.card.archivedAt !== null) return unchanged(ctx.card)
      const version = await bump(ctx.tx, ctx.card, { archivedAt: sql`now()` })
      const entry = await writeEvent(ctx, 'archived')
      await audit(ctx, CARD_ARCHIVE, { version, entry })
      return { ok: true, value: { number: ctx.card.number, version, changed: true, entry } }
    },
    { allowArchived: true, ownerOnly: true },
  )
}

/**
 * Brings an archived card back, at the end of the stage it was in. That stage missing or archived is
 * `no-stage`. Not subject to the Refining limit. Not archived is `changed: false`. No base version.
 * The one write besides `archiveCard` that gets past `archived`. No history row: the stage did not change.
 */
export async function unarchiveCard(db: Db, actor: Actor, slug: string, number: unknown): Promise<Result<Written>> {
  return withCard(
    db,
    actor,
    slug,
    number,
    null,
    async (ctx) => {
      if (ctx.card.archivedAt === null) return unchanged(ctx.card)
      const stage = await stageById(ctx.tx, ctx.projectId, ctx.card.stageId)
      if (stage.archived) return { ok: false, reason: 'no-stage' }
      const position = await endPosition(ctx.tx, ctx.projectId, stage.id)
      const version = await bump(ctx.tx, ctx.card, { archivedAt: null, position })
      const entry = await writeEvent(ctx, 'restored')
      await audit(ctx, CARD_UNARCHIVE, { version, entry })
      return { ok: true, value: { number: ctx.card.number, version, changed: true, entry } }
    },
    { allowArchived: true, ownerOnly: true },
  )
}

// ---------------------------------------------------------------- writing: moves and approval

/**
 * Moves a card by hand from the stage with key `raw.from` (the one the caller saw it in) to the stage with key
 * `raw.to` (and an optional `raw.note`). No base version.
 * The rules are `MOVE_RULES` (workflow.ts); the Refining limit and the checklist are checked here,
 * after the project lock, so the count is one nobody can change meanwhile. The card goes to the end of
 * its new stage. Leaving the approved stages for Backlog or Refining clears the approval columns.
 * Order: input, access, card, not archived, the card is still in `from` (`stage-changed`, carrying where it is
 * now), the target stage exists (`no-stage`), the table
 * (`not-allowed`; a stage that is not one of the eight default keys is never allowed), the same stage
 * (`changed: false`), an agent's handoff (`handoff-incomplete`), the open blocking questions when the move is forward, that
 * is the target has a higher position (`blocking-open`), the limit (`refining-full`) or the checklist (`not-ready`),
 * then the write. The summary `raw.note` and the four texts `verified`, `notVerified`, `changesMade` and `nextStep` go
 * to the stage change's handoff; none of them goes to the audit row.
 */
export async function moveCard(db: Db, actor: Actor, slug: string, number: unknown, raw: unknown): Promise<Result<Written>> {
  const parsed = parseMoveInput(raw)
  if (!parsed.ok) return invalid(parsed.fields)
  const { from: fromKey, to: toKey, note, ...texts } = parsed.data

  return withCard(db, actor, slug, number, null, async (ctx) => {
    // The caller says which stage it saw the card in. If the card has moved since (another tab, another
    // person), the answer is a refusal that says where it is now, before anything else is looked at.
    const source = await stageById(ctx.tx, ctx.projectId, ctx.card.stageId)
    if (source.key !== fromKey) {
      const [seen] = await ctx.tx
        .select({ name: projectStages.name })
        .from(projectStages)
        .where(and(eq(projectStages.projectId, ctx.projectId), eq(projectStages.key, fromKey)))
        .limit(1)
      return { ok: false, reason: 'stage-changed', from: fromKey, fromName: seen?.name ?? null, current: source.key, currentName: source.name }
    }
    const target = await stageByKey(ctx.tx, ctx.projectId, toKey)
    if (!target) return { ok: false, reason: 'no-stage' }
    if (!isStageKey(source.key) || !isStageKey(target.key)) return notAllowed(source, target)
    const rule = MOVE_RULES[source.key][target.key]
    if (rule.kind === 'same') return unchanged(ctx.card)
    if (rule.kind === 'refused') return notAllowed(source, target)
    // An agent's move carries a handoff (decision 17). Asked before the open questions: it is about the move itself.
    const missingHandoff = missingHandoffFields(ctx.actorKind, { note, ...texts })
    if (missingHandoff.length > 0) return { ok: false, reason: 'handoff-incomplete', missing: missingHandoff }
    // A forward move (a higher position) waits for the blocking questions of the card (decision 19). Read after the project
    // lock, which every thread write takes too, so this is the thread as of the last commit.
    if (isForward(source.position, target.position)) {
      const open = await openBlockers(ctx.tx, ctx.card.id)
      if (open.length > 0) return { ok: false, reason: 'blocking-open', open }
    }
    if (rule.kind === 'limit' && target.wipLimit !== null) {
      const [held] = await ctx.tx
        .select({ n: sql<number>`count(*)::int` })
        .from(cards)
        .where(and(eq(cards.projectId, ctx.projectId), eq(cards.stageId, target.id), isNull(cards.archivedAt)))
      if (held!.n >= target.wipLimit) return { ok: false, reason: 'refining-full', limit: target.wipLimit, count: held!.n }
    }
    if (rule.kind === 'checklist') {
      const missing = missingKeys(await checklistOf(ctx))
      if (missing.length > 0) return { ok: false, reason: 'not-ready', missing }
    }
    const clears = rule.kind === 'free' && rule.clearsApproval
    const version = await bump(ctx.tx, ctx.card, {
      stageId: target.id,
      position: await endPosition(ctx.tx, ctx.projectId, target.id),
      ...(clears ? CLEAR_APPROVAL : {}),
    })
    const entry = await writeHistory(ctx, source.id, target.id, 'move', note, version, texts)
    await audit(ctx, CARD_MOVE, { from: source.key, to: target.key, version, entry })
    return { ok: true, value: { number: ctx.card.number, version, changed: true, entry } }
  })
}

const MISSING_STAGE = (key: string, name: string): StageRow => ({ id: '', key, name, position: 0, wipLimit: null, archived: false })

/**
 * Approves a card that is waiting in `awaiting-approval`. The actor must be an enabled Approver (decided
 * again after the lock). Checks, in this order: the card is in `awaiting-approval` (`not-allowed`), the
 * approver right (`not-approver`), `baseVersion` is current (`stale`), no blocking question is open
 * (`blocking-open`), the checklist is still complete (`not-ready`). The card goes to the end of `ready` and gets its approval columns:
 * `approved_version` is the version the approver saw (`baseVersion`); the move itself makes the card's
 * version one higher.
 */
export async function approveCard(db: Db, actor: Actor, slug: string, number: unknown, baseVersion: unknown): Promise<Result<Written>> {
  const base = parseBaseVersion(baseVersion)
  if (!base.ok) return invalid(base.fields)

  return withCard(db, actor, slug, number, null, async (ctx) => {
    const source = await stageById(ctx.tx, ctx.projectId, ctx.card.stageId)
    const ready = await stageByKey(ctx.tx, ctx.projectId, 'ready')
    if (source.key !== 'awaiting-approval') return notAllowed(source, ready ?? MISSING_STAGE('ready', 'Ready'), 'approve')
    if (!ctx.canApprove) return { ok: false, reason: 'not-approver' }
    if (ctx.card.version !== base.data) return { ok: false, reason: 'stale', currentVersion: ctx.card.version }
    // An approval always waits for the blocking questions; the spec names "Approve" (decision 19).
    const open = await openBlockers(ctx.tx, ctx.card.id)
    if (open.length > 0) return { ok: false, reason: 'blocking-open', open, action: 'approve' }
    const missing = missingKeys(await checklistOf(ctx))
    if (missing.length > 0) return { ok: false, reason: 'not-ready', missing }
    if (!ready) return { ok: false, reason: 'no-stage' }
    const version = await bump(ctx.tx, ctx.card, {
      stageId: ready.id,
      position: await endPosition(ctx.tx, ctx.projectId, ready.id),
      approvedByUserId: ctx.actorId,
      approvedAt: sql`now()`,
      approvedVersion: base.data,
    })
    const entry = await writeHistory(ctx, source.id, ready.id, 'approve', null, version)
    await audit(ctx, CARD_APPROVE, { version, approvedVersion: base.data, entry })
    return { ok: true, value: { number: ctx.card.number, version, changed: true, entry } }
  }, { approver: true })
}

/**
 * Sends a card waiting in `awaiting-approval` back to the end of `refining` (not subject to the limit).
 * Same stage, right and version checks as `approveCard`; a reason is required (plain text, 1 to 2000)
 * and is stored as the history note, not in the audit row.
 */
export async function sendBackCard(
  db: Db,
  actor: Actor,
  slug: string,
  number: unknown,
  baseVersion: unknown,
  raw: unknown,
): Promise<Result<Written>> {
  const base = parseBaseVersion(baseVersion)
  const parsed = parseSendBackInput(raw)
  if (!base.ok || !parsed.ok) return invalid(!base.ok ? base.fields : undefined, !parsed.ok ? parsed.fields : undefined)

  return withCard(db, actor, slug, number, null, async (ctx) => {
    const source = await stageById(ctx.tx, ctx.projectId, ctx.card.stageId)
    const refining = await stageByKey(ctx.tx, ctx.projectId, 'refining')
    if (source.key !== 'awaiting-approval') return notAllowed(source, refining ?? MISSING_STAGE('refining', 'Refining'), 'send_back')
    if (!ctx.canApprove) return { ok: false, reason: 'not-approver' }
    if (ctx.card.version !== base.data) return { ok: false, reason: 'stale', currentVersion: ctx.card.version }
    if (!refining) return { ok: false, reason: 'no-stage' }
    const version = await bump(ctx.tx, ctx.card, {
      stageId: refining.id,
      position: await endPosition(ctx.tx, ctx.projectId, refining.id),
      // A card waiting for approval has none; cleared anyway so no card can land in Refining approved.
      ...CLEAR_APPROVAL,
    })
    const entry = await writeHistory(ctx, source.id, refining.id, 'send_back', parsed.data.reason, version)
    await audit(ctx, CARD_SEND_BACK, { version, entry })
    return { ok: true, value: { number: ctx.card.number, version, changed: true, entry } }
  }, { approver: true })
}
