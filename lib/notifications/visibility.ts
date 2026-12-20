import 'server-only'
import { exists, isNull, or, sql, type SQL } from 'drizzle-orm'
import { notifications, projectMemberRoles, projectMembers, projectRoles } from '@/lib/db/schema'

/**
 * The ONE rule for "this item still reaches its member through a role": the item came by name (no role), or the member still
 * holds the role it came through and that role is not archived. A correlated condition on a row of `notifications`, so the inbox
 * (`openInboxWhere` in ./data.ts hides what fails it) and `notify` (./notify.ts closes the open tag items that fail it, which
 * would otherwise hold the member's one tag slot of the card) read the same text. Imports no data module.
 */
export function viaRoleVisible(): SQL {
  const held = exists(
    sql`(select 1 from ${projectMemberRoles}
      join ${projectMembers} on ${projectMembers.id} = ${projectMemberRoles.memberId}
      join ${projectRoles} on ${projectRoles.id} = ${projectMemberRoles.roleId}
      where ${projectMembers.projectId} = ${notifications.projectId}
        and ${projectMembers.userId} = ${notifications.userId}
        and ${projectMemberRoles.projectId} = ${notifications.projectId}
        and ${projectMemberRoles.roleId} = ${notifications.viaRoleId}
        and ${projectRoles.projectId} = ${notifications.projectId}
        and ${projectRoles.archivedAt} is null)`,
  )
  return or(isNull(notifications.viaRoleId), held)!
}
