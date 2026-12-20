import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

// Production deploys from `main` only. Every other branch must stay disabled.
// If this fails, someone changed git.deploymentEnabled in vercel.json.
describe('vercel.json', () => {
  it('deploys from main only', () => {
    const file = path.resolve(import.meta.dirname, '..', 'vercel.json')
    const config = JSON.parse(readFileSync(file, 'utf8')) as {
      git?: { deploymentEnabled?: unknown }
    }
    expect(config.git?.deploymentEnabled).toEqual({ '**': false, main: true })
  })
})
