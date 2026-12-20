import { createMcpHandler } from 'mcp-handler'
import { z } from 'zod'
import { requireActor } from '@/lib/auth'
import { withStoreHeader } from '@/lib/http'
import * as ops from '@/lib/ops'

// wait_for_reply may hold up to 240 s when SPIKE_ALLOW_LONG_WAIT=1.
export const maxDuration = 300
export const dynamic = 'force-dynamic'

const text = (v: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(v) }] })

function handlerFor(actor: string) {
  return createMcpHandler(
    (server) => {
      server.registerTool(
        'report_run',
        {
          title: 'Report run',
          description: 'Report progress or the result of a run on a card. Always include the nonce from your brief.',
          inputSchema: z.object({
            card_id: z.string(),
            nonce: z.string(),
            status: z.string(),
            branch: z.string().optional(),
            sha: z.string().optional(),
            pr_url: z.string().optional(),
            note: z.string().optional(),
          }),
        },
        async (a) => text({ id: (await ops.reportRun(actor, a)).id }),
      )
      server.registerTool(
        'post_message',
        {
          title: 'Post message',
          description: 'Post a message in a card thread, optionally addressed to an actor and/or replying to a question id.',
          inputSchema: z.object({
            card_id: z.string(),
            body: z.string(),
            to: z.string().optional(),
            nonce: z.string().optional(),
            reply_to: z.number().int().optional(),
          }),
        },
        async (a) => text({ id: (await ops.postMessage(actor, a)).id }),
      )
      server.registerTool(
        'ask',
        {
          title: 'Ask',
          description: 'Ask a question addressed to an actor (for example grok-developer). Returns the question id; then call wait_for_reply with it.',
          inputSchema: z.object({
            card_id: z.string(),
            question: z.string(),
            context: z.string().optional(),
            to: z.string(),
            nonce: z.string().optional(),
          }),
        },
        async (a) => {
          const r = await ops.ask(actor, a)
          return text({ question_id: r.row.id, wake: r.wake })
        },
      )
      server.registerTool(
        'get_messages',
        {
          title: 'Get messages',
          description: 'Read rows of a card thread, optionally only those with id greater than since_id.',
          inputSchema: z.object({ card_id: z.string(), since_id: z.number().int().optional() }),
        },
        async (a) => text(await ops.getMessages(a.card_id, a.since_id)),
      )
      server.registerTool(
        'wait_for_reply',
        {
          title: 'Wait for reply',
          description: 'Wait for the answer to a question (default 50 s). Returns {status:"answered", answer:<row>, waited_ms, cap_seconds, ...} or {status:"no_reply_yet", waited_ms, cap_seconds, ...}; call again if there is no reply yet. Only the actor the question was addressed to can answer it.',
          inputSchema: z.object({ question_id: z.number().int(), max_wait_seconds: z.number().int().min(1).max(240).optional() }),
        },
        async (a) => {
          return text(await ops.waitForReply(a.question_id, a.max_wait_seconds))
        },
      )
    },
    // maxSubscriptions: 0 refuses subscriptions/listen in the response, so no session holds a function open until the 300 s limit.
    { serverInfo: { name: 'agents-office-spike', version: '0.0.0' }, maxSubscriptions: 0 },
  )
}

async function handle(req: Request): Promise<Response> {
  const actor = requireActor(req)
  if (actor instanceof Response) return actor
  return withStoreHeader(await handlerFor(actor)(req))
}

export { handle as GET, handle as POST, handle as DELETE }
