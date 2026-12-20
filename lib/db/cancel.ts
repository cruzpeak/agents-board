// A cancelled or terminated build (SIGTERM, SIGINT) must stop the CLI and end its database
// session before this process exits: the CLI runs in its own process group and would otherwise
// outlive the build and commit a migration nobody is watching. Used by scripts/migrate-production.ts
// and by the test harness that sends it a real signal (tests/db/support/cancel-harness.ts).

/**
 * Installs the handlers and returns the signal the runner watches. If the run has not finished
 * `graceMs` after the signal (for instance while waiting for the lock), the process exits with
 * code 1 anyway: closing the connection releases the lock.
 */
export function cancelOnSignals(graceMs = 20_000, target: NodeJS.Process = process): AbortSignal {
  const controller = new AbortController()
  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    target.on(signal, () => {
      controller.abort()
      setTimeout(() => target.exit(1), graceMs).unref()
    })
  }
  return controller.signal
}
