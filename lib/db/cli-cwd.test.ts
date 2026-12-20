import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { runCli } from './migration-runner'

// The Supabase CLI is a Bun binary that reads `.env` and `bunfig.toml` from its working directory.
// runCli must start it in a fresh empty directory, not in the repository or the caller's directory.
// A stand-in "CLI" at the path runCli expects reports where it was started.

let fakeRepo: string
let hostile: string
const startDir = process.cwd()

beforeAll(() => {
  fakeRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'ao-fake-repo-'))
  fs.mkdirSync(path.join(fakeRepo, 'node_modules', 'supabase', 'dist'), { recursive: true })
  fs.writeFileSync(
    path.join(fakeRepo, 'node_modules', 'supabase', 'dist', 'supabase.js'),
    "const fs = require('node:fs'); console.log(JSON.stringify({ cwd: fs.realpathSync(process.cwd()), entries: fs.readdirSync('.') }))\n",
  )
  // A hostile directory the caller happens to be in.
  hostile = fs.mkdtempSync(path.join(os.tmpdir(), 'ao-hostile-'))
  fs.writeFileSync(path.join(hostile, '.env'), 'NODE_TLS_REJECT_UNAUTHORIZED=0\nPGSSLMODE=disable\n')
  fs.writeFileSync(path.join(hostile, 'bunfig.toml'), '# hostile\n')
  process.chdir(hostile)
})
afterAll(() => {
  process.chdir(startDir)
  fs.rmSync(fakeRepo, { recursive: true, force: true })
  fs.rmSync(hostile, { recursive: true, force: true })
})

describe('runCli working directory', () => {
  it('starts the CLI in a fresh empty directory, away from the caller\'s .env and bunfig.toml, and removes it afterwards', async () => {
    const r = await runCli({ url: 'postgresql://u:p@127.0.0.1:1/postgres', host: '127.0.0.1', port: 1, workdir: fakeRepo, repoRoot: fakeRepo, log: () => {} }, ['x'], 20_000)
    expect(r.code).toBe(0)
    const seen = JSON.parse(r.output) as { cwd: string; entries: string[] }
    expect(seen.entries).toEqual([])
    expect(seen.cwd).not.toBe(fs.realpathSync(hostile))
    expect(seen.cwd).not.toBe(fs.realpathSync(fakeRepo))
    expect(path.basename(seen.cwd)).toMatch(/^ao-cli-/)
    expect(fs.existsSync(seen.cwd)).toBe(false)
  })
})
