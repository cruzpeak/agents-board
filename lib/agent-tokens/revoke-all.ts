import 'server-only'
import { and, eq, isNull, sql } from 'drizzle-orm'
import { writeAudit } from '@/lib/audit'
import type { Tx } from '@/lib/db/types'
import { agentTokens, projectMembers } from '@/lib/db/schema'

// Revoking every token of one agent, for `disableUser` and `enableUser` (decision 56: disabling an agent revokes all of its tokens, in every
// project, and enabling it again brings none back). It runs in the caller's transaction and takes no lock of its own beyond the row locks of its
// one UPDATE (the token rows, always last; specs/features/agents.md, "The call log and the lock order"). What the caller holds
// before it: `disableUser` holds the user row, then the projects where the agent is an approver (order user -> projects -> tokens);
// `enableUser` holds the user row and takes no project lock (order user -> tokens).
//
// This file imports nothing of lib/agent-auth: `lib/members/data.ts` imports it, and `lib/notifications/notify.ts` imports that.
// It never selects or returns `token_hash`: a token, or its hash, can reach no audit row and no log from here.

export const TOKEN_REVOKE = 'token.revoke'

/**
 * Revokes every token of `userId` that is not revoked yet, in every project the user is a member of (archived projects and
 * expired tokens included: an expired token keeps its place until revoked, and restoring a project plus enabling the agent must
 * not bring a token back). One statement. `revoked_at` is the transaction's `now()`: from `disableUser` it equals the new `disabled_at`; from `enableUser` it is the time of the enable;
 * `revoked_by_user_id` is the actor. A token already revoked is left alone (`revoked_at is null`; the trigger
 * `agent_tokens_revoke_once` would refuse to change it). Then one `token.revoke` audit row per token, written in a fixed order (project id, then
 * token id: the code's own order; a reader of the log cannot see it, the ids are random and the times equal), with the details of a manual revoke plus `via` (`user.disable` from `disableUser`; `user.enable` from `enableUser`, which sweeps a token the agent still holds, decision 56). Returns how many were revoked.
 */
export async function revokeTokensOfUser(tx: Tx, a: { actorId: string; userId: string; handle: string; via: 'user.disable' | 'user.enable' }): Promise<number> {
  const revoked = await tx
    .update(agentTokens)
    .set({ revokedAt: sql`now()`, revokedByUserId: a.actorId })
    .from(projectMembers)
    .where(
      and(
        eq(projectMembers.id, agentTokens.memberId),
        eq(projectMembers.projectId, agentTokens.projectId),
        eq(projectMembers.userId, a.userId),
        isNull(agentTokens.revokedAt),
      ),
    )
    .returning({
      id: agentTokens.id,
      projectId: agentTokens.projectId,
      memberId: agentTokens.memberId,
      label: agentTokens.label,
      prefix: agentTokens.displayPrefix,
    })
  revoked.sort((x, y) => (x.projectId < y.projectId ? -1 : x.projectId > y.projectId ? 1 : x.id < y.id ? -1 : x.id > y.id ? 1 : 0))
  for (const t of revoked) {
    await writeAudit(tx, {
      actorUserId: a.actorId,
      action: TOKEN_REVOKE,
      targetType: 'agent_token',
      targetId: t.id,
      projectId: t.projectId,
      details: { memberId: t.memberId, userId: a.userId, handle: a.handle, label: t.label, prefix: t.prefix, via: a.via },
    })
  }
  return revoked.length
}
