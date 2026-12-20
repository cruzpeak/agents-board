#!/usr/bin/env node
// Usage: node ask.mjs <card_id> <to> <question> [--nonce X] [--as admin] [--context TEXT] [--base URL]
// Puts a question in <to>'s inbox through REST (wakes grok-developer when the webhook is configured).
import { loadEnv, parseArgs, tokenFor, die } from './_lib.mjs'

const { pos, flags } = parseArgs(process.argv.slice(2))
const [card, to, ...rest] = pos
const question = rest.join(' ')
if (!card || !to || !question) die('usage: ask.mjs <card_id> <to> <question> [--nonce X] [--as admin] [--context TEXT]')
const env = loadEnv()
const actor = flags.as || 'admin'
const token = tokenFor(env, actor)
if (!token) die(`no token for actor ${actor} in spike/.env.local`)
const base = (flags.base || env.SPIKE_BASE_URL || 'http://localhost:3210').replace(/\/$/, '')
const res = await fetch(`${base}/api/v1/cards/${encodeURIComponent(card)}/questions`, {
  method: 'POST',
  headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
  body: JSON.stringify({ question, to, ...(flags.nonce ? { nonce: flags.nonce } : {}), ...(flags.context ? { context: String(flags.context) } : {}) }),
})
console.log(`status=${res.status} ${await res.text()}`)
process.exit(res.ok ? 0 : 1)
