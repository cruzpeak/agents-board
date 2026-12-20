'use client'

import { createProjectAction } from '@/lib/projects/actions'
import { ProjectForm } from './project-form'

export function CreateProjectForm() {
  return <ProjectForm mode="create" submitLabel="Create project" action={createProjectAction} />
}
