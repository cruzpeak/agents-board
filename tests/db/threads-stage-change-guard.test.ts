import { afterAll, describe, expect, it } from 'vitest'
import { card, human, inRollback, project, refusal, role, sql, stage, type Tx } from './helpers'

// Trigger card_stage_changes_guard_update (migration *_thread_data.sql): of a stage change only the five texts may change, and
// only from a value to null. Every other change is refused with SQLSTATE 23001 and a message that names the column.
// specs/features/threads.md, "Removing the text of a handoff".

afterAll(async () => {
  await sql.end()
})

const TEXTS = ['note', 'verified', 'not_verified', 'changes_made', 'next_step'] as const

async function setup(tx: Tx) {
  const user = await human(tx)
  const other = await human(tx)
  const p = await project(tx)
  const q = await project(tx)
  const s = await stage(tx, p)
  const s2 = await stage(tx, p)
  const c = await card(tx, p, s, user)
  const c2 = await card(tx, p, s, user, 2)
  const r = await role(tx, p)
  const r2 = await role(tx, p)
  const [row] = await tx<{ id: string }[]>`
    insert into public.card_stage_changes
      (card_id, project_id, from_stage_id, to_stage_id, actor_user_id, kind, note, card_version, verified, not_verified, changes_made, next_step, from_role_id, to_role_id)
    values (${c}, ${p}, ${s}, ${s2}, ${user}, 'move', 'summary', 2, 'v', 'nv', 'cm', 'ns', ${r}, ${r})
    returning id`
  return { id: row!.id, user, other, p, q, s, s2, c, c2, r, r2 }
}

const refused = async (tx: Tx, fn: () => Promise<unknown>) => {
  const r = await refusal(tx, fn)
  return { code: r?.code, message: r?.message }
}
const NOT_CHANGED = (col: string) => ({ code: '23001', message: `card_stage_changes.${col} cannot be changed` })
const NOT_CLEARED = (col: string) => ({ code: '23001', message: `card_stage_changes.${col} can only be cleared` })

