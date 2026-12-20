import 'server-only'
import { requireUser } from '@/lib/auth/dal'
import { getDb } from '@/lib/db/client'
import { addAgent, addExistingUser, disableUser, enableUser, setMemberRoles } from './data'

// Thin wrappers for the writing functions: sign-in check first, then the pure
// function, which enforces the owner-only rule itself. The Members screen's server
// actions call these and turn the result into form state.

export async function submitAddAgent(slug: string, raw: unknown) {
  const user = await requireUser()
  return addAgent(getDb(), user, slug, raw)
}

export async function submitAddExistingUser(slug: string, userId: string, roleIds: unknown) {
  const user = await requireUser()
  return addExistingUser(getDb(), user, slug, userId, roleIds)
}

export async function submitSetMemberRoles(slug: string, memberId: string, roleIds: unknown) {
  const user = await requireUser()
  return setMemberRoles(getDb(), user, slug, memberId, roleIds)
}

export async function submitDisableUser(userId: string) {
  const user = await requireUser()
  return disableUser(getDb(), user, userId)
}

export async function submitEnableUser(userId: string) {
  const user = await requireUser()
  return enableUser(getDb(), user, userId)
}
