import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

// Edges of runCli's temporary working directory: a synchronous spawn failure must not leave the
// directory behind, and a failing removal must never keep the promise from settling (the build
// would hang until Vercel's time limit).

let removalFails = false
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  const rmSync = (...args: Parameters<typeof actual.rmSync>) => {
    if (removalFails) throw new Error('EBUSY: cannot remove')
    return actual.rmSync(...args)
  }
  return { ...actual, default: { ...actual, rmSync }, rmSync }
})

const { runCli } = await import('./migration-runner')

let fakeRepo: string
let privateTmp: string
const realTmp = process.env.TMPDIR

beforeAll(() => {
  fakeRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'ao-fake-repo-'))
  fs.mkdirSync(path.join(fakeRepo, 'node_modules', 'supabase', 'dist'), { recursive: true })
  fs.writeFileSync(path.join(fakeRepo, 'node_modules', 'supabase', 'dist', 'supabase.js'), 'process.exit(0)\n')
  // Its own temp folder, so the test sees exactly the directories runCli makes.
  privateTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ao-private-tmp-'))
  process.env.TMPDIR = privateTmp
})
afterAll(() => {
  if (realTmp === undefined) delete process.env.TMPDIR
  else process.env.TMPDIR = realTmp
  removalFails = false
  fs.rmSync(fakeRepo, { recursive: true, force: true })
  fs.rmSync(privateTmp, { recursive: true, force: true })
})

const opts = () => ({ url: 'postgresql://u:p@127.0.0.1:1/postgres', host: '127.0.0.1', port: 1, workdir: fakeRepo, repoRoot: fakeRepo, log: () => {} })
const left = () => fs.readdirSync(privateTmp).filter((n) => n.startsWith('ao-cli-'))

describe('runCli temporary directory edges', () => {
  it('removes the directory when spawn throws synchronously, and reports a CLI that cannot start', async () => {
    // A NUL byte in an argument makes spawn throw ERR_INVALID_ARG_VALUE before any process exists.
    const r = await runCli(opts(), ['bad\0arg'], 10_000)
    expect(r.spawnError).toBe(true)
    expect(r.code).toBeNull()
    expect(left()).toEqual([])
  })

  it('settles even when removing the directory throws', async () => {
    removalFails = true
    try {
      const r = await Promise.race([runCli(opts(), ['x'], 20_000), new Promise<'hung'>((res) => setTimeout(() => res('hung'), 10_000))])
      expect(r).not.toBe('hung')
      expect(r).toMatchObject({ code: 0 })
    } finally {
      removalFails = false
      for (const n of left()) fs.rmSync(path.join(privateTmp, n), { recursive: true, force: true })
    }
  })
})
