import { getStore, type SpikeEvent } from './store'

export type WakeResult = { configured: boolean; row?: SpikeEvent }

/**
 * POST {card_id, event} to GROK_WEBHOOK_URL. The key goes in the header named by
 * GROK_WEBHOOK_KEY_HEADER (default Authorization, value "Bearer <key>"; any other
 * header gets the bare key). Records a `wake` row with HTTP status and send time.
 * The key is never logged or stored.
 */
export async function wakeBot(opts: { card_id: string; event: string; nonce?: string | null; actor: string; to?: string }): Promise<WakeResult> {
  const url = process.env.GROK_WEBHOOK_URL
  if (!url) return { configured: false }
  const key = process.env.GROK_WEBHOOK_KEY
  const headerName = process.env.GROK_WEBHOOK_KEY_HEADER || 'Authorization'
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (key) headers[headerName] = headerName.toLowerCase() === 'authorization' ? `Bearer ${key}` : key

  const sentAt = new Date().toISOString()
  const t0 = Date.now()
  let status: number | null = null
  let error: string | null = null
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({ card_id: opts.card_id, event: opts.event }),
      signal: AbortSignal.timeout(15_000),
    })
    status = res.status
    await res.text().catch(() => '')
  } catch (e) {
    error = e instanceof Error ? e.message : String(e)
  }
  const row = await getStore().insert({
    actor: opts.actor,
    kind: 'wake',
    card_id: opts.card_id,
    to_actor: opts.to ?? 'grok-developer',
    nonce: opts.nonce ?? null,
    body: { event: opts.event, http_status: status, sent_at: sentAt, duration_ms: Date.now() - t0, error },
  })
  return { configured: true, row }
}
