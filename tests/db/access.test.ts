import { afterAll, describe, expect, it } from 'vitest'
import { inRollback, member, project, refusedWith, role, sql, human, agent } from './helpers'

const API_ROLES = ['anon', 'authenticated', 'service_role']

afterAll(async () => {
  await sql.end()
})

describe('API roles have no rights on public', () => {
  it('hold no privilege on any table', async () => {
    const rows = await sql`
      select r.rolname, c.relname, p.priv
      from pg_class c
      join pg_namespace n on n.oid = c.relnamespace
      cross join pg_roles r
      cross join unnest(array['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER']) as p(priv)
      where n.nspname = 'public' and c.relkind in ('r','p','v','m','f')
        and r.rolname = any(${API_ROLES})
        and has_table_privilege(r.oid, c.oid, p.priv)`
    expect(rows).toEqual([])
  })

  it('hold no privilege on any sequence', async () => {
    const rows = await sql`
      select r.rolname, c.relname, p.priv
      from pg_class c
      join pg_namespace n on n.oid = c.relnamespace
      cross join pg_roles r
      cross join unnest(array['USAGE','SELECT','UPDATE']) as p(priv)
      where n.nspname = 'public' and c.relkind = 'S'
        and r.rolname = any(${API_ROLES})
        and has_sequence_privilege(r.oid, c.oid, p.priv)`
    expect(rows).toEqual([])
  })

  it('cannot execute any function', async () => {
    const rows = await sql`
      select r.rolname, f.proname
      from pg_proc f
      join pg_namespace n on n.oid = f.pronamespace
      cross join pg_roles r
      where n.nspname = 'public' and r.rolname = any(${API_ROLES})
        and has_function_privilege(r.oid, f.oid, 'EXECUTE')`
    expect(rows).toEqual([])
  })

  it('get nothing on a new table, sequence or function', async () => {
    await inRollback(async (tx) => {
      await tx`create table public.zz_probe (id int generated always as identity primary key)`
      await tx`create sequence public.zz_probe_seq`
      await tx`create function public.zz_probe_fn() returns int language sql as 'select 1'`
      const tables = await tx`
        select r.rolname from pg_roles r
        where r.rolname = any(${API_ROLES})
          and (has_table_privilege(r.oid, 'public.zz_probe', 'SELECT')
            or has_table_privilege(r.oid, 'public.zz_probe', 'INSERT')
            or has_table_privilege(r.oid, 'public.zz_probe', 'UPDATE')
            or has_table_privilege(r.oid, 'public.zz_probe', 'DELETE'))`
      const seqs = await tx`
        select r.rolname from pg_roles r
        where r.rolname = any(${API_ROLES})
          and (has_sequence_privilege(r.oid, 'public.zz_probe_seq', 'USAGE')
            or has_sequence_privilege(r.oid, 'public.zz_probe_seq', 'SELECT')
            or has_sequence_privilege(r.oid, 'public.zz_probe_seq', 'UPDATE'))`
      const fns = await tx`
        select r.rolname from pg_roles r
        where r.rolname = any(${API_ROLES})
          and has_function_privilege(r.oid, 'public.zz_probe_fn()', 'EXECUTE')`
      expect({ tables, seqs, fns }).toEqual({ tables: [], seqs: [], fns: [] })
    })
  })

  it('are refused when they actually try to read', async () => {
    for (const roleName of ['anon', 'authenticated']) {
      await inRollback(async (tx) => {
        await tx.unsafe(`set local role ${roleName}`)
        const code = await refusedWith(tx, () => tx`select * from public.users`)
        expect(code).toBe('42501')
      })
    }
  })
})

describe('ownership', () => {
  it('every table, sequence and function in public is owned by postgres', async () => {
    const tables = await sql`
      select c.relname, pg_get_userbyid(c.relowner) as owner
      from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public' and c.relkind in ('r','p','v','m','f','S')
        and pg_get_userbyid(c.relowner) <> 'postgres'`
    const functions = await sql`
      select p.proname, pg_get_userbyid(p.proowner) as owner
      from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'public' and pg_get_userbyid(p.proowner) <> 'postgres'`
    expect({ tables, functions }).toEqual({ tables: [], functions: [] })
  })
})

describe('row-level security', () => {
  it('is enabled on every table in public, with no policies', async () => {
    const off = await sql`
      select c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public' and c.relkind in ('r','p') and not c.relrowsecurity`
    expect(off).toEqual([])
    const policies = await sql`select tablename, policyname from pg_policies where schemaname = 'public'`
    expect(policies).toEqual([])
  })

  it('is not forced, so the table owner keeps working', async () => {
    const forced = await sql`
      select c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public' and c.relkind in ('r','p') and c.relforcerowsecurity`
    expect(forced).toEqual([])
  })
})

describe("the app's connection", () => {
  it('can still read and write', async () => {
    await inRollback(async (tx) => {
      const user = await human(tx)
      const bot = await agent(tx)
      const proj = await project(tx)
      const r = await role(tx, proj)
      const m = await member(tx, proj, user)
      await tx`insert into public.project_member_roles (member_id, role_id, project_id) values (${m}, ${r}, ${proj})`
      await tx`update public.projects set name = 'Renamed' where id = ${proj}`
      const rows = await tx`select name from public.projects where id = ${proj}`
      expect(rows[0]?.name).toBe('Renamed')
      const users = await tx`select id from public.users where id in (${user}, ${bot})`
      expect(users).toHaveLength(2)
    })
  })
})
