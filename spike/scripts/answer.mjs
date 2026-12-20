#!/usr/bin/env node
// Usage: node answer.mjs <card_id> <question_id> <text> [--as grok-developer] [--nonce X]
import { loadEnv, parseArgs, tokenFor, die } from './_lib.mjs'

const { pos, flags } = parseArgs(process.argv.slice(2))
const [card, qid, ...rest] = pos
const body = rest.join(' ')
if (!card || !qid || !body) die('usage: answer.mjs <card_id> <question_id> <text> [--as grok-developer] [--nonce X]')
const env = loadEnv()
const actor = flags.as || 'grok-developer'
const token = tokenFor(env, actor)
if (!token) die(`no token for actor ${actor} in spike/.env.local`)
const base = (flags.base || env.SPIKE_BASE_URL || 'http://localhost:3210').replace(/\/$/, '')
const res = await fetch(`${base}/api/v1/cards/${encodeURIComponent(card)}/messages`, {
  method: 'POST',
  headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
  body: JSON.stringify({ body, reply_to: Number(qid), ...(flags.nonce ? { nonce: flags.nonce } : {}) }),
})
console.log(`status=${res.status} ${await res.text()}`)
process.exit(res.ok ? 0 : 1)
