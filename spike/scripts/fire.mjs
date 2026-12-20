#!/usr/bin/env node
// Usage: node fire.mjs <brief-file> [--nonce X] [--card CARD_ID] [--branch B] [--wait-rounds N] [--dry-run]
import { readFileSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { loadEnv, parseArgs, die } from './_lib.mjs'

const { pos, flags } = parseArgs(process.argv.slice(2))
if (!pos[0]) die('usage: fire.mjs <brief-file> [--nonce X] [--card CARD_ID] [--branch B] [--wait-rounds N] [--dry-run]')
const env = loadEnv()
const nonce = flags.nonce || `n-${randomBytes(4).toString('hex')}`
const card = flags.card || `spike-${nonce}`
const briefName = pos[0].split('/').pop()
if (/C6/i.test(briefName)) {
  if (!flags.branch) die('C6 needs --branch (the branch C5 created) and --card (the card used in C5)')
  if (!flags.card) die('C6 needs --card (the card used in C5)')
}
const branch = flags.branch || `spike/${nonce}`
let text = readFileSync(pos[0], 'utf8')
  .replaceAll('{{NONCE}}', nonce)
  .replaceAll('{{CARD_ID}}', card)
  .replaceAll('{{BRANCH}}', branch)
  .replaceAll('{{WAIT_ROUNDS}}', String(Number(flags['wait-rounds']) || 6))
const left = text.match(/\{\{[A-Z_]+\}\}/g)
if (left) die(`unreplaced placeholders: ${[...new Set(left)].join(', ')}`)
if (text.length > 65536) die('brief longer than 65,536 characters')

const url = `https://api.anthropic.com/v1/claude_code/routines/${env.ROUTINE_ID || '<ROUTINE_ID>'}/fire`
const headers = {
  Authorization: 'Bearer <ROUTINE_TOKEN>',
  'anthropic-version': '2023-06-01',
  'anthropic-beta': 'experimental-cc-routine-2026-04-01',
  'Content-Type': 'application/json',
}
if (flags['dry-run']) {
  console.log(JSON.stringify({ method: 'POST', url, headers, body: { text } }, null, 2))
  console.log(`\nnonce=${nonce} card_id=${card} branch=${branch}`)
  process.exit(0)
}
if (!env.ROUTINE_ID || !env.ROUTINE_TOKEN) die('ROUTINE_ID and ROUTINE_TOKEN must be set in spike/.env.local')
const t0 = Date.now()
const res = await fetch(url, {
  method: 'POST',
  headers: { ...headers, Authorization: `Bearer ${env.ROUTINE_TOKEN}` },
  body: JSON.stringify({ text }),
})
const ms = Date.now() - t0
const raw = await res.text()
let j = {}
try { j = JSON.parse(raw) } catch {}
console.log(`status=${res.status} response_ms=${ms} nonce=${nonce} card_id=${card} branch=${branch}`)
console.log(`claude_code_session_id=${j.claude_code_session_id ?? ''}`)
console.log(`claude_code_session_url=${j.claude_code_session_url ?? ''}`)
if (!res.ok) { console.log(raw.slice(0, 500)); process.exit(1) }
