import Link from 'next/link'
import { CreateProjectForm } from '@/components/projects/create-project-form'
import { requireUser } from '@/lib/auth/dal'

export const metadata = { title: 'New project - Agents Board' }

export default async function NewProjectPage() {
  const user = await requireUser()

  return (
    <div className="flex max-w-xl flex-col gap-6">
      <h1 className="text-2xl font-semibold tracking-tight">New project</h1>
      {user.isOwner ? (
        <CreateProjectForm />
      ) : (
        <p>
          Only the owner can create projects. <Link href="/projects" className="ao-link">Back to projects</Link>
        </p>
      )}
    </div>
  )
}
