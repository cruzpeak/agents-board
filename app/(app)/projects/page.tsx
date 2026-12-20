import { Button } from '@ui-sdk/react/button'
import Link from 'next/link'
import { requireUser } from '@/lib/auth/dal'
import { loadProjects } from '@/lib/projects/loaders'

export const metadata = { title: 'Projects - Agents Board' }

export default async function ProjectsPage() {
  const user = await requireUser()
  const projects = await loadProjects()

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-2xl font-semibold tracking-tight">Projects</h1>
        {user.isOwner ? <Button data-variant="solid" render={<Link href="/projects/new" />}>New project</Button> : null}
      </div>

      {projects.length === 0 ? (
        <section className="ao-surface flex max-w-xl flex-col gap-2 border-line-strong border-dashed p-6">
          <h2 className="text-lg font-medium">No projects yet</h2>
          <p className="text-ink-muted">
            {user.isOwner
              ? 'Create the first project to start organizing work.'
              : 'You are not a member of any project yet. Ask the owner to add you.'}
          </p>
        </section>
      ) : (
        <ul className="grid gap-3 sm:grid-cols-2">
          {projects.map((p) => (
            <li key={p.id} className="ao-surface min-w-0 p-4 transition-colors focus-within:border-accent hover:border-line-strong">
              <h2 dir="auto" className="min-w-0 text-lg font-semibold wrap-anywhere">
                <Link href={`/projects/${p.slug}`} className="no-underline hover:underline">
                  {p.name}
                </Link>
              </h2>
              <p className="text-sm text-ink-muted wrap-anywhere">
                <code>{p.slug}</code>
              </p>
              {p.description ? <p dir="auto" className="mt-2 line-clamp-3 whitespace-pre-line wrap-anywhere">{p.description}</p> : null}
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
