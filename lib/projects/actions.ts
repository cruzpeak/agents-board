'use server'

import { revalidatePath } from 'next/cache'
import { redirect, unstable_rethrow } from 'next/navigation'
import { requireUser } from '@/lib/auth/dal'
import { getDb } from '@/lib/db/client'
import { describeDbError, secretsFromUrl } from '@/lib/db/connection'
import { peekDatabaseUrl } from '@/lib/env'
import { createProject, renameProject, type Result } from './data'
import { SLUG_MAX } from './limits'
import type { ProjectFormState, ProjectFormValues } from './form-state'

const text = (v: FormDataEntryValue | null) => (typeof v === 'string' ? v : '')

function readValues(formData: FormData): ProjectFormValues {
  return { name: text(formData.get('name')), slug: text(formData.get('slug')), description: text(formData.get('description')) }
}

const FORBIDDEN = 'Only the owner can do this.'
const GONE = 'This project no longer exists.'
const FAILED = 'Could not save. Try again.'
const SLUG_SHAPE = /^[a-z0-9]+(-[a-z0-9]+)*$/

/**
 * Runs a data function. An unexpected failure (the database is down, a rule nobody
 * expected) is logged as one redacted line and turned into a form-level message,
 * so what the person typed is not lost. Redirects thrown by Next pass through.
 */
async function attempt<T>(label: string, run: () => Promise<Result<T>>): Promise<Result<T> | 'failed'> {
  try {
    return await run()
  } catch (error) {
    unstable_rethrow(error)
    console.error(`${label} failed: ${describeDbError(error, secretsFromUrl(peekDatabaseUrl()))}`)
    return 'failed'
  }
}

export async function createProjectAction(_previous: ProjectFormState, formData: FormData): Promise<ProjectFormState> {
  const user = await requireUser()
  const values = readValues(formData)
  const result = await attempt('create project', () => createProject(getDb(), user, values))
  if (result === 'failed') return { values, fields: {}, form: FAILED }
  if (!result.ok) {
    return {
      values,
      fields: result.reason === 'invalid' ? result.fields : {},
      form: result.reason === 'forbidden' ? FORBIDDEN : result.reason === 'not-found' ? GONE : undefined,
    }
  }
  revalidatePath('/', 'layout')
  redirect(`/projects/${result.value.slug}`)
}

export async function renameProjectAction(slug: string, _previous: ProjectFormState, formData: FormData): Promise<ProjectFormState> {
  const user = await requireUser()
  // The slug is bound on the client, so it is untrusted input like the form fields.
  if (typeof slug !== 'string' || slug.length > SLUG_MAX || !SLUG_SHAPE.test(slug)) {
    return { values: { ...readValues(formData), slug: '' }, fields: {}, form: GONE }
  }
  const values = { ...readValues(formData), slug }
  const result = await attempt('rename project', () => renameProject(getDb(), user, slug, values))
  if (result === 'failed') return { values, fields: {}, form: FAILED }
  if (!result.ok) {
    return {
      values,
      fields: result.reason === 'invalid' ? result.fields : {},
      form: result.reason === 'forbidden' ? FORBIDDEN : result.reason === 'not-found' ? GONE : undefined,
    }
  }
  revalidatePath('/', 'layout')
  return { values: { name: result.value.name, slug, description: result.value.description }, fields: {}, saved: true }
}
