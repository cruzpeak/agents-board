// Hand-kept mirror of supabase/migrations/*.sql. The SQL is the source of
// truth; tests/db/schema-parity.test.ts fails when this file drifts from it.
// Constraints, triggers and RLS live in the SQL only.
import {
  boolean,
  foreignKey,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  smallint,
  text,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core'
import { relations } from 'drizzle-orm'

const createdAt = () => timestamp('created_at', { withTimezone: true }).notNull().defaultNow()
const updatedAt = () => timestamp('updated_at', { withTimezone: true }).notNull().defaultNow()

export const users = pgTable('users', {
  id: uuid('id').primaryKey().defaultRandom(),
  kind: text('kind').$type<'human' | 'agent'>().notNull(),
  // People only. References auth.users(id) in the database.
  authUserId: uuid('auth_user_id').unique(),
  displayName: text('display_name').notNull(),
  handle: text('handle').notNull().unique(),
  // Agents only.
  agentKind: text('agent_kind'),
  isOwner: boolean('is_owner').notNull().default(false),
  disabledAt: timestamp('disabled_at', { withTimezone: true }),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
})

export const projects = pgTable('projects', {
  id: uuid('id').primaryKey().defaultRandom(),
  slug: text('slug').notNull().unique(),
  name: text('name').notNull(),
  description: text('description').notNull().default(''),
  // Last card number given in this project (the next card gets this plus one).
  lastCardNumber: integer('last_card_number').notNull().default(0),
  archivedAt: timestamp('archived_at', { withTimezone: true }),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
})

export const projectRoles = pgTable('project_roles', {
  id: uuid('id').primaryKey().defaultRandom(),
  projectId: uuid('project_id')
    .notNull()
    .references(() => projects.id),
  key: text('key').notNull(),
  name: text('name').notNull(),
  kind: text('kind').$type<'participant' | 'reviewer' | 'automation'>().notNull(),
  position: integer('position').notNull().default(0),
  archivedAt: timestamp('archived_at', { withTimezone: true }),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
})

export const projectMembers = pgTable('project_members', {
  id: uuid('id').primaryKey().defaultRandom(),
  projectId: uuid('project_id')
    .notNull()
    .references(() => projects.id),
  userId: uuid('user_id')
    .notNull()
    .references(() => users.id),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
})

export const projectMemberRoles = pgTable(
  'project_member_roles',
  {
    memberId: uuid('member_id').notNull(),
    roleId: uuid('role_id').notNull(),
    projectId: uuid('project_id').notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.memberId, t.roleId] }),
    foreignKey({
      columns: [t.projectId, t.memberId],
      foreignColumns: [projectMembers.projectId, projectMembers.id],
    }),
    foreignKey({
      columns: [t.projectId, t.roleId],
      foreignColumns: [projectRoles.projectId, projectRoles.id],
    }),
  ],
)

// An agent's bearer token: one row per token, for one membership. Only the SHA-256 of the token is stored (specs/features/agents.md).
export const agentTokens = pgTable(
  'agent_tokens',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    projectId: uuid('project_id').notNull(),
    memberId: uuid('member_id').notNull(),
    // 1 or 2: which of the membership's two places this token holds.
    slot: smallint('slot').notNull(),
    // Lowercase hex SHA-256 of the whole token. The token itself is never stored.
    tokenHash: text('token_hash').notNull().unique(),
    // The first 12 characters of the token ("aoa_" and 8 random ones).
    displayPrefix: text('display_prefix').notNull(),
    label: text('label').notNull(),
    createdByUserId: uuid('created_by_user_id')
      .notNull()
      .references(() => users.id),
    createdAt: createdAt(),
    lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
    expiresAt: timestamp('expires_at', { withTimezone: true }),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    revokedByUserId: uuid('revoked_by_user_id').references(() => users.id),
  },
  (t) => [
    foreignKey({
      columns: [t.projectId, t.memberId],
      foreignColumns: [projectMembers.projectId, projectMembers.id],
    }),
  ],
)

// The agent API's call log and idempotency store (task A7). No foreign key to agent_tokens or project_members: removing a
// membership deletes its tokens and must neither block on this log nor lose its rows.
export const agentApiWrites = pgTable('agent_api_writes', {
  id: uuid('id').primaryKey().defaultRandom(),
  projectId: uuid('project_id')
    .notNull()
    .references(() => projects.id),
  userId: uuid('user_id')
    .notNull()
    .references(() => users.id),
  memberId: uuid('member_id').notNull(),
  tokenId: uuid('token_id').notNull(),
  via: text('via').notNull().default('rest'),
  operation: text('operation').notNull(),
  status: smallint('status').notNull(),
  cardNumber: integer('card_number'),
  entryNumber: integer('entry_number'),
  idempotencyKey: text('idempotency_key'),
  requestHash: text('request_hash'),
  response: jsonb('response').$type<Record<string, unknown>>(),
  createdAt: createdAt(),
})

export type NotificationCause = 'question' | 'handoff' | 'tag' | 'answer' | 'decision_picked' | 'withdrawn'
export type NotificationClosedHow = 'acted' | 'dismissed' | 'obsolete'

