'use client'

import { renameProjectAction } from '@/lib/projects/actions'
import { ProjectForm } from './project-form'

export function RenameProjectForm({ slug, name, description }: { slug: string; name: string; description: string }) {
  return (
    <ProjectForm
      mode="rename"
      submitLabel="Save changes"
      initial={{ name, slug, description }}
      action={renameProjectAction.bind(null, slug)}
    />
  )
}
