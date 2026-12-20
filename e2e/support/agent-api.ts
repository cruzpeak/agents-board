import postgres from 'postgres'
import { generateToken, hashToken, tokenPrefix } from '../../lib/agent-auth/token.ts'
import { assertLocalStack } from './local-stack.ts'
import { runId } from './session.ts'

export type TestAgent = {
  slug: string
  handle: string
  displayName: string
  projectName: string
  /** A throwaway token made for this test. Never printed; the tests send it in a header only. */
  token: string
  prefix: string
  label: string
  /** Revokes the token with SQL, the way the owner's screen will (task A4); the audit log is not touched. */
  revoke: () => Promise<void>
  remove: () => Promise<void>
}

const connect = () => postgres(process.env.POSTGRES_URL_NON_POOLING as string, { prepare: false, max: 1, connect_timeout: 10, onnotice: () => {} })

/** Projects and roles cannot be deleted (triggers), so every test shares this one project, made once and left in place. */
export const AGENT_PROJECT = { slug: 'e2e-agent-api', name: 'E2E Agent API' }

/**
 * Deletes an agent's rows of the call log (`agent_api_writes`), which the app never deletes: its trigger refuses a delete and its
 * foreign key keeps the agent's user row. Test tooling on the local stack only, so the triggers are switched off for this one
 * transaction (`session_replication_role` is local to it).
 */
async function dropCallLog(sql: ReturnType<typeof connect>, userId: string): Promise<void> {
  await sql.begin(async (tx) => {
    await tx`set local session_replication_role = replica`
    await tx`delete from public.agent_api_writes where user_id = ${userId}`
  })
}

/**
 * An agent with a token, on the local stack only: an agent user, its membership in the shared project (made on first use, with a
 * Developer and a QA role) holding both roles, and one active token. Everything is inserted with SQL, so no audit row is written;
 * `remove()` deletes the token, the membership and the agent, which leaves nothing but the shared project.
 */
export async function createAgentWithToken(): Promise<TestAgent> {
  assertLocalStack()
  const sql = connect()
  const id = runId()
  const handle = `e2eagent${id}`
  const displayName = `E2E Agent ${id}`
  const label = `e2e token ${id}`
  const token = generateToken()
  const remove = async () => {
    try {
      const [user] = await sql<{ id: string }[]>`select id from public.users where handle = ${handle}`
      if (user) {
        await dropCallLog(sql, user.id)
        await sql`delete from public.agent_tokens where member_id in (select id from public.project_members where user_id = ${user.id})`
        await sql`delete from public.project_member_roles where member_id in (select id from public.project_members where user_id = ${user.id})`
        await sql`delete from public.project_members where user_id = ${user.id}`
        await sql`delete from public.users where id = ${user.id}`
      }
    } finally {
      await sql.end({ timeout: 5 })
    }
  }
  try {
    const [owner] = await sql<{ id: string }[]>`select id from public.users where is_owner`
    await sql`insert into public.projects (slug, name) values (${AGENT_PROJECT.slug}, ${AGENT_PROJECT.name}) on conflict (slug) do nothing`
    const [project] = await sql<{ id: string }[]>`select id from public.projects where slug = ${AGENT_PROJECT.slug}`
    await sql`
      insert into public.project_roles (project_id, key, name, kind, position)
      values (${project!.id}, 'developer', 'Developer', 'participant', 1), (${project!.id}, 'qa', 'QA', 'participant', 2)
      on conflict do nothing`
    const roles = await sql<{ id: string; key: string }[]>`
      select id, key from public.project_roles where project_id = ${project!.id} and key in ('developer', 'qa')`
    const [user] = await sql<{ id: string }[]>`
      insert into public.users (kind, display_name, handle, agent_kind) values ('agent', ${displayName}, ${handle}, 'grok') returning id`
    const [member] = await sql<{ id: string }[]>`
      insert into public.project_members (project_id, user_id) values (${project!.id}, ${user!.id}) returning id`
    for (const role of roles) {
      await sql`insert into public.project_member_roles (member_id, role_id, project_id) values (${member!.id}, ${role.id}, ${project!.id})`
    }
    await sql`
      insert into public.agent_tokens (project_id, member_id, slot, token_hash, display_prefix, label, created_by_user_id)
      values (${project!.id}, ${member!.id}, 1, ${hashToken(token)}, ${tokenPrefix(token)}, ${label}, ${owner!.id})`
    const revoke = async () => {
      await sql`update public.agent_tokens set revoked_at = now(), revoked_by_user_id = ${owner!.id} where member_id = ${member!.id} and revoked_at is null`
    }
    return { slug: AGENT_PROJECT.slug, handle, displayName, projectName: AGENT_PROJECT.name, token, prefix: tokenPrefix(token), label, revoke, remove }
  } catch (failure) {
    await remove()
    throw failure
  }
}

/**
 * Removes the agents, memberships and tokens `createAgentWithToken` left behind when a run was killed before its cleanup ran
 * (handle `e2eagent*`). Runs once before the tests, on the local stack only. The shared project stays.
 */
export async function sweepStaleAgents(): Promise<void> {
  assertLocalStack()
  const sql = connect()
  try {
    const users = await sql<{ id: string }[]>`select id from public.users where kind = 'agent' and handle like 'e2eagent%'`
    for (const { id } of users) {
      await dropCallLog(sql, id)
      await sql`delete from public.agent_tokens where member_id in (select id from public.project_members where user_id = ${id})`
      await sql`delete from public.project_member_roles where member_id in (select id from public.project_members where user_id = ${id})`
      await sql`delete from public.project_members where user_id = ${id}`
      await sql`delete from public.users where id = ${id}`
    }
  } finally {
    await sql.end({ timeout: 5 })
  }
}
