import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

// "A read cannot write", by what the bodies do (task A8b, A8d). `tests/agent-routes.test.ts` trusts `listInbox`, `countInbox`,
// `openHolds`, `listCards`, `listCriteria`, `getCard`, `loadThread` and `entriesSince` by NAME (`READ_ALLOWED`); this reads their bodies and refuses any call that writes, locks, opens a transaction,
// takes the project or notifies. Comments are stripped first, so a sentence that says "writes nothing" does not trip it.

const root = path.resolve(import.meta.dirname, '..')
const READS: [file: string, name: string][] = [
  ['lib/notifications/data.ts', 'listInbox'],
  ['lib/notifications/data.ts', 'countInbox'],
  ['lib/threads/data.ts', 'openHolds'],
  // Task A8d: the list and criteria reads, and the card and thread reads the agent API calls.
  ['lib/cards/data.ts', 'listCards'],
  ['lib/cards/data.ts', 'listCriteria'],
  ['lib/cards/data.ts', 'getCard'],
  ['lib/cards/open-items.ts', 'openSummaries'],
  ['lib/threads/data.ts', 'loadThread'],
  ['lib/threads/data.ts', 'entriesSince'],
]

const FORBIDDEN: [string, RegExp][] = [
  ['an insert', /\.insert\(/],
  ['an update', /\.update\(/],
  ['a delete', /\.delete\(/],
  ['writeAudit', /\bwriteAudit\b/],
  ['openProject (the project lock)', /\bopenProject\b/],
  ['notify(', /\bnotify\(/],
  ['a close* call', /\bclose[A-Z]\w*\(/],
  ['a transaction', /\.transaction\(/],
  ['a row lock', /\.for\(|\bfor (update|share|no key update|key share)\b/i],
  ['a table or advisory lock', /lock table|pg_advisory/i],
]

const stripComments = (source: string) => source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`])\/\/.*$/gm, '$1')

/** The text of the top-level `export function name` or `export async function name`, up to its closing brace at column 0. */
export function bodyOf(source: string, name: string): string | null {
  const start = source.search(new RegExp(`^export (async )?function ${name}\\b`, 'm'))
  if (start === -1) return null
  const end = source.indexOf('\n}\n', start)
  return end === -1 ? null : source.slice(start, end + 3)
}

export function writesIn(body: string): string[] {
  const code = stripComments(body)
  return FORBIDDEN.filter(([, re]) => re.test(code)).map(([what]) => what)
}

describe('the read functions do not write', () => {
  it.each(READS)('%s: %s has a body and calls nothing that writes, locks or notifies', (file, name) => {
    const body = bodyOf(readFileSync(path.join(root, file), 'utf8'), name)
    expect(body, `${name} was not found in ${file}`).not.toBeNull()
    expect(body!.length).toBeGreaterThan(200)
    expect(writesIn(body!), `${name} calls`).toEqual([])
  })

  it('finds what it forbids (the guard works)', () => {
    for (const [what, sample] of [
      ['an insert', 'await db.insert(notifications).values(x)'],
      ['an update', 'await db.update(notifications).set(x)'],
      ['a delete', 'await db.delete(notifications)'],
      ['writeAudit', 'await writeAudit(tx, a)'],
      ['openProject (the project lock)', 'await openProject(tx, id, slug, true)'],
      ['notify(', 'await notify(tx, n)'],
      ['a close* call', 'await closeEntryItems(tx, e)'],
      ['a transaction', 'return db.transaction(async (tx) => 1)'],
      ['a row lock', 'await db.select().from(t).for("update")'],
      ['a table or advisory lock', "await db.execute(sql`select pg_advisory_lock(1)`)"],
    ] as const) {
      expect(writesIn(`export async function f() {\n  ${sample}\n}\n`), what).toContain(what)
    }
    // A comment that names them is not a call.
    expect(writesIn('export async function f() {\n  // writes nothing: no insert( or notify( here\n  return 1\n}\n')).toEqual([])
  })

  it('finds the body of a function that is there and of none that is not', () => {
    const source = 'export async function a() {\n  return 1\n}\n\nexport function b() {\n  return 2\n}\n'
    expect(bodyOf(source, 'a')).toContain('return 1')
    expect(bodyOf(source, 'b')).toContain('return 2')
    expect(bodyOf(source, 'c')).toBeNull()
  })
})
