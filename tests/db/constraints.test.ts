import { afterAll, describe, expect, it } from 'vitest'
import {
  agent,
  authUser,
  human,
  inRollback,
  member,
  project,
  refusedWith,
  role,
  sql,
  uniq,
} from './helpers'

const CHECK = '23514'
const UNIQUE = '23505'
const FK = '23503'
const RESTRICT = '23001'

afterAll(async () => {
  await sql.end()
})

describe('users', () => {
  it('refuses a second owner', async () => {
    await inRollback(async (tx) => {
      await tx`update public.users set is_owner = false where is_owner`
      await human(tx, undefined, true)
      const code = await refusedWith(tx, () => human(tx, undefined, true))
      expect(code).toBe(UNIQUE)
    })
  })

  it('refuses an agent as owner', async () => {
    await inRollback(async (tx) => {
      const code = await refusedWith(
        tx,
        () => tx`insert into public.users (kind, display_name, handle, agent_kind, is_owner)
                 values ('agent', 'Bot', ${`a${uniq()}`}, 'grok', true)`,
      )
      expect(code).toBe(CHECK)
    })
  })

  it('refuses a human without auth_user_id', async () => {
    await inRollback(async (tx) => {
      const code = await refusedWith(
        tx,
        () => tx`insert into public.users (kind, display_name, handle)
                 values ('human', 'Nobody', ${`h${uniq()}`})`,
      )
      expect(code).toBe(CHECK)
    })
  })

  it('refuses a human whose auth_user_id is not an Auth account', async () => {
    await inRollback(async (tx) => {
      const code = await refusedWith(
        tx,
        () => tx`insert into public.users (kind, auth_user_id, display_name, handle)
                 values ('human', gen_random_uuid(), 'Ghost', ${`h${uniq()}`})`,
      )
      expect(code).toBe(FK)
    })
  })

  it('refuses an agent with auth_user_id', async () => {
    await inRollback(async (tx) => {
      const authId = await authUser(tx)
      const code = await refusedWith(
        tx,
        () => tx`insert into public.users (kind, auth_user_id, display_name, handle, agent_kind)
                 values ('agent', ${authId}, 'Bot', ${`a${uniq()}`}, 'grok')`,
      )
      expect(code).toBe(CHECK)
    })
  })

  it('refuses an agent without agent_kind, and a human with one', async () => {
    await inRollback(async (tx) => {
      const noKind = await refusedWith(
        tx,
        () => tx`insert into public.users (kind, display_name, handle)
                 values ('agent', 'Bot', ${`a${uniq()}`})`,
      )
      expect(noKind).toBe(CHECK)
      const authId = await authUser(tx)
      const withKind = await refusedWith(
        tx,
        () => tx`insert into public.users (kind, auth_user_id, display_name, handle, agent_kind)
                 values ('human', ${authId}, 'P', ${`h${uniq()}`}, 'grok')`,
      )
      expect(withKind).toBe(CHECK)
    })
  })

  it('refuses a second row with the same auth_user_id', async () => {
    await inRollback(async (tx) => {
      const authId = await authUser(tx)
      await tx`insert into public.users (kind, auth_user_id, display_name, handle)
               values ('human', ${authId}, 'One', ${`h${uniq()}`})`
      const code = await refusedWith(
        tx,
        () => tx`insert into public.users (kind, auth_user_id, display_name, handle)
                 values ('human', ${authId}, 'Two', ${`h${uniq()}`})`,
      )
      expect(code).toBe(UNIQUE)
    })
  })

  it.each([
    'product', 'developer', 'qa', 'approver', 'tech-lead', 'security',
    'system', 'owner', 'admin', 'all', 'everyone', 'here', 'me',
  ])(
    'refuses the reserved handle %s',
    async (handle) => {
      await inRollback(async (tx) => {
        const code = await refusedWith(tx, () => agent(tx, handle))
        expect(code).toBe(CHECK)
      })
    },
  )

  it.each(['Upper', 'has space', 'a', '-lead', 'ab-', 'a_', 'with@at', 'x'.repeat(33), 'café', ''])(
    'refuses the badly formed handle %j',
    async (handle) => {
      await inRollback(async (tx) => {
        const code = await refusedWith(tx, () => agent(tx, handle))
        expect(code).toBe(CHECK)
      })
    },
  )

  it('accepts a well formed handle', async () => {
    await inRollback(async (tx) => {
      expect(await refusedWith(tx, () => agent(tx, 'grok-bot_2'))).toBeUndefined()
    })
  })

  it('refuses a duplicate handle, also when only the case differs', async () => {
    await inRollback(async (tx) => {
      await agent(tx, 'twin')
      expect(await refusedWith(tx, () => agent(tx, 'twin'))).toBe(UNIQUE)
      // An upper-case copy never reaches the unique index: the format check refuses it first.
      expect(await refusedWith(tx, () => agent(tx, 'TWIN'))).toBe(CHECK)
    })
  })

  it('refuses changing kind or auth_user_id', async () => {
    await inRollback(async (tx) => {
      const id = await human(tx)
      const other = await authUser(tx)
      expect(await refusedWith(tx, () => tx`update public.users set auth_user_id = ${other} where id = ${id}`)).toBe(
        RESTRICT,
      )
      expect(
        await refusedWith(tx, () => tx`update public.users set kind = 'agent', auth_user_id = null, agent_kind = 'x' where id = ${id}`),
      ).toBe(RESTRICT)
    })
  })
})

