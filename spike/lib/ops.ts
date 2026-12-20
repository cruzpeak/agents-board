import { getStore, type SpikeEvent } from './store'
import { wakeBot } from './wake'

const store = () => getStore()

export async function reportRun(actor: string, a: { card_id: string; nonce: string; status: string; branch?: string; sha?: string; pr_url?: string; note?: string }) {
  const { card_id, nonce, ...body } = a
  return store().insert({ actor, kind: 'report_run', card_id, to_actor: null, nonce, body })
}

export async function postMessage(actor: string, a: { card_id: string; body: string; to?: string; nonce?: string; reply_to?: number }) {
  return store().insert({
    actor,
    kind: 'message',
    card_id: a.card_id,
    to_actor: a.to ?? null,
    nonce: a.nonce ?? null,
    body: { text: a.body, ...(a.reply_to !== undefined ? { reply_to: a.reply_to } : {}) },
  })
}

export async function ask(actor: string, a: { card_id: string; question: string; context?: string; to: string; nonce?: string }) {
  const row = await store().insert({
    actor,
    kind: 'question',
    card_id: a.card_id,
    to_actor: a.to,
    nonce: a.nonce ?? null,
    body: { question: a.question, context: a.context ?? '' },
  })
  let wake: { http_status: unknown; id: number } | null = null
  if (a.to === 'grok-developer' && process.env.GROK_WEBHOOK_URL) {
    const r = await wakeBot({ card_id: a.card_id, event: 'question', nonce: a.nonce, actor, to: a.to })
    if (r.row) wake = { http_status: r.row.body.http_status, id: r.row.id }
  }
  return { row, wake }
}

export async function getMessages(card_id: string, since_id?: number) {
  return store().query({ card_id, since_id, kinds: ['message', 'question', 'report_run', 'attachment'] })
}

/** The answer to a question: a message with body.reply_to = question id, written by the actor the question was addressed to. */
export async function findAnswer(question: SpikeEvent): Promise<SpikeEvent | null> {
  if (!question.to_actor) return null
  const rows = await store().query({ reply_to: question.id, kinds: ['message'], actor: question.to_actor, limit: 1 })
  return rows[0] ?? null
}

export const DEFAULT_WAIT_SECONDS = 50

export function waitCapSeconds(): number {
  return process.env.SPIKE_ALLOW_LONG_WAIT === '1' ? 240 : 50
}

/**
 * Polls about every 2 s. Default wait is 50 s when max_wait_seconds is absent; the long-wait flag
 * only raises the cap to 240. Every result carries waited_ms, cap_seconds, requested_seconds and capped.
 */
export async function waitForReply(question_id: number, maxWaitSeconds?: number, signal?: AbortSignal) {
  const cap = waitCapSeconds()
  const requested = maxWaitSeconds ?? DEFAULT_WAIT_SECONDS
  const secs = Math.min(Math.max(requested, 1), cap)
  const meta = (start: number) => ({ waited_ms: Date.now() - start, cap_seconds: cap, requested_seconds: requested, effective_seconds: secs, capped: secs < requested })
  const start = Date.now()
  const question = await store().getById(question_id)
  if (!question || question.kind !== 'question') return { status: 'unknown_question' as const, ...meta(start) }
  const deadline = start + secs * 1000
  for (;;) {
    const hit = await findAnswer(question)
    if (hit) return { status: 'answered' as const, answer: hit, ...meta(start) }
    if (Date.now() + 2000 > deadline || signal?.aborted) break
    await new Promise((r) => setTimeout(r, 2000))
  }
  return { status: 'no_reply_yet' as const, ...meta(start) }
}

/**
 * Open items for an actor: unanswered questions addressed to it, and wake rows not yet closed.
 * A wake row closes once the same actor posts a message on that card with that nonce
 * (a wake row without a nonce closes on any later message by that actor on the card).
 */
export async function inbox(actor: string) {
  const [questions, wakes] = await Promise.all([
    store().query({ to_actor: actor, kinds: ['question'] }),
    store().query({ to_actor: actor, kinds: ['wake'] }),
  ])
  const open: SpikeEvent[] = []
  for (const q of questions) if (!(await findAnswer(q))) open.push(q)
  for (const w of wakes) {
    const msgs = await store().query({ card_id: w.card_id ?? undefined, actor, kinds: ['message'], ...(w.nonce ? { nonce: w.nonce } : { since_id: w.id }) })
    if (msgs.length === 0) open.push(w)
  }
  return open.sort((a, b) => a.id - b.id)
}
