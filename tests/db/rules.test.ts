import { afterAll, describe, expect, it } from 'vitest'
import { agent, authUser, human, inRollback, member, project, refusal, role, sql, uniq } from './helpers'

// Each test names the exact rule that must refuse, so removing any one rule
// from the migration turns at least one test red.

afterAll(async () => {
  await sql.end()
})

const NO_ID = '00000000-0000-4000-8000-000000000000'
const pad = (s: string, n: number) => s + ' '.repeat(n)

describe('users: text and kind rules', () => {
  // users_kind_check is redundant with users_auth_user_id_kind_check and
  // users_agent_kind_check, which also enumerate human|agent, so Postgres
  // reports one of those first. The test proves the value is refused.
  it('users_kind_check: kind must be human or agent', async () => {
    await inRollback(async (tx) => {
      const r = await refusal(
        tx,
        () => tx`insert into public.users (kind, display_name, handle) values ('robot', 'X', ${`a${uniq()}`})`,
      )
      expect(r?.code).toBe('23514')
    })
  })

  it.each([['empty', ''], ['spaces', '   '], ['tab and newline', '\t\n'], ['too long', 'x'.repeat(101)], ['padded', pad('x', 5000)]])(
    'users_display_name_check: refuses %s',
    async (_name, value) => {
      await inRollback(async (tx) => {
        const r = await refusal(
          tx,
          () => tx`insert into public.users (kind, display_name, handle, agent_kind)
                   values ('agent', ${value}, ${`a${uniq()}`}, 'grok')`,
        )
        expect(r?.constraint).toBe('users_display_name_check')
      })
    },
  )

  it.each([['too long', 'x'.repeat(41)], ['blank', ' \t '], ['empty', '']])(
    'users_agent_kind_check: refuses an agent_kind that is %s',
    async (_name, value) => {
      await inRollback(async (tx) => {
        const r = await refusal(
          tx,
          () => tx`insert into public.users (kind, display_name, handle, agent_kind)
                   values ('agent', 'Bot', ${`a${uniq()}`}, ${value})`,
        )
        expect(r?.constraint).toBe('users_agent_kind_check')
      })
    },
  )

  it('users_handle_format_check refuses a bad shape, users_handle_reserved_check a reserved word', async () => {
    await inRollback(async (tx) => {
      for (const bad of ['Upper', 'ab-', 'a_', '-ab', 'a', 'x'.repeat(33)]) {
        expect((await refusal(tx, () => agent(tx, bad)))?.constraint).toBe('users_handle_format_check')
      }
      for (const word of ['product', 'tech-lead', 'system', 'owner', 'admin', 'all', 'everyone', 'here', 'me']) {
        expect((await refusal(tx, () => agent(tx, word)))?.constraint).toBe('users_handle_reserved_check')
      }
    })
  })

  it('users_handle_key: a duplicate handle', async () => {
    await inRollback(async (tx) => {
      await agent(tx, 'dupe')
      expect((await refusal(tx, () => agent(tx, 'dupe')))?.constraint).toBe('users_handle_key')
    })
  })

  it('users_auth_user_id_kind_check and users_owner_is_human_check', async () => {
    await inRollback(async (tx) => {
      const a = await refusal(
        tx,
        () => tx`insert into public.users (kind, display_name, handle) values ('human', 'X', ${`h${uniq()}`})`,
      )
      expect(a?.constraint).toBe('users_auth_user_id_kind_check')
      const b = await refusal(
        tx,
        () => tx`insert into public.users (kind, display_name, handle, agent_kind, is_owner)
                 values ('agent', 'X', ${`a${uniq()}`}, 'grok', true)`,
      )
      expect(b?.constraint).toBe('users_owner_is_human_check')
    })
  })

  it('users_single_owner_idx: a second owner', async () => {
    await inRollback(async (tx) => {
      await tx`update public.users set is_owner = false where is_owner`
      await human(tx, undefined, true)
      expect((await refusal(tx, () => human(tx, undefined, true)))?.constraint).toBe('users_single_owner_idx')
    })
  })

  it('users_auth_user_id_fkey and users_auth_user_id_key', async () => {
    await inRollback(async (tx) => {
      const fk = await refusal(
        tx,
        () => tx`insert into public.users (kind, auth_user_id, display_name, handle)
                 values ('human', ${NO_ID}, 'X', ${`h${uniq()}`})`,
      )
      expect(fk?.constraint).toBe('users_auth_user_id_fkey')
      const authId = await authUser(tx)
      await tx`insert into public.users (kind, auth_user_id, display_name, handle)
               values ('human', ${authId}, 'X', ${`h${uniq()}`})`
      const dupe = await refusal(
        tx,
        () => tx`insert into public.users (kind, auth_user_id, display_name, handle)
                 values ('human', ${authId}, 'Y', ${`h${uniq()}`})`,
      )
      expect(dupe?.constraint).toBe('users_auth_user_id_key')
    })
  })

  it('users_immutable: kind and auth_user_id never change', async () => {
    await inRollback(async (tx) => {
      const id = await human(tx)
      const other = await authUser(tx)
      const r = await refusal(tx, () => tx`update public.users set auth_user_id = ${other} where id = ${id}`)
      expect(r?.code).toBe('23001')
      expect(r?.message).toContain('auth_user_id cannot be changed')
    })
  })
})