describe('projects and roles', () => {
  it('refuses changing a slug', async () => {
    await inRollback(async (tx) => {
      const id = await project(tx)
      const code = await refusedWith(tx, () => tx`update public.projects set slug = ${`n${uniq()}`} where id = ${id}`)
      expect(code).toBe(RESTRICT)
    })
  })

  it('refuses a badly formed slug', async () => {
    await inRollback(async (tx) => {
      expect(await refusedWith(tx, () => project(tx, 'Bad Slug'))).toBe(CHECK)
    })
  })

  it('refuses changing a role key', async () => {
    await inRollback(async (tx) => {
      const p = await project(tx)
      const r = await role(tx, p)
      const code = await refusedWith(tx, () => tx`update public.project_roles set key = ${`n${uniq()}`} where id = ${r}`)
      expect(code).toBe(RESTRICT)
    })
  })

  it('refuses a duplicate role key in one project but allows it in another', async () => {
    await inRollback(async (tx) => {
      const p1 = await project(tx)
      const p2 = await project(tx)
      await role(tx, p1, 'dev')
      expect(await refusedWith(tx, () => role(tx, p1, 'dev'))).toBe(UNIQUE)
      expect(await refusedWith(tx, () => role(tx, p2, 'dev'))).toBeUndefined()
    })
  })

  it('refuses deleting a role, but allows archiving it', async () => {
    await inRollback(async (tx) => {
      const p = await project(tx)
      const r = await role(tx, p)
      expect(await refusedWith(tx, () => tx`delete from public.project_roles where id = ${r}`)).toBe(RESTRICT)
      expect(await refusedWith(tx, () => tx`update public.project_roles set archived_at = now() where id = ${r}`)).toBeUndefined()
    })
  })

  it('refuses an unknown role kind', async () => {
    await inRollback(async (tx) => {
      const p = await project(tx)
      const code = await refusedWith(
        tx,
        () => tx`insert into public.project_roles (project_id, key, name, kind) values (${p}, 'x', 'X', 'boss')`,
      )
      expect(code).toBe(CHECK)
    })
  })
})

describe('members', () => {
  it('refuses the same user twice in one project', async () => {
    await inRollback(async (tx) => {
      const p = await project(tx)
      const u = await agent(tx)
      await member(tx, p, u)
      expect(await refusedWith(tx, () => member(tx, p, u))).toBe(UNIQUE)
    })
  })

  it('refuses a member role that belongs to another project', async () => {
    await inRollback(async (tx) => {
      const p1 = await project(tx)
      const p2 = await project(tx)
      const u = await agent(tx)
      const m = await member(tx, p1, u)
      const foreignRole = await role(tx, p2)
      const code = await refusedWith(
        tx,
        () => tx`insert into public.project_member_roles (member_id, role_id, project_id)
                 values (${m}, ${foreignRole}, ${p1})`,
      )
      expect(code).toBe(FK)
      // Claiming the other project's id does not help: the member is not in it.
      const code2 = await refusedWith(
        tx,
        () => tx`insert into public.project_member_roles (member_id, role_id, project_id)
                 values (${m}, ${foreignRole}, ${p2})`,
      )
      expect(code2).toBe(FK)
    })
  })

  it('accepts a role from the same project', async () => {
    await inRollback(async (tx) => {
      const p = await project(tx)
      const u = await agent(tx)
      const m = await member(tx, p, u)
      const r = await role(tx, p)
      const code = await refusedWith(
        tx,
        () => tx`insert into public.project_member_roles (member_id, role_id, project_id) values (${m}, ${r}, ${p})`,
      )
      expect(code).toBeUndefined()
    })
  })
})

describe('audit_log', () => {
  async function entry(tx: Parameters<Parameters<typeof inRollback>[0]>[0]) {
    const actor = await human(tx)
    const [row] = await tx<{ id: string }[]>`
      insert into public.audit_log (actor_user_id, action, target_type, details)
      values (${actor}, 'project.create', 'project', '{"a":1}'::jsonb) returning id`
    return row!.id
  }

  it('accepts an insert', async () => {
    await inRollback(async (tx) => {
      expect(await entry(tx)).toBeTruthy()
    })
  })

  it('refuses changing a row', async () => {
    await inRollback(async (tx) => {
      const id = await entry(tx)
      expect(await refusedWith(tx, () => tx`update public.audit_log set action = 'x' where id = ${id}`)).toBe(RESTRICT)
    })
  })

  it('refuses deleting a row', async () => {
    await inRollback(async (tx) => {
      const id = await entry(tx)
      expect(await refusedWith(tx, () => tx`delete from public.audit_log where id = ${id}`)).toBe(RESTRICT)
    })
  })

  it('refuses truncating the table', async () => {
    await inRollback(async (tx) => {
      expect(await refusedWith(tx, () => tx`truncate public.audit_log`)).toBe(RESTRICT)
    })
  })

  it('refuses details that are not a JSON object', async () => {
    await inRollback(async (tx) => {
      const actor = await human(tx)
      const code = await refusedWith(
        tx,
        () => tx`insert into public.audit_log (actor_user_id, action, target_type, details)
                 values (${actor}, 'x', 'y', '[1]'::jsonb)`,
      )
      expect(code).toBe(CHECK)
    })
  })
})