// supabase/migrations/20261212120000_notifications.sql: one row per member told about one entry (specs/features/threads.md, "Notifications").
export const notifications = pgTable(
  'notifications',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    projectId: uuid('project_id').notNull(),
    userId: uuid('user_id').notNull(),
    cardId: uuid('card_id').notNull(),
    entryId: uuid('entry_id').notNull(),
    cause: text('cause').$type<NotificationCause>().notNull(),
    viaRoleId: uuid('via_role_id'),
    createdAt: createdAt(),
    closedAt: timestamp('closed_at', { withTimezone: true }),
    closedHow: text('closed_how').$type<NotificationClosedHow>(),
  },
  (t) => [
    foreignKey({ columns: [t.projectId, t.userId], foreignColumns: [projectMembers.projectId, projectMembers.userId] }),
    foreignKey({ columns: [t.projectId, t.cardId], foreignColumns: [cards.projectId, cards.id] }),
    foreignKey({ columns: [t.cardId, t.entryId], foreignColumns: [cardEntries.cardId, cardEntries.id] }),
    foreignKey({ columns: [t.projectId, t.viaRoleId], foreignColumns: [projectRoles.projectId, projectRoles.id] }),
  ],
)

export const auditLog = pgTable('audit_log', {
  id: uuid('id').primaryKey().defaultRandom(),
  actorUserId: uuid('actor_user_id')
    .notNull()
    .references(() => users.id),
  action: text('action').notNull(),
  targetType: text('target_type').notNull(),
  targetId: uuid('target_id'),
  projectId: uuid('project_id').references(() => projects.id),
  details: jsonb('details').$type<Record<string, unknown>>().notNull().default({}),
  createdAt: createdAt(),
})

export const projectStages = pgTable('project_stages', {
  id: uuid('id').primaryKey().defaultRandom(),
  projectId: uuid('project_id')
    .notNull()
    .references(() => projects.id),
  key: text('key').notNull(),
  name: text('name').notNull(),
  position: integer('position').notNull().default(0),
  wipLimit: integer('wip_limit'),
  // The role that acts in this stage (a role of the same project); null when nobody does.
  actingRoleId: uuid('acting_role_id'),
  archivedAt: timestamp('archived_at', { withTimezone: true }),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
})

export const cards = pgTable(
  'cards',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    projectId: uuid('project_id')
      .notNull()
      .references(() => projects.id),
    number: integer('number').notNull(),
    title: text('title').notNull(),
    type: text('type').$type<'feature' | 'bug' | 'chore' | 'content'>().notNull(),
    priority: text('priority').$type<'high' | 'medium' | 'low'>(),
    problem: text('problem').notNull().default(''),
    technicalApproach: text('technical_approach').notNull().default(''),
    testPlan: text('test_plan').notNull().default(''),
    qaPlan: text('qa_plan').notNull().default(''),
    releaseNotes: text('release_notes').notNull().default(''),
    designNotes: text('design_notes').notNull().default(''),
    touchesUi: boolean('touches_ui').notNull().default(false),
    securityRelevant: boolean('security_relevant').notNull().default(false),
    stageId: uuid('stage_id').notNull(),
    position: integer('position').notNull().default(0),
    blockedReason: text('blocked_reason'),
    blockedAt: timestamp('blocked_at', { withTimezone: true }),
    branch: text('branch'),
    prUrl: text('pr_url'),
    stagingUrl: text('staging_url'),
    commitSha: text('commit_sha'),
    version: integer('version').notNull().default(1),
    approvedByUserId: uuid('approved_by_user_id').references(() => users.id),
    approvedAt: timestamp('approved_at', { withTimezone: true }),
    approvedVersion: integer('approved_version'),
    lastCriterionNumber: integer('last_criterion_number').notNull().default(0),
    // Number of the card's latest thread entry (card_entries.number).
    lastEntryNumber: integer('last_entry_number').notNull().default(0),
    archivedAt: timestamp('archived_at', { withTimezone: true }),
    createdByUserId: uuid('created_by_user_id')
      .notNull()
      .references(() => users.id),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    foreignKey({
      columns: [t.projectId, t.stageId],
      foreignColumns: [projectStages.projectId, projectStages.id],
    }),
  ],
)

export const cardAcceptanceCriteria = pgTable('card_acceptance_criteria', {
  id: uuid('id').primaryKey().defaultRandom(),
  cardId: uuid('card_id')
    .notNull()
    .references(() => cards.id),
  number: integer('number').notNull(),
  text: text('text').notNull(),
  position: integer('position').notNull().default(0),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
})

