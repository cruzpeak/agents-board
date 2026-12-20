import { auditLog } from '@/lib/db/schema'
import type { Tx } from '@/lib/db/types'

export type AuditEntry = {
  /** The user who did it. Always a real `users.id`. */
  actorUserId: string
  /** Dotted name, for example `project.create`. 1 to 100 characters. */
  action: string
  /** What it was done to, for example `project`. 1 to 100 characters. */
  targetType: string
  targetId?: string | null
  /** The project it belongs to, when there is one. */
  projectId?: string | null
  /** Small JSON object with what a reader of the log needs (old and new values, keys). Never secrets. */
  details?: Record<string, unknown>
}

/**
 * Writes one audit row and returns its id.
 *
 * Every change to the data writes its audit row in the SAME transaction as the
 * change, through this function, so either both exist or neither does. It asks
 * for a `Tx`, which only exists inside `db.transaction(...)`, so it cannot be
 * called with the plain client by mistake. `audit_log` is append-only in SQL.
 */
export async function writeAudit(tx: Tx, entry: AuditEntry): Promise<string> {
  const [row] = await tx
    .insert(auditLog)
    .values({
      actorUserId: entry.actorUserId,
      action: entry.action,
      targetType: entry.targetType,
      targetId: entry.targetId ?? null,
      projectId: entry.projectId ?? null,
      details: entry.details ?? {},
    })
    .returning({ id: auditLog.id })
  return row!.id
}
