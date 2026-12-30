import { sql as dsql } from 'drizzle-orm'
import { afterAll, describe, expect, it } from 'vitest'
import { unauthorizedResponse } from '@/lib/agent-auth/responses'
import { generateToken, hashToken } from '@/lib/agent-auth/token'
import { createAgentToken, revokeAgentToken } from '@/lib/agent-tokens/data'
import { sql } from './helpers'
import { bytesOf, captureLogs, tokenFor, tokenRowOf } from './agent-api-support'
import { grantRole } from './decisions-support'
import { callTool, mcpCall, mcpRequest } from './mcp-support'
import { inRollback, world, type Tx } from './threads-support'
import { handleMcpWith } from '@/lib/agent-api/mcp/handle'
import type { AuthDb } from '@/lib/agent-auth/authenticate'
import type { Db } from '@/lib/db/types'

// Authentication, the Origin check and the request's shape on the MCP route (task A10-1), against real rows. Every refusal of
// authentication is the exact 401 REST gives, whichever method or tool the request names. Tokens are throwaway values.

afterAll(async () => {
  await sql.end()
})

const logs = captureLogs()

async function setup(tx: Tx) {
  const w = await world(tx)
  await grantRole(tx, w, w.agent.id, 'qa')
  const token = logs.track(await tokenFor(tx, w, w.agent.id))
  return { w, token }
}

const run = (tx: Tx, req: Request) => handleMcpWith(tx as unknown as AuthDb & Db, req)

