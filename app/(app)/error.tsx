'use client'

import { Button } from '@ui-sdk/react/button'
import Link from 'next/link'

// No error details on purpose: the server log has the redacted line.
// `retry` re-fetches and re-renders; `reset` would only re-render what already failed.
export default function AppError({ retry }: { error: Error & { digest?: string }; retry: () => void }) {
  return (
    <div className="ao-surface flex max-w-xl flex-col gap-4 p-6">
      <h1 className="text-2xl font-semibold tracking-tight">Something went wrong</h1>
      <p>This page could not be loaded. Try again, and if it keeps happening come back a little later.</p>
      <div className="flex flex-wrap items-center gap-4">
        <Button data-variant="solid" onClick={() => retry()}>Try again</Button>
        <Link href="/projects" className="ao-link">
          Back to projects
        </Link>
      </div>
    </div>
  )
}
