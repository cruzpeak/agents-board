'use client'

import { useEffect, useRef } from 'react'
import { runPollChain, type PollerOptions } from './poll-chain'

export type { PollerOptions }

/**
 * Runs the poll chain (`poll-chain.ts`: the card page's and the three other pages' timers, fetch, visibility, backoff, stop, minimum
 * gap, 15 s give-up and the paused signal) while the component is mounted. The caller's callbacks are read at the time they are
 * needed, so they may change between renders; a new `url` starts a new chain.
 */
export function usePoller(options: PollerOptions, enabled = true): void {
  const latest = useRef(options)
  useEffect(() => {
    latest.current = options
  })
  const { url } = options
  useEffect(() => (enabled ? runPollChain(() => latest.current, url) : undefined), [url, enabled])
}
