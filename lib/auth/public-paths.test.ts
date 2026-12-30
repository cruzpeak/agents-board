import { describe, expect, it } from 'vitest'
import { isPublicPath } from './public-paths'

describe('isPublicPath', () => {
  it('lets the sign-in, no-access and health paths through', () => {
    for (const p of ['/sign-in', '/sign-in/', '/no-access', '/api/health']) expect(isPublicPath(p)).toBe(true)
  })

  it('lets the agent API through: /api/v1/ and a path after it, and exactly /api/mcp', () => {
    for (const p of ['/api/v1/me', '/api/v1/cards/12', '/api/v1/projects/a/cards', '/api/mcp']) expect(isPublicPath(p), p).toBe(true)
  })

  it('protects everything else, including look-alikes', () => {
    for (const p of ['/', '/projects', '/sign-in-evil', '/sign-in/x', '/api/health/x', '/api', '/no-access/x', '/x/sign-in', '/api/web/cards/a/1/stamp', '/api/web/projects/a/stamp', '/api/web/decisions/stamp', '/api/web/inbox/stamp', '/api/web/projects/a/stamp/', '/api/web/decisions/stamp/', '/api/web/inbox/stamp/', '/API/web/inbox/stamp', '/api/web//decisions/stamp']) {
      expect(isPublicPath(p)).toBe(false)
    }
  })

  it('protects the encoded look-alikes of the stamp paths: %2e%2e, %2F, an encoded slash before `web`', () => {
    for (const p of [
      '/api/web/projects/a/%2e%2e/v1/me',
      '/api/web/projects/a/%2E%2E/v1/me',
      '/api/web/projects/%2e%2e/%2e%2e/v1/me',
      '/api/web/projects/a%2Fstamp',
      '/api/web%2Fdecisions/stamp',
      '/api/web%2Fprojects/a/stamp',
      '/api%2Fweb/decisions/stamp',
      '/api%2Fweb%2Fdecisions%2Fstamp',
      '/api%2fweb/inbox/stamp',
      '/api/web/decisions%2Fstamp',
      '/api/web/inbox/stamp%2F',
      '/api/web/%2e%2e/v1/me',
      '/api/web/%2e%2e/mcp',
      '/api/web/decisions/stamp%00',
    ]) {
      expect(isPublicPath(p), p).toBe(false)
    }
  })

  it('protects look-alikes and tricks of the agent API paths (case-sensitive, no empty, dot or encoded segment)', () => {
    for (const p of [
      '/api/v1',
      '/api/v1/',
      '/api/v1x',
      '/api/v1x/me',
      '/api/v2/me',
      '/xapi/v1/me',
      '/api/mcp/',
      '/api/mcp/x',
      '/api/mcpx',
      '/API/v1/me',
      '/api/V1/me',
      '/api/MCP',
      '/api/v1//me',
      '/api/v1/./me',
      '/api/v1/../projects',
      '/api/v1/me/..',
      '/api/v1/%2e%2e/projects',
      '/api/v1/me%2f..%2fx',
      '/api/v1/me/',
      '/api/healthz',
    ]) {
      expect(isPublicPath(p), p).toBe(false)
    }
  })
})