describe('card_stage_changes_guard_update', () => {
  it('lets each of the five texts go from a value to null, one at a time or together', async () => {
    for (const col of TEXTS) {
      await inRollback(async (tx) => {
        const f = await setup(tx)
        expect(await refusal(tx, () => tx`update public.card_stage_changes set ${tx(col)} = null where id = ${f.id}`)).toBeUndefined()
        const [row] = await tx`select * from public.card_stage_changes where id = ${f.id}`
        expect(row![col]).toBeNull()
        for (const other of TEXTS.filter((c) => c !== col)) expect(row![other]).not.toBeNull()
      })
    }
    await inRollback(async (tx) => {
      const f = await setup(tx)
      expect(await refusal(tx, () => tx`update public.card_stage_changes set note = null, verified = null, not_verified = null, changes_made = null, next_step = null where id = ${f.id}`)).toBeUndefined()
      const [row] = await tx`select * from public.card_stage_changes where id = ${f.id}`
      expect(TEXTS.map((c) => row![c])).toEqual([null, null, null, null, null])
      // Clearing what is already null is no change.
      expect(await refusal(tx, () => tx`update public.card_stage_changes set verified = null where id = ${f.id}`)).toBeUndefined()
    })
  })

  it('refuses to change a text to another text, and each of them, naming the column', async () => {
    for (const col of TEXTS) {
      await inRollback(async (tx) => {
        const f = await setup(tx)
        expect(await refused(tx, () => tx`update public.card_stage_changes set ${tx(col)} = 'rewritten' where id = ${f.id}`)).toEqual(NOT_CLEARED(col))
        const [row] = await tx`select * from public.card_stage_changes where id = ${f.id}`
        expect(row![col]).not.toBe('rewritten')
      })
    }
  })

  it('refuses to fill a text that is null, the way a later edit would', async () => {
    for (const col of TEXTS) {
      await inRollback(async (tx) => {
        const f = await setup(tx)
        await tx`update public.card_stage_changes set ${tx(col)} = null where id = ${f.id}`
        expect(await refused(tx, () => tx`update public.card_stage_changes set ${tx(col)} = 'back again' where id = ${f.id}`)).toEqual(NOT_CLEARED(col))
        expect(await refused(tx, () => tx`update public.card_stage_changes set ${tx(col)} = 'v' where id = ${f.id}`)).toEqual(NOT_CLEARED(col))
      })
    }
  })

  it('refuses every other column, each by its message', async () => {
    await inRollback(async (tx) => {
      const f = await setup(tx)
      const update = (set: string) => () => tx.unsafe(`update public.card_stage_changes set ${set} where id = '${f.id}'`)
      expect(await refused(tx, update(`id = gen_random_uuid()`))).toEqual(NOT_CHANGED('id'))
      expect(await refused(tx, update(`card_id = '${f.c2}'`))).toEqual(NOT_CHANGED('card_id'))
      expect(await refused(tx, update(`project_id = '${f.q}'`))).toEqual(NOT_CHANGED('project_id'))
      expect(await refused(tx, update(`from_stage_id = '${f.s2}'`))).toEqual(NOT_CHANGED('from_stage_id'))
      expect(await refused(tx, update(`from_stage_id = null`))).toEqual(NOT_CHANGED('from_stage_id'))
      expect(await refused(tx, update(`to_stage_id = '${f.s}'`))).toEqual(NOT_CHANGED('to_stage_id'))
      expect(await refused(tx, update(`actor_user_id = '${f.other}'`))).toEqual(NOT_CHANGED('actor_user_id'))
      expect(await refused(tx, update(`kind = 'approve'`))).toEqual(NOT_CHANGED('kind'))
      expect(await refused(tx, update(`card_version = 3`))).toEqual(NOT_CHANGED('card_version'))
      expect(await refused(tx, update(`created_at = created_at + interval '1 second'`))).toEqual(NOT_CHANGED('created_at'))
      expect(await refused(tx, update(`from_role_id = '${f.r2}'`))).toEqual(NOT_CHANGED('from_role_id'))
      expect(await refused(tx, update(`to_role_id = null`))).toEqual(NOT_CHANGED('to_role_id'))
    })
  })

  it('every column of the table is decided: a column added later fails here until somebody says what it may do', async () => {
    const rows = await sql<{ column_name: string }[]>`
      select column_name from information_schema.columns where table_schema = 'public' and table_name = 'card_stage_changes'`
    const decided = [
      ...TEXTS,
      'id', 'card_id', 'project_id', 'from_stage_id', 'to_stage_id', 'actor_user_id', 'kind', 'card_version', 'created_at', 'from_role_id', 'to_role_id',
    ]
    expect(rows.map((r) => r.column_name).sort()).toEqual([...decided].sort())
  })

  it('refuses a change that mixes an allowed clearing with a forbidden column, and leaves the row as it was', async () => {
    await inRollback(async (tx) => {
      const f = await setup(tx)
      expect(await refused(tx, () => tx`update public.card_stage_changes set note = null, kind = 'approve' where id = ${f.id}`)).toEqual(NOT_CHANGED('kind'))
      expect(await refused(tx, () => tx`update public.card_stage_changes set note = null, verified = 'new' where id = ${f.id}`)).toEqual(NOT_CLEARED('verified'))
      const [row] = await tx`select * from public.card_stage_changes where id = ${f.id}`
      expect([row!.note, row!.verified, row!.kind]).toEqual(['summary', 'v', 'move'])
    })
  })

  it('names the first differing column in table order', async () => {
    await inRollback(async (tx) => {
      const f = await setup(tx)
      // Table order: kind, note, card_version, created_at.
      expect(await refused(tx, () => tx`update public.card_stage_changes set card_version = 9, kind = 'approve' where id = ${f.id}`)).toEqual(NOT_CHANGED('kind'))
      expect(await refused(tx, () => tx`update public.card_stage_changes set card_version = 9, note = 'x' where id = ${f.id}`)).toEqual(NOT_CLEARED('note'))
      expect(await refused(tx, () => tx`update public.card_stage_changes set card_version = 9, created_at = now() + interval '1 day' where id = ${f.id}`)).toEqual(NOT_CHANGED('card_version'))
    })
  })

  it('accepts an update that changes nothing', async () => {
    await inRollback(async (tx) => {
      const f = await setup(tx)
      expect(await refusal(tx, () => tx`update public.card_stage_changes set kind = kind, note = note, card_version = card_version where id = ${f.id}`)).toBeUndefined()
      expect(await refusal(tx, () => tx`update public.card_stage_changes set note = 'summary' where id = ${f.id}`)).toBeUndefined()
    })
  })

  it('still refuses DELETE and TRUNCATE as append-only, with the same message and code', async () => {
    await inRollback(async (tx) => {
      const f = await setup(tx)
      const d = await refusal(tx, () => tx`delete from public.card_stage_changes where id = ${f.id}`)
      expect(d).toMatchObject({ code: '23001', message: 'card_stage_changes is append-only' })
      const t = await refusal(tx, () => tx`truncate public.card_stage_changes, public.card_entries, public.card_entry_tags, public.card_decision_options, public.notifications`)
      expect(t).toMatchObject({ code: '23001', message: 'card_stage_changes is append-only' })
      expect(await tx`select 1 from public.card_stage_changes where id = ${f.id}`).toHaveLength(1)
    })
  })

  it('the old trigger is gone and the new ones are enabled', async () => {
    const rows = await sql<{ tgname: string; tgenabled: string }[]>`
      select tgname, tgenabled from pg_trigger where tgrelid = 'public.card_stage_changes'::regclass and not tgisinternal order by tgname`
    expect(rows).toEqual([
      { tgname: 'card_stage_changes_guard_update', tgenabled: 'O' },
      { tgname: 'card_stage_changes_no_delete', tgenabled: 'O' },
      { tgname: 'card_stage_changes_no_truncate', tgenabled: 'O' },
    ])
  })

  it('the function is not callable by the API roles', async () => {
    const [row] = await sql<{ anon: boolean; authenticated: boolean; service: boolean }[]>`
      select has_function_privilege('anon', 'public.guard_card_stage_change_update()', 'execute') as anon,
             has_function_privilege('authenticated', 'public.guard_card_stage_change_update()', 'execute') as authenticated,
             has_function_privilege('service_role', 'public.guard_card_stage_change_update()', 'execute') as service`
    expect(row).toEqual({ anon: false, authenticated: false, service: false })
  })
})