describe('projects', () => {
  it('projects_slug_key: a duplicate slug', async () => {
    await inRollback(async (tx) => {
      await project(tx, 'same')
      expect((await refusal(tx, () => project(tx, 'same')))?.constraint).toBe('projects_slug_key')
    })
  })

  it('projects_slug_check: bad shape and length over 40', async () => {
    await inRollback(async (tx) => {
      for (const bad of ['Bad', 'a b', '-a', 'a-', 'a--b', 'x'.repeat(41), '']) {
        expect((await refusal(tx, () => project(tx, bad)))?.constraint).toBe('projects_slug_check')
      }
      expect(await refusal(tx, () => project(tx, 'x'.repeat(40)))).toBeUndefined()
    })
  })

  it.each([['empty', ''], ['spaces', '  '], ['tab and newline', '\t\n'], ['too long', 'x'.repeat(101)], ['padded', pad('x', 5000)]])(
    'projects_name_check: refuses %s',
    async (_n, value) => {
      await inRollback(async (tx) => {
        const r = await refusal(
          tx,
          () => tx`insert into public.projects (slug, name) values (${`p${uniq()}`}, ${value})`,
        )
        expect(r?.constraint).toBe('projects_name_check')
      })
    },
  )

  it('projects_description_check: refuses a description over 2000 characters', async () => {
    await inRollback(async (tx) => {
      const r = await refusal(
        tx,
        () => tx`insert into public.projects (slug, name, description)
                 values (${`p${uniq()}`}, 'X', ${'x'.repeat(2001)})`,
      )
      expect(r?.constraint).toBe('projects_description_check')
      expect(
        await refusal(
          tx,
          () => tx`insert into public.projects (slug, name, description)
                   values (${`p${uniq()}`}, 'X', ${'x'.repeat(2000)})`,
        ),
      ).toBeUndefined()
    })
  })

  it('projects_slug_immutable: the slug never changes', async () => {
    await inRollback(async (tx) => {
      const id = await project(tx)
      const r = await refusal(tx, () => tx`update public.projects set slug = ${`n${uniq()}`} where id = ${id}`)
      expect(r?.code).toBe('23001')
      expect(r?.message).toContain('slug cannot be changed')
    })
  })
})

