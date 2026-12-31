// The limits the database enforces on users (users_*_check in the migration).
export const DISPLAY_NAME_MAX = 100
export const AGENT_KIND_MAX = 40
/** Most roles one call may name. A project has a handful; this only bounds what an untrusted form can send. */
export const ROLE_IDS_MAX = 50
export const SLUG_MAX = 40
/** How long `disableUser` and `enableUser` wait for a lock (the agent's user row, a project or a token) before answering `busy`. */
export const MEMBER_LOCK_TIMEOUT_MS = 5_000

/** users_handle_format_check: 2 to 32 characters, lowercase letters, numbers, `_` and `-`, not starting or ending with a separator. */
export const HANDLE_PATTERN = /^[a-z0-9][a-z0-9_-]{0,30}[a-z0-9]$/
/**
 * users_handle_reserved_check: names the app keeps for roles and tags. Mirrors the SQL list
 * (tests/db/members.test.ts compares the two, so they cannot drift apart).
 */
export const RESERVED_HANDLES = [
  'product', 'developer', 'qa', 'approver', 'tech-lead', 'security',
  'system', 'owner', 'admin', 'all', 'everyone', 'here', 'me',
] as const