export const cardStageChanges = pgTable(
  'card_stage_changes',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    cardId: uuid('card_id').notNull(),
    projectId: uuid('project_id').notNull(),
    fromStageId: uuid('from_stage_id'),
    toStageId: uuid('to_stage_id').notNull(),
    actorUserId: uuid('actor_user_id')
      .notNull()
      .references(() => users.id),
    kind: text('kind').$type<'create' | 'move' | 'approve' | 'send_back' | 'edit_return'>().notNull(),
    note: text('note'),
    // The handoff fields (the note is its summary).
    verified: text('verified'),
    notVerified: text('not_verified'),
    changesMade: text('changes_made'),
    nextStep: text('next_step'),
    fromRoleId: uuid('from_role_id'),
    toRoleId: uuid('to_role_id'),
    cardVersion: integer('card_version').notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    foreignKey({ columns: [t.projectId, t.cardId], foreignColumns: [cards.projectId, cards.id] }),
    foreignKey({ columns: [t.projectId, t.fromStageId], foreignColumns: [projectStages.projectId, projectStages.id] }),
    foreignKey({ columns: [t.projectId, t.toStageId], foreignColumns: [projectStages.projectId, projectStages.id] }),
  ],
)

export const cardEntries = pgTable(
  'card_entries',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    projectId: uuid('project_id').notNull(),
    cardId: uuid('card_id').notNull(),
    number: integer('number').notNull(),
    kind: text('kind').$type<'comment' | 'question' | 'answer' | 'decision' | 'handoff' | 'event'>().notNull(),
    authorUserId: uuid('author_user_id')
      .notNull()
      .references(() => users.id),
    body: text('body'),
    addressedUserId: uuid('addressed_user_id').references(() => users.id),
    addressedRoleId: uuid('addressed_role_id'),
    answersEntryId: uuid('answers_entry_id'),
    blocking: boolean('blocking').notNull().default(false),
    closedAt: timestamp('closed_at', { withTimezone: true }),
    closedByUserId: uuid('closed_by_user_id').references(() => users.id),
    closedHow: text('closed_how').$type<'answered' | 'withdrawn' | 'picked'>(),
    closedAnswerEntryId: uuid('closed_answer_entry_id'),
    // A Decision closed as picked: the option, one of its own (card_entries_closed_option_fkey).
    closedOptionId: uuid('closed_option_id'),
    stageChangeId: uuid('stage_change_id'),
    eventType: text('event_type').$type<'blocked' | 'unblocked' | 'archived' | 'restored' | 'card_changed'>(),
    cardVersion: integer('card_version'),
    removedAt: timestamp('removed_at', { withTimezone: true }),
    removedByUserId: uuid('removed_by_user_id').references(() => users.id),
    createdAt: createdAt(),
  },
  (t) => [
    foreignKey({ columns: [t.projectId, t.cardId], foreignColumns: [cards.projectId, cards.id] }),
    foreignKey({ columns: [t.projectId, t.addressedRoleId], foreignColumns: [projectRoles.projectId, projectRoles.id] }),
  ],
)

export const cardDecisionOptions = pgTable(
  'card_decision_options',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    projectId: uuid('project_id').notNull(),
    cardId: uuid('card_id').notNull(),
    entryId: uuid('entry_id').notNull(),
    position: smallint('position').notNull(),
    // Both null once the owner removed the Decision's text.
    label: text('label'),
    tradeOff: text('trade_off'),
    recommended: boolean('recommended').notNull().default(false),
    createdAt: createdAt(),
  },
  (t) => [
    foreignKey({ columns: [t.projectId, t.cardId], foreignColumns: [cards.projectId, cards.id] }),
    foreignKey({ columns: [t.cardId, t.entryId], foreignColumns: [cardEntries.cardId, cardEntries.id] }),
  ],
)

export const cardEntryTags = pgTable(
  'card_entry_tags',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    projectId: uuid('project_id').notNull(),
    entryId: uuid('entry_id').notNull(),
    taggedUserId: uuid('tagged_user_id').references(() => users.id),
    taggedRoleId: uuid('tagged_role_id'),
    createdAt: createdAt(),
  },
  (t) => [
    foreignKey({ columns: [t.projectId, t.entryId], foreignColumns: [cardEntries.projectId, cardEntries.id] }),
    foreignKey({ columns: [t.projectId, t.taggedRoleId], foreignColumns: [projectRoles.projectId, projectRoles.id] }),
  ],
)

export const usersRelations = relations(users, ({ many }) => ({
  memberships: many(projectMembers),
}))

export const projectsRelations = relations(projects, ({ many }) => ({
  roles: many(projectRoles),
  stages: many(projectStages),
  members: many(projectMembers),
}))

export const projectRolesRelations = relations(projectRoles, ({ one }) => ({
  project: one(projects, { fields: [projectRoles.projectId], references: [projects.id] }),
}))

export const projectStagesRelations = relations(projectStages, ({ one }) => ({
  project: one(projects, { fields: [projectStages.projectId], references: [projects.id] }),
}))

export const projectMembersRelations = relations(projectMembers, ({ one, many }) => ({
  project: one(projects, { fields: [projectMembers.projectId], references: [projects.id] }),
  user: one(users, { fields: [projectMembers.userId], references: [users.id] }),
  roles: many(projectMemberRoles),
}))

export const projectMemberRolesRelations = relations(projectMemberRoles, ({ one }) => ({
  member: one(projectMembers, { fields: [projectMemberRoles.memberId], references: [projectMembers.id] }),
  role: one(projectRoles, { fields: [projectMemberRoles.roleId], references: [projectRoles.id] }),
}))
