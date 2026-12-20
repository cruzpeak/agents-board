import { and, asc, eq, sql as dsql } from 'drizzle-orm'
import * as schema from '@/lib/db/schema'
import type { NotificationCause, NotificationClosedHow } from '@/lib/db/schema'
import { answerPost, messagesPost, movePost, questionsPost } from '@/lib/agent-api/handlers'
import { tokenFor, write } from './agent-api-support'
import { grantRole } from './decisions-support'
import { agentMember, world, type Tx, type World } from './threads-support'

// Fixtures shared by the notification tests (task A8a): the usual world plus agents holding each role, and a readable view of the
// `notifications` table. Every test builds its world inside a transaction that is rolled back.

export type Agent = { id: string; handle: string }

export type NWorld = World & {
  /** Product and QA. */
  grok: Agent
  /** Developer. */
  dev: Agent
  /** Developer, a second holder. */
  dev2: Agent
  /** Developer, disabled. */
  devOff: Agent
  /** Holds the Approver role. */
  apr: Agent
  /** Short names of every user of the world, for `notes`. */
  names: Record<string, string>
}

export async function nworld(tx: Tx): Promise<NWorld> {
  const w = await world(tx)
  const suffix = Math.random().toString(36).slice(2, 8)
  const make = async (base: string, roles: string[], opts: { disabled?: boolean } = {}): Promise<Agent> => {
    const handle = `${base}-${suffix}`
    const id = await agentMember(tx, w.id, handle, opts)
    for (const key of roles) await grantRole(tx, w, id, key)
    return { id, handle }
  }
  const grok = await make('grok', ['product', 'qa'])
  const dev = await make('dev', ['developer'])
  const dev2 = await make('dev2', ['developer'])
  const devOff = await make('devoff', ['developer'], { disabled: true })
  const apr = await make('apr', ['approver'])
  const names: Record<string, string> = {
    [w.owner]: 'owner',
    [w.reader]: 'reader',
    [w.agent.id]: 'agent',
    [w.gone.id]: 'gone',
    [grok.id]: 'grok',
    [dev.id]: 'dev',
    [dev2.id]: 'dev2',
    [devOff.id]: 'devOff',
    [apr.id]: 'apr',
  }
  return { ...w, grok, dev, dev2, devOff, apr, names }
}

export type Note = {
  who: string
  cause: NotificationCause
  card: number
  entry: number
  via: string | null
  closed: NotificationClosedHow | null
}

/** Every notification of the main project, as readable rows, ordered by card, entry, then who. */
export async function notes(tx: Tx, w: NWorld, only?: { card?: number }): Promise<Note[]> {
  const rows = await tx
    .select({
      userId: schema.notifications.userId,
      cause: schema.notifications.cause,
      card: schema.cards.number,
      entry: schema.cardEntries.number,
      via: schema.projectRoles.key,
      closed: schema.notifications.closedHow,
    })
    .from(schema.notifications)
    .innerJoin(schema.cards, eq(schema.cards.id, schema.notifications.cardId))
    .innerJoin(schema.cardEntries, eq(schema.cardEntries.id, schema.notifications.entryId))
    .leftJoin(schema.projectRoles, eq(schema.projectRoles.id, schema.notifications.viaRoleId))
    .where(and(eq(schema.notifications.projectId, w.id), only?.card === undefined ? undefined : eq(schema.cards.number, only.card)))
    .orderBy(asc(schema.cards.number), asc(schema.cardEntries.number))
  return rows
    .map((r) => ({ who: w.names[r.userId] ?? r.userId, cause: r.cause, card: r.card, entry: r.entry, via: r.via, closed: r.closed }))
    .sort((a, b) => a.card - b.card || a.entry - b.entry || a.who.localeCompare(b.who))
}

