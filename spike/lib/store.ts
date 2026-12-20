import { createClient } from '@supabase/supabase-js'

export type SpikeEvent = {
  id: number
  at: string
  actor: string
  kind: string
  card_id: string | null
  to_actor: string | null
  nonce: string | null
  body: Record<string, unknown>
}

export type NewEvent = Omit<SpikeEvent, 'id' | 'at'>

export type EventFilter = {
  card_id?: string
  since_id?: number
  nonce?: string
  to_actor?: string
  /** only rows written by this actor */
  actor?: string
  kinds?: string[]
  /** matches body.reply_to */
  reply_to?: number
  limit?: number
  /** newest first (default oldest first) */
  desc?: boolean
}

export interface Store {
  readonly backend: 'supabase' | 'memory'
  insert(e: NewEvent): Promise<SpikeEvent>
  query(f: EventFilter): Promise<SpikeEvent[]>
  getById(id: number): Promise<SpikeEvent | null>
}

class MemoryStore implements Store {
  readonly backend = 'memory' as const
  private rows: SpikeEvent[] = []
  private next = 1
  async insert(e: NewEvent) {
    const row: SpikeEvent = { ...e, id: this.next++, at: new Date().toISOString() }
    this.rows.push(row)
    return row
  }
  async query(f: EventFilter) {
    const out = this.rows.filter(
      (r) =>
        (f.card_id === undefined || r.card_id === f.card_id) &&
        (f.since_id === undefined || r.id > f.since_id) &&
        (f.nonce === undefined || r.nonce === f.nonce) &&
        (f.to_actor === undefined || r.to_actor === f.to_actor) &&
        (f.actor === undefined || r.actor === f.actor) &&
        (f.kinds === undefined || f.kinds.includes(r.kind)) &&
        (f.reply_to === undefined || String(r.body?.reply_to) === String(f.reply_to)),
    )
    return (f.desc ? [...out].reverse() : out).slice(0, f.limit ?? 500)
  }
  async getById(id: number) {
    return this.rows.find((r) => r.id === id) ?? null
  }
}

class SupabaseStore implements Store {
  readonly backend = 'supabase' as const
  private db
  constructor(url: string, key: string) {
    this.db = createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } })
  }
  async insert(e: NewEvent) {
    const { data, error } = await this.db.from('spike_events').insert(e).select().single()
    if (error) throw new Error(`store.insert: ${error.message}`)
    return data as SpikeEvent
  }
  async query(f: EventFilter) {
    let q = this.db.from('spike_events').select('*').order('id', { ascending: !f.desc }).limit(f.limit ?? 500)
    if (f.card_id !== undefined) q = q.eq('card_id', f.card_id)
    if (f.since_id !== undefined) q = q.gt('id', f.since_id)
    if (f.nonce !== undefined) q = q.eq('nonce', f.nonce)
    if (f.to_actor !== undefined) q = q.eq('to_actor', f.to_actor)
    if (f.actor !== undefined) q = q.eq('actor', f.actor)
    if (f.kinds !== undefined) q = q.in('kind', f.kinds)
    if (f.reply_to !== undefined) q = q.eq('body->>reply_to', String(f.reply_to))
    const { data, error } = await q
    if (error) throw new Error(`store.query: ${error.message}`)
    return (data ?? []) as SpikeEvent[]
  }
  async getById(id: number) {
    const { data, error } = await this.db.from('spike_events').select('*').eq('id', id).maybeSingle()
    if (error) throw new Error(`store.getById: ${error.message}`)
    return (data as SpikeEvent | null) ?? null
  }
}

const g = globalThis as unknown as { __spikeStore?: Store }

/**
 * Supabase when SUPABASE_URL and a service key are set. The in-memory store is for local runs only:
 * when VERCEL is set and the variables are missing this throws on every call (no silent fallback).
 */
export function getStore(): Store {
  if (g.__spikeStore) return g.__spikeStore
  const url = process.env.SUPABASE_URL
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_SECRET_KEY
  if (url && key) {
    g.__spikeStore = new SupabaseStore(url, key)
  } else if (process.env.VERCEL) {
    throw new Error('FATAL: running on Vercel but SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY (or SUPABASE_SECRET_KEY) are not set; refusing to use the in-memory store')
  } else {
    g.__spikeStore = new MemoryStore()
  }
  return g.__spikeStore
}
