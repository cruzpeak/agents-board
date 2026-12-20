import postgres from 'postgres'
import { assertLocalStack } from './local-stack.ts'

// Plain SQL on the local stack (behind the same local-only guard as the other support files) for the tokens-screen tests:
// what the screen wrote to the audit log, and how many tokens an agent still holds. Nothing here reads a token or a hash.

const connect = () => postgres(process.env.POSTGRES_URL_NON_POOLING as string, { prepare: false, max: 1, connect_timeout: 10, onnotice: () => {} })

/** The `details` of the project's latest `token.create` audit row, as text (so a test can search it for what must not be there). */
export async function latestTokenCreateDetails(slug: string): Promise<string> {
  assertLocalStack()
  const sql = connect()
  try {
    const [row] = await sql<{ details: string }[]>`
      select a.details::text as details
      from public.audit_log a join public.projects p on p.id = a.project_id
      where p.slug = ${slug} and a.action = 'token.create'
      order by a.created_at desc, a.id desc limit 1`
    if (!row) throw new Error('no token.create audit row')
    return row.details
  } finally {
    await sql.end({ timeout: 5 })
  }
}

/** How many tokens the agent still holds that are not revoked (what the limit of two counts). */
export async function unrevokedTokenCount(slug: string, handle: string): Promise<number> {
  assertLocalStack()
  const sql = connect()
  try {
    const [row] = await sql<{ n: number }[]>`
      select count(*)::int as n
      from public.agent_tokens t
      join public.project_members m on m.id = t.member_id
      join public.users u on u.id = m.user_id
      join public.projects p on p.id = t.project_id
      where p.slug = ${slug} and u.handle = ${handle} and t.revoked_at is null`
    return row?.n ?? 0
  } finally {
    await sql.end({ timeout: 5 })
  }
}
