import type { Metadata } from 'next'
import { notFound } from 'next/navigation'
import { MembersView } from '@/components/members/members-view'
import { loadAgentTokens } from '@/lib/agent-tokens/loaders'
import { tokensByMember } from '@/lib/agent-tokens/view'
import { requireUser } from '@/lib/auth/dal'
import { loadAddableUsers, loadMembers, loadRoles } from '@/lib/members/loaders'
import { loadProject } from '@/lib/projects/loaders'

type Props = { params: Promise<{ slug: string }> }

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { slug } = await params
  const project = await loadProject(slug)
  return { title: `Members - ${project ? project.name : 'Not found'} - Agents Board` }
}

export default async function MembersPage({ params }: Props) {
  await requireUser()
  const { slug } = await params
  const members = await loadMembers(slug)
  if (!members.ok) notFound()

  // The data layer says whether the person may manage members (`canManage`, the owner rule);
  // the picker and the role list are only read for them.
  const { canManage } = members
  const addable = canManage ? await loadAddableUsers(slug) : null
  const roles = canManage ? await loadRoles(slug) : null
  const tokens = canManage ? await loadAgentTokens(slug) : null
  if ((addable && !addable.ok) || (roles && !roles.ok) || (tokens && !tokens.ok)) notFound()

  return (
    <MembersView
      slug={slug}
      members={members.value}
      roles={roles?.ok ? roles.value : []}
      addable={addable?.ok ? addable.value : []}
      canManage={canManage}
      tokens={tokens?.ok ? tokensByMember(tokens.value, new Date()) : {}}
    />
  )
}
