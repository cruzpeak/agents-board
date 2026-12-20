import path from 'node:path'
import type { NextConfig } from 'next'

// /Users/jcruzplaza/Repos has a stray package-lock.json; pin the root to this folder.
const root = path.resolve(__dirname)

const config: NextConfig = {
  turbopack: { root },
  outputFileTracingRoot: root,
}

export default config
