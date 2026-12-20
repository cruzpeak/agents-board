import type { Metadata } from 'next'
import { notFound } from 'next/navigation'
import { RenameProjectForm } from '@/components/projects/rename-project-form'
import { requireUser } from '@/lib/auth/dal'
import { loadProject } from '@/lib/projects/loaders'

type Props = { params: Promise<{ slug: string }> }

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { slug } = await params
  const project = await loadProject(slug)
  return { title: `${project ? project.name : 'Not found'} - Agents Board` }
}

export default async function ProjectPage({ params }: Props) {
  await requireUser()
  const { slug } = await params
  const project = await loadProject(slug)
  if (!project) notFound()

  return (
    <div className="flex max-w-xl flex-col gap-6">
      <section className="ao-surface flex flex-col gap-2 p-5">
        <h2 className="text-lg font-semibold tracking-tight">Description</h2>
        {project.description ? (
          <p dir="auto" className="whitespace-pre-line wrap-anywhere">{project.description}</p>
        ) : (
          <p className="text-ink-muted">No description.</p>
        )}
      </section>

      {project.canRename ? (
        <section className="flex flex-col gap-3">
          <h2 className="text-lg font-semibold tracking-tight">Rename</h2>
          <RenameProjectForm slug={project.slug} name={project.name} description={project.description} />
        </section>
      ) : null}
    </div>
  )
}