/** Just the open ones, as `who:cause` pairs sorted, for the many cases that only care who was told what. */
export async function open(tx: Tx, w: NWorld, card?: number): Promise<string[]> {
  return (await notes(tx, w, { card })).filter((n) => n.closed === null).map((n) => `${n.who}:${n.cause}`).sort()
}

/** All of them (open or closed) as `who:cause` pairs sorted. */
export async function told(tx: Tx, w: NWorld, card?: number): Promise<string[]> {
  return (await notes(tx, w, { card })).map((n) => `${n.who}:${n.cause}`).sort()
}

export const countNotes = async (tx: Tx, w: NWorld) => {
  const [r] = await tx.execute<{ n: number }>(dsql`select count(*)::int as n from public.notifications where project_id = ${w.id}`)
  return r!.n
}

/**
 * `count` open items for `userId` on card `cardNumber`, written with raw SQL in one statement (for the tests that need hundreds:
 * the count's cap, the byte budget, the paging). Each is its own `comment` entry numbered after the card's last, and its item
 * has cause `cause` (`answer` by default: not coalesced, no role). Returns the entry numbers, lowest first.
 */
export async function bulkItems(
  tx: Tx,
  w: NWorld,
  cardNumber: number,
  userId: string,
  count: number,
  o: { cause?: NotificationCause; viaRoleId?: string | null } = {},
): Promise<number[]> {
  const cause = o.cause ?? 'answer'
  const via = o.viaRoleId ?? null
  const rows = await tx.execute<{ number: number }>(dsql`
    with c as (
      update public.cards set last_entry_number = last_entry_number + ${count}::int
      where project_id = ${w.id}::uuid and number = ${cardNumber}::int
      returning id, last_entry_number as last
    ),
    e as (
      insert into public.card_entries (project_id, card_id, number, kind, author_user_id, body)
      select ${w.id}::uuid, c.id, c.last - ${count}::int + g, 'comment', ${w.owner}::uuid, 'bulk'
      from c, generate_series(1, ${count}::int) as g
      returning id, card_id, number
    ),
    n as (
      insert into public.notifications (project_id, user_id, card_id, entry_id, cause, via_role_id)
      select ${w.id}::uuid, ${userId}::uuid, e.card_id, e.id, ${cause}::text, ${via}::uuid from e
      returning entry_id
    )
    select e.number from e order by e.number`)
  return rows.map((r) => r.number)
}

// --------------------------------------------------------------------------------------------------------------- the API half

let n = 0
const key = () => `${Date.now().toString(36)}-${(n += 1)}-${Math.random().toString(36).slice(2)}`

/** A token for an agent of the world, made once per agent. */
export async function tokens(tx: Tx, w: NWorld, agents: Agent[]): Promise<Record<string, string>> {
  const out: Record<string, string> = {}
  for (const a of agents) out[a.id] = await tokenFor(tx, w, a.id)
  return out
}

type Body = Record<string, unknown>
const num = (x: number) => String(x)

/** The REST writes the agent can make, through the write frame. Each returns the response. */
export const api = {
  comment: (tx: Tx, token: string, card: number, body: Body) => write(tx, 'post-comment', messagesPost, `/cards/${card}/messages`, { number: num(card) }, { token, key: key(), body }),
  question: (tx: Tx, token: string, card: number, body: Body) => write(tx, 'ask-question', questionsPost, `/cards/${card}/questions`, { number: num(card) }, { token, key: key(), body }),
  answer: (tx: Tx, token: string, card: number, question: number, body: Body) =>
    write(tx, 'answer-question', answerPost, `/cards/${card}/questions/${question}/answer`, { number: num(card), entry: num(question) }, { token, key: key(), body }),
  move: (tx: Tx, token: string, card: number, body: Body) => write(tx, 'move-card', movePost, `/cards/${card}/move`, { number: num(card) }, { token, key: key(), body }),
}

/** The four texts an agent's move must carry. */
export const HANDOFF = { note: 'Summary', verified: 'Ran the tests', notVerified: 'Staging', nextStep: 'Review it' }
