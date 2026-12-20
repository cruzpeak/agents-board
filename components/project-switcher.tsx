'use client'

import { Menu, MenuContent, MenuItem, MenuSeparator, MenuTrigger } from '@ui-sdk/react/menu'
import Link from 'next/link'
import { useParams } from 'next/navigation'

type Item = { slug: string; name: string }

export function ProjectSwitcher({ projects }: { projects: Item[] }) {
  const params = useParams<{ slug?: string }>()
  const current = projects.find((p) => p.slug === params.slug)

  return (
    <Menu>
      <MenuTrigger className="col-span-1 row-start-2 w-full justify-between gap-1.5 sm:col-auto sm:row-auto sm:w-auto sm:max-w-[min(18rem,60vw)] sm:justify-start">
        <span className="min-w-0 truncate">
          {current ? <span className="text-ink-muted">Project: </span> : null}
          {current ? current.name : 'Projects'}
        </span>
        <svg aria-hidden="true" viewBox="0 0 12 12" className="size-3 shrink-0" fill="none" stroke="currentColor" strokeWidth="1.5">
          <path d="M2.5 4.5 6 8l3.5-3.5" />
        </svg>
      </MenuTrigger>
      <MenuContent className="max-h-80 w-max max-w-[min(20rem,calc(100vw-2rem))] overflow-y-auto">
        {projects.map((p) => (
          <MenuItem
            key={p.slug}
            value={p.slug}
            className="flex min-w-0 items-center gap-2"
            render={<Link href={`/projects/${p.slug}`} aria-current={p.slug === current?.slug ? 'page' : undefined} />}
          >
            <span dir="auto" className="min-w-0 truncate">{p.name}</span>
            {p.slug === current?.slug ? <span className="shrink-0 text-meta text-ink-muted">Current</span> : null}
          </MenuItem>
        ))}
        {projects.length > 0 ? <MenuSeparator /> : null}
        <MenuItem value="all-projects" render={<Link href="/projects" />}>
          All projects
        </MenuItem>
      </MenuContent>
    </Menu>
  )
}
