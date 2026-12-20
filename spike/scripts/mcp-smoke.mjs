#!/usr/bin/env node
// Usage: node mcp-smoke.mjs <base-url> [--mode auto|legacy|<revision, e.g. 2026-07-28>] [--expect-store supabase|memory]
// Real MCP client: lists tools, calls each one, and checks that wait_for_reply is answered midway by a REST call.
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { loadEnv, parseArgs, die } from './_lib.mjs'

const { pos, flags } = parseArgs(process.argv.slice(2))
const base = (pos[0] || '').replace(/\/$/, '')
if (!base) die('usage: mcp-smoke.mjs <base-url> [--mode auto|legacy|<revision, e.g. 2026-07-28>]')
const env = loadEnv()
for (const k of ['TOKEN_CLAUDE_SESSION', 'TOKEN_GROK_DEVELOPER', 'TOKEN_ADMIN']) if (!env[k]) die(`${k} missing in spike/.env.local`)

const isLocal = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/.test(base)
const expectStore = flags['expect-store'] || (isLocal ? null : 'supabase')
const noncePrefix = flags.prefix || 'smoke'
const nonce = `${noncePrefix}-${Date.now().toString(36)}`
const card = `smoke-card-${nonce}`
let failures = 0
const ok = (name, cond, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'} ${name}${extra ? ' ' + extra : ''}`)
  if (!cond) failures++
}

// preflight: a 500 here usually means no store is configured (VERCEL set without Supabase variables)
{
  const r = await fetch(`${base}/api/spike/log?order=desc&limit=1`, { headers: { Authorization: `Bearer ${env.TOKEN_ADMIN}` } }).catch((e) => ({ status: 0, text: async () => String(e) }))
  if (r.status !== 200) {
    console.log(`FAIL preflight /api/spike/log returned ${r.status}${r.status === 500 ? ' (server error: no store configured? check SUPABASE_URL and the service key on the deployment)' : ''}`)
    process.exit(1)
  }
}

