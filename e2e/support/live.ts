import postgres from 'postgres'
import { assertLocalStack } from './local-stack.ts'

// Writes that happen "behind the page's back", for the browser tests of the card page's live updates (specs/features/threads.md, "Live updates"):
// what another tab, an agent or a token would do. Plain SQL on the local stack, behind the same local-only guard. They use the real
// numbering rule (the card's counter, then the entry), but write no audit row: a test that needs the real write path posts through the
// second page instead.

/** Appends comments to a card's thread as the owner, numbered after the last one. Returns the numbers given. */
export async function addComments(slug: string, cardNumber: number, bodies: string[]): Promise<number[]> {
  assertLocalStack()
  const sql = postgres(process.env.POSTGRES_URL_NON_POOLING as string, { prepare: false, max: 1, connect_timeout: 10, onnotice: () => {} })
  try {
    return await sql.begin(async (tx) => {
      const [card] = await tx<{ id: string; projectId: string }[]>`
        select c.id, c.project_id as "projectId" from public.cards c join public.projects p on p.id = c.project_id
        where p.slug = ${slug} and c.number = ${cardNumber} for update of c`
      if (!card) throw new Error(`no card ${cardNumber} in ${slug}`)
      const [owner] = await tx<{ id: string }[]>`select id from public.users where is_owner`
      const numbers: number[] = []
      for (const body of bodies) {
        const [counter] = await tx<{ n: number }[]>`update public.cards set last_entry_number = last_entry_number + 1 where id = ${card.id} returning last_entry_number as n`
        await tx`
          insert into public.card_entries (project_id, card_id, number, kind, author_user_id, body)
          values (${card.projectId}, ${card.id}, ${counter!.n}, 'comment', ${owner!.id}, ${body})`
        numbers.push(counter!.n)
      }
      return numbers
    })
  } finally {
    await sql.end({ timeout: 5 })
  }
}

/** The one agent the layout tests address; its handle never changes. */
export const LONG_NAME_AGENT_HANDLE = 'lvlongnameagent'

/**
 * Adds the fixed agent `LONG_NAME_AGENT_HANDLE` to a project, with a display name of the test's choosing (a very long one, for the
 * layout tests). It has no Auth account. A question addressed to an agent makes thread entries that name it, and an entry cannot be
 * deleted, so the agent cannot be removed afterwards. So the same `users` row is reused by every run (found by its handle, its name set
 * again) and only the membership is new, in the project the test made: nothing piles up in `users`.
 */
export async function addAgentMember(slug: string, displayName: string): Promise<string> {
  assertLocalStack()
  const sql = postgres(process.env.POSTGRES_URL_NON_POOLING as string, { prepare: false, max: 1, connect_timeout: 10, onnotice: () => {} })
  try {
    await sql.begin(async (tx) => {
      const [project] = await tx<{ id: string }[]>`select id from public.projects where slug = ${slug}`
      if (!project) throw new Error(`no project ${slug}`)
      const [found] = await tx<{ id: string }[]>`select id from public.users where handle = ${LONG_NAME_AGENT_HANDLE}`
      const user =
        found ??
        (
          await tx<{ id: string }[]>`
            insert into public.users (kind, display_name, handle, agent_kind) values ('agent', ${displayName}, ${LONG_NAME_AGENT_HANDLE}, 'grok') returning id`
        )[0]!
      await tx`update public.users set display_name = ${displayName} where id = ${user.id}`
      await tx`insert into public.project_members (project_id, user_id) values (${project.id}, ${user.id})`
    })
    return LONG_NAME_AGENT_HANDLE
  } finally {
    await sql.end({ timeout: 5 })
  }
}