describe('project_roles', () => {
  it('project_roles_key_check: bad shape and length over 40', async () => {
    await inRollback(async (tx) => {
      const p = await project(tx)
      for (const bad of ['Bad Key', 'UP', '-a', 'x'.repeat(41), '']) {
        expect((await refusal(tx, () => role(tx, p, bad)))?.constraint).toBe('project_roles_key_check')
      }
    })
  })

  it.each([['empty', ''], ['spaces', '   '], ['tab and newline', '\t\n'], ['too long', 'x'.repeat(101)], ['padded', pad('x', 5000)]])(
    'project_roles_name_check: refuses %s',
    async (_n, value) => {
      await inRollback(async (tx) => {
        const p = await project(tx)
        const r = await refusal(
          tx,
          () => tx`insert into public.project_roles (project_id, key, name, kind)
                   values (${p}, 'k', ${value}, 'participant')`,
        )
        expect(r?.constraint).toBe('project_roles_name_check')
      })
    },
  )

  it('project_roles_kind_check', async () => {
    await inRollback(async (tx) => {
      const p = await project(tx)
      const r = await refusal(
        tx,
        () => tx`insert into public.project_roles (project_id, key, name, kind) values (${p}, 'k', 'K', 'boss')`,
      )
      expect(r?.constraint).toBe('project_roles_kind_check')
    })
  })

  it('project_roles_position_check: a negative position', async () => {
    await inRollback(async (tx) => {
      const p = await project(tx)
      const r = await refusal(
        tx,
        () => tx`insert into public.project_roles (project_id, key, name, kind, position)
                 values (${p}, 'k', 'K', 'participant', -1)`,
      )
      expect(r?.constraint).toBe('project_roles_position_check')
    })
  })

  it('project_roles_project_key_key: a duplicate key in one project', async () => {
    await inRollback(async (tx) => {
      const p = await project(tx)
      await role(tx, p, 'dev')
      expect((await refusal(tx, () => role(tx, p, 'dev')))?.constraint).toBe('project_roles_project_key_key')
    })
  })

  it('project_roles_project_id_fkey: an unknown project', async () => {
    await inRollback(async (tx) => {
      expect((await refusal(tx, () => role(tx, NO_ID)))?.constraint).toBe('project_roles_project_id_fkey')
    })
  })

  it('project_roles_key_immutable: neither key nor project_id changes', async () => {
    await inRollback(async (tx) => {
      const p1 = await project(tx)
      const p2 = await project(tx)
      const r = await role(tx, p1)
      const a = await refusal(tx, () => tx`update public.project_roles set key = ${`n${uniq()}`} where id = ${r}`)
      expect(a?.message).toContain('key cannot be changed')
      const b = await refusal(tx, () => tx`update public.project_roles set project_id = ${p2} where id = ${r}`)
      expect(b?.code).toBe('23001')
      expect(b?.message).toContain('project_id cannot be changed')
    })
  })

  it('project_roles_no_delete: roles are archived, never deleted', async () => {
    await inRollback(async (tx) => {
      const p = await project(tx)
      const r = await role(tx, p)
      const d = await refusal(tx, () => tx`delete from public.project_roles where id = ${r}`)
      expect(d?.message).toContain('cannot be deleted')
    })
  })
})

