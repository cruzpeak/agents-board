import path from 'node:path'
import { defineConfig } from 'vitest/config'

// Database tests. They need the local Supabase stack (see docs/tech/database.md).
export default defineConfig({
  test: {
    include: ['tests/db/**/*.test.ts'],
    // One database shared by all files: run them one after the other.
    fileParallelism: false,
    testTimeout: 20_000,
  },
  resolve: {
    alias: {
      '@': path.resolve(import.meta.dirname, '.'),
      'server-only': path.resolve(import.meta.dirname, 'tests/db/server-only-stub.ts'),
    },
  },
})
