'use client'

import Link from 'next/link'
import { usePathname } from 'next/navigation'

/** `also`: paths (and everything under them) that belong to the same tab, such as a form reached from it. */
type Tab = { href: string; label: string; also?: string[] }

const isCurrent = (pathname: string, tab: Tab) =>
  pathname === tab.href || (tab.also ?? []).some((p) => pathname === p || pathname.startsWith(`${p}/`))

// The layout passes in the tabs; later tasks add theirs.
export function ProjectNav({ tabs }: { tabs: Tab[] }) {
  const pathname = usePathname()
  return (
    <nav aria-label="Project sections">
      <ul className="flex flex-wrap gap-x-6 border-b border-line">
        {tabs.map((tab) => (
          <li key={tab.href}>
            <Link
              href={tab.href}
              aria-current={isCurrent(pathname, tab) ? 'page' : undefined}
              className="ao-tab"
            >
              {tab.label}
            </Link>
          </li>
        ))}
      </ul>
    </nav>
  )
}