describe('every refusal of authentication is the 401 of REST, byte for byte', () => {
  it('no token, a malformed one, an unknown one, a person\'s id and a cookie only', async () => {
    await inRollback(async (tx) => {
      const { w } = await setup(tx)
      const expected = await bytesOf(unauthorizedResponse())
      const cases: [string, Request][] = [
        ['no token', mcpRequest('tools/list', {})],
        ['unknown token', mcpRequest('tools/list', {}, { token: `aoa_${'x'.repeat(40)}` })],
        ['a malformed one', mcpRequest('tools/list', {}, { headers: { authorization: 'Bearer nope' } })],
        ['a person\'s id', mcpRequest('tools/list', {}, { token: w.owner })],
        ['a cookie only', mcpRequest('tools/list', {}, { headers: { cookie: 'sb-access-token=abc; session=1' } })],
        ['a tool call without a token', mcpRequest('tools/call', { name: 'whoami', arguments: {} })],
        ['an Origin and no token', mcpRequest('tools/list', {}, { headers: { origin: 'https://evil.example' } })],
      ]
      for (const [what, req] of cases) expect(await bytesOf(await run(tx, req)), what).toBe(expected)
    })
  })

  it('a revoked token, an expired one, a disabled agent, a removed membership and an archived project', async () => {
    const expected = await bytesOf(unauthorizedResponse())
    for (const how of ['revoked', 'expired', 'disabled', 'removed', 'archived'] as const) {
      await inRollback(async (tx) => {
        const set = await setup(tx)
        const { w } = set
        let token = set.token
        if (how === 'expired') {
          const { member } = await tokenRowOf(tx, w, w.agent.id)
          token = logs.track(generateToken())
          await tx.execute(dsql`
            insert into public.agent_tokens (project_id, member_id, slot, token_hash, display_prefix, label, created_by_user_id, created_at, expires_at)
            values (${w.id}, ${member.id}, 2, ${hashToken(token)}, ${token.slice(0, 12)}, 'expired', ${w.owner}, now() - interval '2 days', now() - interval '1 day')`)
        }
        if (how === 'revoked') await tx.execute(dsql`update public.agent_tokens set revoked_at = now(), revoked_by_user_id = ${w.owner} where project_id = ${w.id}`)
        if (how === 'disabled') await tx.execute(dsql`update public.users set disabled_at = now() where id = ${w.agent.id}`)
        if (how === 'removed') {
          const { member } = await tokenRowOf(tx, w, w.agent.id)
          await tx.execute(dsql`delete from public.project_member_roles where member_id = ${member.id}`)
          await tx.execute(dsql`delete from public.agent_tokens where member_id = ${member.id}`)
          await tx.execute(dsql`delete from public.project_members where id = ${member.id}`)
        }
        if (how === 'archived') await tx.execute(dsql`update public.projects set archived_at = now() where id = ${w.id}`)
        for (const [what, req] of [
          ['tools/list', mcpRequest('tools/list', {}, { token })],
          ['tools/call', mcpRequest('tools/call', { name: 'get_card', arguments: { card: 1 } }, { token })],
          ['legacy initialize', mcpRequest('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'o', version: '1' } }, { token, era: 'legacy' })],
        ] as const) {
          expect(await bytesOf(await run(tx, req)), `${how} ${what}`).toBe(expected)
        }
      })
    }
  })

  it('a token revoked between two tool calls: the second is the 401 (the context is never kept)', async () => {
    await inRollback(async (tx) => {
      const { w, token } = await setup(tx)
      expect((await callTool(tx, token, 'whoami')).status).toBe(200)
      const { token: row } = await tokenRowOf(tx, w, w.agent.id)
      const revoked = await revokeAgentToken(tx, { id: w.owner }, w.slug, row.id)
      expect(revoked.ok).toBe(true)
      expect(await bytesOf(await callTool(tx, token, 'whoami'))).toBe(await bytesOf(unauthorizedResponse()))
    })
  })
})

describe('after authentication', () => {
  it('an Origin of any kind is 403 with a valid token, before the body is read, and writes nothing', async () => {
    await inRollback(async (tx) => {
      const { w, token } = await setup(tx)
      const before = await tx.execute(dsql`select (select count(*) from public.audit_log where project_id = ${w.id}) as a, (select count(*) from public.agent_api_writes where project_id = ${w.id}) as l`)
      for (const origin of ['https://evil.example', 'null', 'http://127.0.0.1:3220']) {
        const res = await mcpCall(tx, 'tools/call', { name: 'whoami', arguments: {} }, { token, headers: { origin } })
        expect(res.status, origin).toBe(403)
        expect((await res.json()).error.code).toBe('forbidden-origin')
      }
      const after = await tx.execute(dsql`select (select count(*) from public.audit_log where project_id = ${w.id}) as a, (select count(*) from public.agent_api_writes where project_id = ${w.id}) as l`)
      expect(after).toEqual(before)
    })
  })

  it('refuses text/plain with 415, a declared 70 KB body with 413, an array body and nesting past 8', async () => {
    await inRollback(async (tx) => {
      const { token } = await setup(tx)
      const auth = { authorization: `Bearer ${token}` }
      const post = (body: string, headers: Record<string, string> = {}) =>
        run(tx, new Request('http://x/api/mcp', { method: 'POST', headers: { ...auth, 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers }, body }))
      expect((await post('{}', { 'content-type': 'text/plain' })).status).toBe(415)
      expect((await post(JSON.stringify({ pad: 'x'.repeat(70_000) }))).status).toBe(413)
      expect((await post('[]')).status).toBe(400)
      const deep = `${'{"a":'.repeat(9)}1${'}'.repeat(9)}`
      expect((await post(deep)).status).toBe(400)
    })
  })

  it('a second project\'s agent token gets its own project, never the first', async () => {
    await inRollback(async (tx) => {
      const { w, token } = await setup(tx)
      const [m] = await tx.execute<{ id: string }>(dsql`select id from public.project_members where project_id = ${w.other.id} and user_id = ${w.elsewhere.id}`)
      const made = await createAgentToken(tx, { id: w.owner }, w.other.slug, m!.id, { label: 'x' })
      if (!made.ok) throw new Error('token')
      const other = logs.track(made.value.token.reveal())
      const mine = await (await callTool(tx, token, 'whoami')).json()
      const theirs = await (await callTool(tx, other, 'whoami')).json()
      expect(mine.result.content[1].text).toContain(w.slug)
      expect(theirs.result.content[1].text).toContain(w.other.slug)
      expect(theirs.result.content[1].text).not.toContain(w.slug)
    })
  })
})

describe('logs', () => {
  it('hold none of the tokens this file used', () => {
    logs.assertClean()
  })
})
