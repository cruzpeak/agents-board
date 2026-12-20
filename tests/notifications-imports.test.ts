import { readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

// The shape of lib/notifications/ (AGENTS.md; specs/features/threads.md, "Notifications"): `notify.ts` is imported by the card and thread
// writers, so it imports none of them; `data.ts` (the reads and the dismiss) is imported by nothing in lib/cards/ or lib/threads/.
// A static read of the import specifiers, so a cycle cannot be introduced without this failing.

const root = path.resolve(import.meta.dirname, '..')

function sources(dir: string): string[] {
  return readdirSync(path.join(root, dir)).flatMap((name) => {
    const full = path.join(dir, name)
    if (statSync(path.join(root, full)).isDirectory()) return sources(full)
    return /\.(ts|tsx)$/.test(name) && !/\.test\.tsx?$/.test(name) ? [full] : []
  })
}

function importsOf(file: string): string[] {
  const text = readFileSync(path.join(root, file), 'utf8')
  return [...text.matchAll(/(?:from|import)\s*\(?\s*['"]([^'"]+)['"]/g)].map((m) => m[1]!)
}

/** True when `spec`, written in `file`, names the module at `target` (an alias path without extension). */
function names(file: string, spec: string, target: string): boolean {
  const resolved = spec.startsWith('@/') ? spec.slice(2) : spec.startsWith('.') ? path.posix.join(path.posix.dirname(file), spec) : spec
  return resolved === target || resolved === `${target}/index`
}

describe('lib/notifications/', () => {
  it('notify.ts imports none of lib/cards/data, lib/threads/data and lib/notifications/data', () => {
    const specs = importsOf('lib/notifications/notify.ts')
    for (const target of ['lib/cards/data', 'lib/threads/data', 'lib/notifications/data']) {
      expect(specs.filter((s) => names('lib/notifications/notify.ts', s, target)), target).toEqual([])
    }
    // It is not allowed to reach into lib/cards or lib/threads at all (only the schema, the types and the Approver key).
    expect(specs.filter((s) => /(^|\/)lib\/(cards|threads)\b|^\.\.?\/(\.\.\/)?(cards|threads)\b/.test(s))).toEqual([])
  })

  it('nothing in lib/cards/ or lib/threads/ imports lib/notifications/data', () => {
    for (const file of [...sources('lib/cards'), ...sources('lib/threads')]) {
      expect(importsOf(file).filter((s) => names(file, s, 'lib/notifications/data')), file).toEqual([])
    }
  })

  it('the writers import notify.ts, and limits.ts (constants only: the open-count cap of `openHolds`), and nothing else', () => {
    for (const file of [...sources('lib/cards'), ...sources('lib/threads')]) {
      for (const spec of importsOf(file)) {
        if (spec.includes('lib/notifications')) expect(['@/lib/notifications/notify', '@/lib/notifications/limits'], file).toContain(spec)
      }
    }
  })

  it('only lib/notifications/ writes the notifications table', () => {
    const writers = sources('lib').filter((f) => !f.startsWith('lib/notifications/') && !f.startsWith('lib/db/') && /\b(insert|update|delete)\(\s*notifications\b/.test(readFileSync(path.join(root, f), 'utf8')))
    expect(writers).toEqual([])
  })
})
