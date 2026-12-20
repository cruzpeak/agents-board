import Link from 'next/link'
import type { ReactNode } from 'react'
import { DecisionsLink } from '@/components/decisions-link'
import { InboxLink } from '@/components/inbox-link'
import { ProjectSwitcher } from '@/components/project-switcher'
import { SignOutButton } from '@/components/sign-out-button'
import { requireUser } from '@/lib/auth/dal'
import { loadInboxCountOrZero } from '@/lib/notifications/loaders'
import { loadProjectsOrEmpty } from '@/lib/projects/loaders'
import { loadDecisionCountOrZero } from '@/lib/threads/loaders'

// The shell for every signed-in page. /sign-in and /no-access live outside this group.
export default async function AppLayout({ children }: { children: ReactNode }) {
  const user = await requireUser()
  const projects = await loadProjectsOrEmpty()
  const decisions = await loadDecisionCountOrZero()
  const inbox = await loadInboxCountOrZero()

  return (
    <>
      <a
        href="#main"
        className="sr-only focus:not-sr-only focus:absolute focus:left-2 focus:top-2 focus:z-20 focus:rounded-control focus:bg-surface focus:px-3 focus:py-2 focus:font-medium focus:shadow-float"
      >
        Skip to content
      </a>
      <header className="border-b border-line bg-surface">
        <div className="mx-auto grid max-w-5xl grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-2 px-4 py-2.5 sm:flex sm:flex-wrap sm:gap-x-4 sm:px-6">
          <Link href="/projects" className="col-start-1 row-start-1 flex items-center gap-2 font-semibold tracking-tight no-underline">
            <svg aria-hidden="true" viewBox="0 0 28 20" className="h-5 w-7 shrink-0">
              <circle cx="8" cy="10" r="6.5" className="fill-person" />
              <rect x="13" y="3.5" width="13" height="13" rx="3.5" className="fill-agent" />
            </svg>
            Agents Board
          </Link>
          <ProjectSwitcher projects={projects.map((p) => ({ slug: p.slug, name: p.name }))} />
          {/* Under sm the link shares the second row with the switcher (the first row has no room for it beside the name); from sm up it sits beside the name. */}
          <div className="ao-foryou col-start-2 row-start-2 justify-self-end sm:order-3 sm:ml-auto">
            <InboxLink count={inbox.count} capped={inbox.capped} />
            <DecisionsLink count={decisions} />
          </div>
          <div className="col-start-2 row-start-1 flex min-w-0 items-center gap-3 sm:order-4">
            <span className="max-w-24 truncate text-ink-muted sm:max-w-40">{user.displayName}</span>
            <SignOutButton />
          </div>
        </div>
      </header>
      {/* The main area is a size container as wide as the viewport, so the board can use its full width (.ao-board); the content stays in the 64rem column. */}
      <main id="main" className="ao-main">
        <div className="ao-page mx-auto w-full max-w-5xl px-4 py-8 sm:px-6">{children}</div>
      </main>
    </>
  )
}
