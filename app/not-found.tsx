import Link from 'next/link'

export const metadata = { title: 'Not found - Agents Board' }

// The root not-found page: what is shown when a `notFound()` thrown from a server action is rendered outside the
// app shell (a project archived between page load and post, with scripts off), and for any address no route matches
// outside the signed-in area. It sits in the root layout, so it has the stylesheet but not the shell (the shell needs
// the signed-in user, and this page must work for anyone). It looks like the in-shell page, under a plain header.
export default function NotFound() {
  return (
    <>
      <header className="border-b border-line bg-surface">
        <div className="mx-auto flex max-w-5xl items-center gap-2 px-4 py-2.5 sm:px-6">
          <Link href="/projects" className="flex items-center gap-2 font-semibold tracking-tight no-underline">
            <svg aria-hidden="true" viewBox="0 0 28 20" className="h-5 w-7 shrink-0">
              <circle cx="8" cy="10" r="6.5" className="fill-person" />
              <rect x="13" y="3.5" width="13" height="13" rx="3.5" className="fill-agent" />
            </svg>
            Agents Board
          </Link>
        </div>
      </header>
      <main id="main" className="mx-auto w-full max-w-5xl px-4 py-8 sm:px-6">
        <div className="ao-surface flex max-w-xl flex-col gap-4 p-6">
          <h1 className="text-2xl font-semibold tracking-tight">Page not found</h1>
          <p>This page could not be found. It may have been archived or moved, or the address may be wrong.</p>
          <p>
            <Link href="/projects" className="ao-link">
              Back to projects
            </Link>
          </p>
        </div>
      </main>
    </>
  )
}