// 401 checks first
for (const [label, headers] of [['no token', {}], ['wrong token', { Authorization: 'Bearer wrong' }]]) {
  const r = await fetch(`${base}/api/mcp`, { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' }, body: '{}' })
  ok(`mcp 401 (${label})`, r.status === 401, `got ${r.status}`)
}

const client = new Client({ name: 'mcp-smoke', version: '0.0.0' }, flags.mode ? { versionNegotiation: { mode: /^\d{4}-/.test(flags.mode) ? { pin: flags.mode } : flags.mode } } : undefined)
const transport = new StreamableHTTPClientTransport(new URL(`${base}/api/mcp`), {
  requestInit: { headers: { Authorization: `Bearer ${env.TOKEN_CLAUDE_SESSION}` } },
})
await client.connect(transport)
console.log(`negotiated protocol: ${client.getNegotiatedProtocolVersion?.()}`)

// Raw subscriptions/listen (2026-07-28 wire). With maxSubscriptions 0 it must be refused at once, not held open.
{
  const t0 = Date.now()
  let status = 0, body = ''
  try {
    const r = await fetch(`${base}/api/mcp`, {
      method: 'POST',
      signal: AbortSignal.timeout(5000),
      headers: { Authorization: `Bearer ${env.TOKEN_CLAUDE_SESSION}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', 'MCP-Protocol-Version': '2026-07-28', 'Mcp-Method': 'subscriptions/listen' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'subscriptions/listen', params: { notifications: { toolsListChanged: true }, _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {}, 'io.modelcontextprotocol/clientInfo': { name: 'mcp-smoke', version: '0.0.0' } } } }),
    })
    status = r.status
    body = await r.text()
  } catch (e) { body = String(e) }
  ok('listen refused promptly (-32603)', status === 200 && body.includes('-32603') && Date.now() - t0 < 3000, `status=${status} ${Date.now() - t0} ms`)
}

const tools = (await client.listTools()).tools.map((t) => t.name).sort()
const want = ['ask', 'get_messages', 'post_message', 'report_run', 'wait_for_reply']
ok('tools/list', JSON.stringify(tools) === JSON.stringify(want), tools.join(','))

const call = async (name, args, timeout = 70_000) => {
  const r = await client.callTool({ name, arguments: args }, { timeout })
  const txt = r.content?.[0]?.text ?? ''
  let v
  try { v = JSON.parse(txt) } catch { v = txt }
  if (r.isError) console.log(`  tool error: ${txt}`)
  return { isError: !!r.isError, v }
}

const rr = await call('report_run', { card_id: card, nonce, status: 'smoke' })
ok('report_run', !rr.isError && typeof rr.v.id === 'number', JSON.stringify(rr.v))
const pm = await call('post_message', { card_id: card, body: 'hello', nonce })
ok('post_message', !pm.isError && typeof pm.v.id === 'number')
const q = await call('ask', { card_id: card, question: 'is this working?', context: 'smoke', to: 'admin', nonce })
ok('ask', !q.isError && typeof q.v.question_id === 'number', JSON.stringify(q.v))
const gm = await call('get_messages', { card_id: card })
ok('get_messages', !gm.isError && Array.isArray(gm.v) && gm.v.length >= 3, `rows=${gm.v?.length}`)

// wait with no answer: short wait
const w0 = await call('wait_for_reply', { question_id: q.v.question_id, max_wait_seconds: 3 })
ok('wait_for_reply no answer', w0.v?.status === 'no_reply_yet' && typeof w0.v.waited_ms === 'number' && typeof w0.v.cap_seconds === 'number', JSON.stringify(w0.v))

// a reply from the wrong actor (not the addressee) must not count
await fetch(`${base}/api/v1/cards/${card}/messages`, {
  method: 'POST',
  headers: { Authorization: `Bearer ${env.TOKEN_GROK_DEVELOPER}`, 'Content-Type': 'application/json' },
  body: JSON.stringify({ body: 'imposter', reply_to: q.v.question_id, nonce }),
})
const wImp = await call('wait_for_reply', { question_id: q.v.question_id, max_wait_seconds: 1 })
ok('reply from wrong actor ignored', wImp.v?.status === 'no_reply_yet', JSON.stringify(wImp.v))
const inboxBefore = await (await fetch(`${base}/api/v1/inbox`, { headers: { Authorization: `Bearer ${env.TOKEN_ADMIN}` } })).json()
ok('inbox lists open question', inboxBefore.items.some((i) => i.id === q.v.question_id))

// wait answered midway by REST
const answerAt = 4000
setTimeout(async () => {
  const r = await fetch(`${base}/api/v1/cards/${card}/messages`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${env.TOKEN_ADMIN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ body: 'yes it works', reply_to: q.v.question_id, nonce }),
  })
  console.log(`  REST answer posted: ${r.status}`)
}, answerAt)
const t0 = Date.now()
const w1 = await call('wait_for_reply', { question_id: q.v.question_id, max_wait_seconds: 20 })
const dt = Date.now() - t0
ok('wait_for_reply answered midway', w1.v?.status === 'answered' && w1.v?.answer?.actor === 'admin' && w1.v?.answer?.body?.text === 'yes it works' && w1.v?.answer?.body?.reply_to === q.v.question_id && typeof w1.v?.waited_ms === 'number' && dt >= answerAt - 500 && dt < 12_000, `after ${dt} ms`)

await client.close()

// the rows landed with the right attribution
const inboxAfter = await (await fetch(`${base}/api/v1/inbox`, { headers: { Authorization: `Bearer ${env.TOKEN_ADMIN}` } })).json()
ok('inbox question closed after answer', !inboxAfter.items.some((i) => i.id === q.v.question_id))
const logRes = await fetch(`${base}/api/spike/log?nonce=${nonce}`, { headers: { Authorization: `Bearer ${env.TOKEN_ADMIN}` } })
const log = await logRes.json()
const actors = Object.fromEntries(log.rows.map((r) => [r.kind + ':' + r.actor, true]))
ok('attribution in log', actors['report_run:claude-session'] && actors['question:claude-session'] && actors['message:admin'], `rows=${log.count}`)
const hdr = logRes.headers.get('x-spike-store')
console.log(`store: body=${log.store} header=${hdr}`)
ok('store header matches body', hdr === log.store)
if (expectStore) ok(`store is ${expectStore}`, log.store === expectStore)
else console.log('(local base URL: store type not asserted; pass --expect-store to assert)')

console.log(failures ? `\n${failures} FAILED` : '\nall passed')
process.exit(failures ? 1 : 0)
