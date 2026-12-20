import { notFound } from 'next/navigation'
import type { ReactNode } from 'react'
import { ProjectNav } from '@/components/project-nav'
import { requireUser } from '@/lib/auth/dal'
import { loadProject } from '@/lib/projects/loaders'

export default async function ProjectLayout({
  children,
  params,
}: {
  children: ReactNode
  params: Promise<{ slug: string }>
}) {
  await requireUser()
  const { slug } = await params
  const project = await loadProject(slug)
  if (!project) notFound()

  return (
    <div className="ao-project flex min-w-0 flex-col gap-6">
      <div className="min-w-0">
        <h1 dir="auto" className="text-3xl font-semibold tracking-tight wrap-anywhere">{project.name}</h1>
        <p className="mt-1 text-sm text-ink-muted wrap-anywhere">
          <code>{project.slug}</code>
        </p>
      </div>
      <ProjectNav tabs={[
          { href: `/projects/${project.slug}`, label: 'Overview' },
          { href: `/projects/${project.slug}/board`, label: 'Board', also: [`/projects/${project.slug}/cards`] },
          { href: `/projects/${project.slug}/members`, label: 'Members' },
        ]} />
      {children}
    </div>
  )
}
