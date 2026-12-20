// Shared helpers for the spike scripts. Never prints secret values.
import { readFileSync, existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const here = path.dirname(fileURLToPath(import.meta.url))

export function loadEnv() {
  const file = path.join(here, '..', '.env.local')
  const env = {}
  if (existsSync(file)) {
    for (const line of readFileSync(file, 'utf8').split('\n')) {
      const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line)
      if (m && !line.trim().startsWith('#')) env[m[1]] = m[2].replace(/^["']|["']$/g, '')
    }
  }
  return { ...env, ...Object.fromEntries(Object.entries(process.env).filter(([k]) => k in env || k.startsWith('SPIKE_') || k.startsWith('TOKEN_') || k.startsWith('ROUTINE_'))) }
}

export function parseArgs(argv) {
  const pos = []
  const flags = {}
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a.startsWith('--')) {
      const k = a.slice(2)
      const next = argv[i + 1]
      if (next !== undefined && !next.startsWith('--') && !['dry-run'].includes(k)) {
        flags[k] = next
        i++
      } else flags[k] = true
    } else pos.push(a)
  }
  return { pos, flags }
}

export const tokenFor = (env, actor) =>
  ({ 'claude-session': env.TOKEN_CLAUDE_SESSION, 'grok-developer': env.TOKEN_GROK_DEVELOPER, admin: env.TOKEN_ADMIN })[actor]

export function die(msg) {
  console.error(msg)
  process.exit(2)
}