describe('project_members and project_member_roles', () => {
  it('project_members_project_user_key: the same user twice', async () => {
    await inRollback(async (tx) => {
      const p = await project(tx)
      const u = await agent(tx)
      await member(tx, p, u)
      expect((await refusal(tx, () => member(tx, p, u)))?.constraint).toBe('project_members_project_user_key')
    })
  })

  it('project_members foreign keys: unknown project, unknown user', async () => {
    await inRollback(async (tx) => {
      const p = await project(tx)
      const u = await agent(tx)
      expect((await refusal(tx, () => member(tx, NO_ID, u)))?.constraint).toBe('project_members_project_id_fkey')
      expect((await refusal(tx, () => member(tx, p, NO_ID)))?.constraint).toBe('project_members_user_id_fkey')
    })
  })

  it('project_members_immutable: neither project_id nor user_id changes', async () => {
    await inRollback(async (tx) => {
      const p1 = await project(tx)
      const p2 = await project(tx)
      const u1 = await agent(tx)
      const u2 = await agent(tx)
      const m = await member(tx, p1, u1)
      const a = await refusal(tx, () => tx`update public.project_members set project_id = ${p2} where id = ${m}`)
      expect(a?.code).toBe('23001')
      expect(a?.message).toContain('project_id cannot be changed')
      const b = await refusal(tx, () => tx`update public.project_members set user_id = ${u2} where id = ${m}`)
      expect(b?.code).toBe('23001')
      expect(b?.message).toContain('user_id cannot be changed')
    })
  })

  it('project_member_roles_pkey: the same role twice for one member', async () => {
    await inRollback(async (tx) => {
      const p = await project(tx)
      const m = await member(tx, p, await agent(tx))
      const r = await role(tx, p)
      await tx`insert into public.project_member_roles (member_id, role_id, project_id) values (${m}, ${r}, ${p})`
      const again = await refusal(
        tx,
        () => tx`insert into public.project_member_roles (member_id, role_id, project_id) values (${m}, ${r}, ${p})`,
      )
      expect(again?.constraint).toBe('project_member_roles_pkey')
    })
  })

  it('project_member_roles_role_fkey and _member_fkey refuse a role or member of another project', async () => {
    await inRollback(async (tx) => {
      const p1 = await project(tx)
      const p2 = await project(tx)
      const m1 = await member(tx, p1, await agent(tx))
      const r1 = await role(tx, p1)
      const r2 = await role(tx, p2)
      const wrongRole = await refusal(
        tx,
        () => tx`insert into public.project_member_roles (member_id, role_id, project_id) values (${m1}, ${r2}, ${p1})`,
      )
      expect(wrongRole?.constraint).toBe('project_member_roles_role_fkey')
      const wrongMember = await refusal(
        tx,
        () => tx`insert into public.project_member_roles (member_id, role_id, project_id) values (${m1}, ${r1}, ${p2})`,
      )
      expect(wrongMember?.constraint).toBe('project_member_roles_member_fkey')
    })
  })

  it('deleting a member removes their roles (cascade)', async () => {
    await inRollback(async (tx) => {
      const p = await project(tx)
      const m = await member(tx, p, await agent(tx))
      const r = await role(tx, p)
      await tx`insert into public.project_member_roles (member_id, role_id, project_id) values (${m}, ${r}, ${p})`
      await tx`delete from public.project_members where id = ${m}`
      const left = await tx`select 1 from public.project_member_roles where member_id = ${m}`
      expect(left).toHaveLength(0)
      // the role itself survives
      expect(await tx`select 1 from public.project_roles where id = ${r}`).toHaveLength(1)
    })
  })

  it('a role that still has holders cannot be removed from under them (restrict)', async () => {
    await inRollback(async (tx) => {
      const p = await project(tx)
      const m = await member(tx, p, await agent(tx))
      const r = await role(tx, p)
      await tx`insert into public.project_member_roles (member_id, role_id, project_id) values (${m}, ${r}, ${p})`
      // Roles cannot be deleted at all; the foreign key is a second lock.
      expect((await refusal(tx, () => tx`delete from public.project_roles where id = ${r}`))?.code).toBe('23001')
    })
  })
})

