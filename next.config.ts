import path from 'node:path'
import type { NextConfig } from 'next'

// A lockfile in a parent folder confuses root detection; pin the root to this folder.
const root = path.resolve(__dirname)

const config: NextConfig = {
  poweredByHeader: false,
  turbopack: { root },
  outputFileTracingRoot: root,
  // Development only: lets `next dev` serve pages opened at http://127.0.0.1:3220. Without it
  // Next 16 blocks the dev scripts for that origin and the page never hydrates.
  allowedDevOrigins: ['127.0.0.1'],
  async headers() {
    return [
      {
        source: '/(.*)',
        headers: [
          { key: 'Content-Security-Policy', value: "frame-ancestors 'none'" },
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
        ],
      },
    ]
  },
}

export default config
