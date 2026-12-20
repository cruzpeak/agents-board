import path from 'node:path'
import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['{app,components,lib,tests}/**/*.test.{ts,tsx}', 'e2e/**/*.test.ts'],
    exclude: [
      'node_modules/**',
      '.next/**',
      'spike/**',
      'tests/db/**',
      'docs/**',
      '.claude/**',
      '.agents/**',
    ],
  },
  resolve: {
    alias: {
      '@': path.resolve(import.meta.dirname, '.'),
      'server-only': path.resolve(import.meta.dirname, 'tests/db/server-only-stub.ts'),
    },
  },
})