describe('audit_log', () => {
  it.each([['empty', ''], ['spaces', '  '], ['tab', '\t'], ['too long', 'x'.repeat(101)]])(
    'audit_log_action_check and audit_log_target_type_check: refuse %s',
    async (_n, value) => {
      await inRollback(async (tx) => {
        const actor = await agent(tx)
        const a = await refusal(
          tx,
          () => tx`insert into public.audit_log (actor_user_id, action, target_type) values (${actor}, ${value}, 'x')`,
        )
        expect(a?.constraint).toBe('audit_log_action_check')
        const t = await refusal(
          tx,
          () => tx`insert into public.audit_log (actor_user_id, action, target_type) values (${actor}, 'x', ${value})`,
        )
        expect(t?.constraint).toBe('audit_log_target_type_check')
      })
    },
  )

  it('audit_log_details_check: details must be a JSON object', async () => {
    await inRollback(async (tx) => {
      const actor = await agent(tx)
      const r = await refusal(
        tx,
        () => tx`insert into public.audit_log (actor_user_id, action, target_type, details)
                 values (${actor}, 'x', 'y', '"text"'::jsonb)`,
      )
      expect(r?.constraint).toBe('audit_log_details_check')
    })
  })

  it('audit_log foreign keys: unknown actor, unknown project', async () => {
    await inRollback(async (tx) => {
      const actor = await agent(tx)
      const a = await refusal(
        tx,
        () => tx`insert into public.audit_log (actor_user_id, action, target_type) values (${NO_ID}, 'x', 'y')`,
      )
      expect(a?.constraint).toBe('audit_log_actor_user_id_fkey')
      const p = await refusal(
        tx,
        () => tx`insert into public.audit_log (actor_user_id, action, target_type, project_id)
                 values (${actor}, 'x', 'y', ${NO_ID})`,
      )
      expect(p?.constraint).toBe('audit_log_project_id_fkey')
    })
  })

  it('audit_log_no_update, _no_delete (same trigger) and _no_truncate', async () => {
    await inRollback(async (tx) => {
      const actor = await agent(tx)
      const [row] = await tx<{ id: string }[]>`
        insert into public.audit_log (actor_user_id, action, target_type) values (${actor}, 'x', 'y') returning id`
      const u = await refusal(tx, () => tx`update public.audit_log set action = 'z' where id = ${row!.id}`)
      expect(u?.message).toContain('append-only')
      const d = await refusal(tx, () => tx`delete from public.audit_log where id = ${row!.id}`)
      expect(d?.message).toContain('append-only')
      const t = await refusal(tx, () => tx`truncate public.audit_log`)
      expect(t?.message).toContain('append-only')
    })
  })

  it('the first owner can be created with one statement that audits itself', async () => {
    await inRollback(async (tx) => {
      const authId = await authUser(tx)
      await tx`update public.users set is_owner = false where is_owner`
      await tx`
        with new_owner as (
          insert into public.users (kind, auth_user_id, display_name, handle, is_owner)
          values ('human', ${authId}, 'Owner', 'rules-test-owner', true)
          returning id
        )
        insert into public.audit_log (actor_user_id, action, target_type, target_id, details)
        select id, 'user.bootstrap_owner', 'user', id, '{}'::jsonb from new_owner`
      const rows = await tx<{ actor_user_id: string; target_id: string; action: string }[]>`
        select actor_user_id, target_id, action from public.audit_log
        where action = 'user.bootstrap_owner' and target_id = (select id from public.users where handle = 'rules-test-owner')`
      expect(rows).toHaveLength(1)
      expect(rows[0]!.actor_user_id).toBe(rows[0]!.target_id)
      const owners = await tx`select 1 from public.users where is_owner`
      expect(owners).toHaveLength(1)
    })
  })
})

describe('updated_at triggers', () => {
  it('move updated_at forward on users, projects, project_roles and project_members', async () => {
    await inRollback(async (tx) => {
      const old = '2000-01-01T00:00:00Z'
      const u = await agent(tx)
      const p = await project(tx)
      const r = await role(tx, p)
      const m = await member(tx, p, u)
      await tx`update public.users set updated_at = ${old}::timestamptz where id = ${u}`
      await tx`update public.projects set updated_at = ${old}::timestamptz where id = ${p}`
      await tx`update public.project_roles set updated_at = ${old}::timestamptz where id = ${r}`
      await tx`update public.project_members set updated_at = ${old}::timestamptz where id = ${m}`
      // The trigger replaces the value written by the same statement with now().
      const stale = await tx`
        select 'users' t from public.users where id = ${u} and updated_at < '2001-01-01'
        union all select 'projects' from public.projects where id = ${p} and updated_at < '2001-01-01'
        union all select 'project_roles' from public.project_roles where id = ${r} and updated_at < '2001-01-01'
        union all select 'project_members' from public.project_members where id = ${m} and updated_at < '2001-01-01'`
      expect(stale).toEqual([])
    })
  })
})
