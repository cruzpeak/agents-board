import type { AddableUser, Member, RoleRef } from '@/lib/members/data'
import { MemberMark } from '@/components/member-mark'
import { initialsOf } from '@/lib/initials'
import { MAX_ACTIVE_TOKENS } from '@/lib/agent-tokens/limits'
import type { TokenRowInfo } from '@/lib/agent-tokens/view'
import { AnswerScope } from './use-feedback'
import { AddAgentForm, AddExistingSection, AgentStateForm, ChangeRolesForm } from './member-forms'
import { AgentTokens } from './token-forms'

type Props = {
  slug: string
  members: Member[]
  /** The project's roles that are not archived. Only used when `canManage`. */
  roles: RoleRef[]
  /** Agents that can still be added. Only used when `canManage`. */
  addable: AddableUser[]
  /**
   * The one decision about controls, made on the server by the data layer (the owner rule).
   * When false, no form or action control is rendered at all.
   */
  canManage: boolean
  /** The tokens that are not revoked, by membership. Only read when `canManage`, and only for agents. */
  tokens?: Record<string, TokenRowInfo[]>
}

export function MembersView({ slug, members, roles, addable, canManage, tokens = {} }: Props) {
  const options = roles.map((r) => ({ id: r.id, name: r.name }))
  return (
    <div className="flex min-w-0 max-w-4xl flex-col gap-8">
      <section className="flex min-w-0 flex-col gap-3" aria-labelledby="members-heading">
        <h2 id="members-heading" className="text-lg font-semibold tracking-tight">Members</h2>
        {canManage ? (
          <p className="text-sm text-ink-muted">
            Disabling or enabling an agent applies in every project it belongs to.
          </p>
        ) : null}
        <ul className="ao-members" data-controls={canManage ? '' : undefined}>
          {members.map((m) => (
            <li key={m.memberId} data-member={m.handle} data-disabled={m.disabled} className="ao-surface ao-member min-w-0 px-3 py-2">
              <MemberMark kind={m.kind} size="initials" initials={initialsOf(m.displayName)} />
              <div className="ao-member-id">
                <h3 dir="auto" className="text-base font-semibold">
                  {m.displayName}
                  {m.disabled ? <span className="ao-badge ao-badge-warn ml-2">Disabled</span> : null}
                </h3>
                <p className="text-sm text-ink-muted wrap-anywhere">
                  <code>@{m.handle}</code>
                  {' · '}
                  {m.kind === 'agent' ? `Agent${m.agentKind ? ` (${m.agentKind})` : ''}` : 'Person'}
                </p>
              </div>
              <p className="ao-member-roles text-sm wrap-anywhere">
                <span className="text-ink-muted">Roles: </span>
                {m.roles.length === 0
                  ? 'none'
                  : m.roles.map((r, i) => (
                      <span key={r.id}>
                        {i > 0 ? ', ' : ''}
                        <span dir="auto">{r.name}</span>
                        {r.archived ? ' (archived, cannot be edited)' : ''}
                      </span>
                    ))}
              </p>
              {canManage ? (
                <AnswerScope>
                  <ChangeRolesForm
                    slug={slug}
                    memberId={m.memberId}
                    name={m.displayName}
                    roles={options}
                    held={m.roles.filter((r) => !r.archived).map((r) => r.id)}
                  />
                  {m.kind === 'agent' ? (
                    <AgentTokens
                      slug={slug}
                      memberId={m.memberId}
                      name={m.displayName}
                      disabled={m.disabled}
                      tokens={tokens[m.memberId] ?? []}
                      max={MAX_ACTIVE_TOKENS}
                    />
                  ) : null}
                  {m.kind === 'agent' ? <AgentStateForm userId={m.userId} name={m.displayName} disabled={m.disabled} /> : null}
                </AnswerScope>
              ) : null}
            </li>
          ))}
        </ul>
      </section>

      {canManage ? (
        <AnswerScope>
          <div className="flex min-w-0 max-w-2xl flex-col gap-8">
            <section className="flex flex-col gap-3" aria-labelledby="add-agent-heading">
              <h2 id="add-agent-heading" className="text-lg font-semibold tracking-tight">Add an agent</h2>
              <AddAgentForm slug={slug} roles={options} />
            </section>
            <AddExistingSection slug={slug} agents={addable} roles={options} />
          </div>
        </AnswerScope>
      ) : null}
    </div>
  )
}
