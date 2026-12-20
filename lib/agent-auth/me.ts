import 'server-only'
import { and, asc, eq, isNull } from 'drizzle-orm'
import { unstable_rethrow } from 'next/navigation'
import { isDbTimeout } from '@/lib/db/timeout'
import { agentTokens, projectMemberRoles, projectMembers, projectRoles, projects, users } from '@/lib/db/schema'
import { describeAuthFailure, authenticateWith, type AgentContext, type AuthDb } from './authenticate'
import { NO_STORE_HEADERS, unauthorizedResponse, unavailableResponse } from './responses'

// GET /api/v1/me: who the token is. Ids, hashes and other projects are never in it.

export type AgentDescription = {
  agent: { handle: string; displayName: string; agentKind: string | null }
  project: { slug: string; name: string }
  /** Keys of the roles the member holds that are not archived, in the project's role order. */
  roles: string[]
  token: { prefix: string; label: string }
}

/** One read: the agent, the project, the roles held and the token's own prefix and label. Null when the token's row is gone. */
export async function describeAgent(db: Pick<AuthDb, 'select'>, context: AgentContext): Promise<AgentDescription | null> {
  const rows = await db
    .select({
      handle: users.handle,
      displayName: users.displayName,
      agentKind: users.agentKind,
      slug: projects.slug,
      projectName: projects.name,
      prefix: agentTokens.displayPrefix,
      label: agentTokens.label,
      roleKey: projectRoles.key,
    })
    .from(agentTokens)
    .innerJoin(
      projectMembers,
      and(eq(projectMembers.id, agentTokens.memberId), eq(projectMembers.projectId, agentTokens.projectId)),
    )
    .innerJoin(users, eq(users.id, projectMembers.userId))
    .innerJoin(projects, eq(projects.id, agentTokens.projectId))
    .leftJoin(projectMemberRoles, eq(projectMemberRoles.memberId, projectMembers.id))
    .leftJoin(
      projectRoles,
      and(eq(projectRoles.id, projectMemberRoles.roleId), isNull(projectRoles.archivedAt)),
    )
    .where(and(eq(agentTokens.id, context.tokenId), eq(agentTokens.projectId, context.projectId)))
    .orderBy(asc(projectRoles.position), asc(projectRoles.key))
  const first = rows[0]
  if (!first) return null
  return {
    agent: { handle: first.handle, displayName: first.displayName, agentKind: first.agentKind },
    project: { slug: first.slug, name: first.projectName },
    roles: rows.flatMap((r) => (r.roleKey === null ? [] : [r.roleKey])),
    token: { prefix: first.prefix, label: first.label },
  }
}

/** The answer of `GET /api/v1/me` for an authenticated agent: one read, 200 with `no-store`, or 401 when the token's row is gone. */
export async function meResponse(db: Pick<AuthDb, 'select'>, context: AgentContext, authorization: string | null): Promise<Response> {
  try {
    const body = await describeAgent(db, context)
    if (!body) return unauthorizedResponse()
    return Response.json(body, { headers: NO_STORE_HEADERS })
  } catch (error) {
    unstable_rethrow(error)
    // A lock or statement timeout is the read frame's to answer and log (503, the operation's name and the code only).
    if (isDbTimeout(error)) throw error
    console.error(`agent me failed: ${describeAuthFailure(error, authorization)}`)
    return unavailableResponse()
  }
}

/**
 * `GET /api/v1/me` as `tests/db/` runs it, with the database handle passed in: authenticate (`authenticateWith`: 401 or 503 with
 * the shared answers), then `meResponse`. Since task A6 the route itself is `agentRoute('me', meGet)` (lib/agent-api/frame.ts, which
 * goes through `withAgent` and adds the query and body-size checks before calling `meResponse`); `tests/db/agent-api-reads.test.ts`
 * runs that path with `handleWith`. This one stays for the authentication tests. Only `GET` is exported by the route, so other
 * methods get Next's 405; there is no CORS header.
 */
export async function handleMe(db: AuthDb, request: Request): Promise<Response> {
  const auth = await authenticateWith(db, request)
  if (!auth.ok) return auth.response
  return meResponse(db, auth.context, request.headers.get('authorization'))
}
