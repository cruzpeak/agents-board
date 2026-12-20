#!/usr/bin/env node
// Usage: node check.mjs <nonce> [--expect kind1,kind2] [--base URL]
import { loadEnv, parseArgs, die } from './_lib.mjs'

const { pos, flags } = parseArgs(process.argv.slice(2))
const nonce = pos[0]
if (!nonce) die('usage: check.mjs <nonce> [--expect kind1,kind2] [--base URL]')
const env = loadEnv()
if (!env.TOKEN_ADMIN) die('TOKEN_ADMIN missing in spike/.env.local')
const base = (flags.base || env.SPIKE_BASE_URL || 'http://localhost:3210').replace(/\/$/, '')
const res = await fetch(`${base}/api/spike/log?nonce=${encodeURIComponent(nonce)}`, { headers: { Authorization: `Bearer ${env.TOKEN_ADMIN}` } })
if (!res.ok) die(`log request failed: ${res.status} ${await res.text()}`)
const { rows } = await res.json()
let prev = null
for (const r of rows) {
  const t = Date.parse(r.at)
  const dt = prev === null ? '      ' : `+${((t - prev) / 1000).toFixed(1).padStart(5)}s`
  const detail = JSON.stringify(r.body).slice(0, 110)
  console.log(`${String(r.id).padStart(5)} ${r.at} ${dt} ${r.actor.padEnd(15)} ${r.kind.padEnd(11)} ${r.card_id ?? ''} -> ${r.to_actor ?? '-'} ${detail}`)
  prev = t
}
if (rows.length > 1) console.log(`span first..last: ${((Date.parse(rows.at(-1).at) - Date.parse(rows[0].at)) / 1000).toFixed(1)}s`)
if (flags.expect) {
  const have = new Set(rows.map((r) => r.kind))
  // REST fallback: the session writes a message whose body starts with "report_run:" instead of a report_run row.
  const fallback = rows.some((r) => r.kind === 'message' && typeof r.body?.text === 'string' && r.body.text.startsWith('report_run:'))
  console.log(`report_run form: ${have.has('report_run') ? 'mcp (kind report_run)' : fallback ? 'rest-fallback (message starting "report_run:")' : 'none'}`)
  if (fallback) have.add('report_run')
  const missing = String(flags.expect).split(',').map((s) => s.trim()).filter((k) => k && !have.has(k))
  if (missing.length) { console.error(`MISSING kinds: ${missing.join(', ')}`); process.exit(1) }
  console.log('all expected kinds present')
}
if (rows.length === 0) process.exit(1)
