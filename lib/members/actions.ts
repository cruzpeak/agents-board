'use server'

import { revalidatePath } from 'next/cache'
import { notFound, unstable_rethrow } from 'next/navigation'
import { describeDbError, secretsFromUrl } from '@/lib/db/connection'
import { peekDatabaseUrl } from '@/lib/env'
import { loadProjects } from '@/lib/projects/loaders'
import { submitAddAgent, submitAddExistingUser, submitDisableUser, submitEnableUser, submitSetMemberRoles } from './commands'
import type { Refusal, Result } from './data'
import { emptyMemberValues, type MemberFormState, type MemberFormValues } from './form-state'
import { FAILED_MESSAGE, refusalMessage } from './messages'

// Each action calls exactly one command from commands.ts, which checks the sign-in and
// the owner rule. Everything from the form or a bound argument is passed on as it
// arrived: the commands check its type and shape.

const text = (v: FormDataEntryValue | null) => (typeof v === 'string' ? v : '')

function readValues(formData: FormData): MemberFormValues {
  return {
    displayName: text(formData.get('displayName')),
    handle: text(formData.get('handle')),
    agentKind: text(formData.get('agentKind')),
    userId: text(formData.get('userId')),
    roleIds: formData.getAll('roleIds').filter((v): v is string => typeof v === 'string'),
  }
}

/** Runs a command. An unexpected failure is logged as one redacted line and becomes a form message. */
async function attempt<T>(label: string, run: () => Promise<Result<T>>): Promise<Result<T> | 'failed'> {
  try {
    return await run()
  } catch (error) {
    unstable_rethrow(error)
    console.error(`${label} failed: ${describeDbError(error, secretsFromUrl(peekDatabaseUrl()))}`)
    return 'failed'
  }
}

/** Project names for the slugs of a last-approver refusal (the owner sees every project). */
async function namesFor(refusal: Refusal): Promise<Record<string, string>> {
  if (refusal.reason !== 'last-approver') return {}
  try {
    return Object.fromEntries((await loadProjects()).map((p) => [p.slug, p.name]))
  } catch (error) {
    unstable_rethrow(error)
    return {}
  }
}

/** The state for a refusal; `not-found` shows the not-found page. */
async function refused(values: MemberFormValues, refusal: Refusal): Promise<MemberFormState> {
  if (refusal.reason === 'not-found') notFound()
  return {
    values,
    fields: refusal.reason === 'invalid' ? refusal.fields : {},
    form: refusalMessage(refusal, await namesFor(refusal)),
  }
}

const failed = (values: MemberFormValues): MemberFormState => ({ values, fields: {}, form: FAILED_MESSAGE })

export async function addAgentAction(slug: string, _previous: MemberFormState, formData: FormData): Promise<MemberFormState> {
  const values = readValues(formData)
  const result = await attempt('add agent', () =>
    submitAddAgent(slug, {
      displayName: formData.get('displayName'),
      handle: formData.get('handle'),
      agentKind: formData.get('agentKind'),
      roleIds: formData.getAll('roleIds'),
    }),
  )
  if (result === 'failed') return failed(values)
  if (!result.ok) return refused(values, result)
  revalidatePath('/projects/[slug]', 'layout')
  return { values: emptyMemberValues, fields: {}, saved: `Added @${result.value.handle}.` }
}

export async function addExistingAction(slug: string, _previous: MemberFormState, formData: FormData): Promise<MemberFormState> {
  const values = readValues(formData)
  const result = await attempt('add existing agent', () => submitAddExistingUser(slug, formData.get('userId') as string, formData.getAll('roleIds')))
  if (result === 'failed') return failed(values)
  if (!result.ok) return refused(values, result)
  revalidatePath('/projects/[slug]', 'layout')
  return { values: emptyMemberValues, fields: {}, saved: 'Added to this project.' }
}

export async function setRolesAction(slug: string, memberId: string, _previous: MemberFormState, formData: FormData): Promise<MemberFormState> {
  const values = readValues(formData)
  const result = await attempt('set member roles', () => submitSetMemberRoles(slug, memberId, formData.getAll('roleIds')))
  if (result === 'failed') return failed(values)
  if (!result.ok) return refused(values, result)
  revalidatePath('/projects/[slug]', 'layout')
  return { values, fields: {}, saved: 'Roles saved.' }
}

export async function disableAgentAction(userId: string, _previous: MemberFormState, formData: FormData): Promise<MemberFormState> {
  const values = readValues(formData)
  const result = await attempt('disable agent', () => submitDisableUser(userId))
  if (result === 'failed') return failed(values)
  if (!result.ok) return refused(values, result)
  // The agent is disabled in every project: the pattern covers every project's pages, not only this one.
  revalidatePath('/projects/[slug]', 'layout')
  return { values, fields: {}, saved: 'Disabled.' }
}

export async function enableAgentAction(userId: string, _previous: MemberFormState, formData: FormData): Promise<MemberFormState> {
  const values = readValues(formData)
  const result = await attempt('enable agent', () => submitEnableUser(userId))
  if (result === 'failed') return failed(values)
  if (!result.ok) return refused(values, result)
  revalidatePath('/projects/[slug]', 'layout')
  return { values, fields: {}, saved: 'Enabled.' }
}
