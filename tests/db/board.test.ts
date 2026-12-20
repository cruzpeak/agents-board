import { afterAll, describe, expect, it } from 'vitest'
import { agent, card, inRollback, project, refusal, sql, stage, uniq, type Tx } from './helpers'

// Tables, constraints and triggers of the board (supabase/migrations/*_board.sql).
// Each test names the rule that must refuse, and also shows a row it accepts.

afterAll(async () => {
  await sql.end()
})

const NO_ID = '00000000-0000-4000-8000-000000000000'
const NEW_TABLES = ['project_stages', 'cards', 'card_acceptance_criteria', 'card_stage_changes']

async function fixture(tx: Tx) {
  const user = await agent(tx)
  const p = await project(tx)
  const s = await stage(tx, p)
  const c = await card(tx, p, s, user)
  return { user, p, s, c }
}

describe('access on the new tables', () => {
  it('the tables exist, are owned by postgres, have RLS on, no policies, and no rights for the API roles', async () => {
    const rows = await sql<{ relname: string; owner: string; rls: boolean; forced: boolean }[]>`
      select c.relname, pg_get_userbyid(c.relowner) as owner, c.relrowsecurity as rls, c.relforcerowsecurity as forced
      from pg_class c where c.relnamespace = 'public'::regnamespace and c.relname = any(${NEW_TABLES}) order by c.relname`
    expect(rows.map((r) => r.relname)).toEqual([...NEW_TABLES].sort())
    for (const r of rows) expect(r).toMatchObject({ owner: 'postgres', rls: true, forced: false })
    expect(await sql`select 1 from pg_policies where schemaname = 'public' and tablename = any(${NEW_TABLES})`).toEqual([])
    const grants = await sql`
      select r.rolname, c.relname, p.priv
      from pg_class c cross join pg_roles r
      cross join unnest(array['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER']) as p(priv)
      where c.relnamespace = 'public'::regnamespace and c.relname = any(${NEW_TABLES})
        and r.rolname in ('anon','authenticated','service_role')
        and has_table_privilege(r.oid, c.oid, p.priv)`
    expect(grants).toEqual([])
  })

  it('the new helper function is owned by postgres and cannot be executed by the API roles', async () => {
    const fn = await sql`select 1 from pg_proc where pronamespace = 'public'::regnamespace and proname = 'reject_history_change'`
    expect(fn).toHaveLength(1)
    const rows = await sql`
      select r.rolname from pg_proc f cross join pg_roles r
      where f.pronamespace = 'public'::regnamespace and f.proname = 'reject_history_change'
        and (pg_get_userbyid(f.proowner) <> 'postgres'
          or (r.rolname in ('anon','authenticated','service_role') and has_function_privilege(r.oid, f.oid, 'EXECUTE')))`
    expect(rows).toEqual([])
  })

  it('the API roles are refused when they try to read a new table', async () => {
    for (const table of NEW_TABLES) {
      await inRollback(async (tx) => {
        await tx.unsafe('set local role anon')
        expect((await refusal(tx, () => tx.unsafe(`select * from public.${table}`)))?.code).toBe('42501')
      })
    }
  })
})

describe('trigger names', () => {
  it('every trigger of the board exists under its name', async () => {
    const rows = await sql<{ tgname: string }[]>`
      select t.tgname from pg_trigger t join pg_class c on c.oid = t.tgrelid
      where c.relnamespace = 'public'::regnamespace and c.relname = any(${NEW_TABLES}) and not t.tgisinternal order by t.tgname`
    expect(rows.map((r) => r.tgname)).toEqual([
      'card_acceptance_criteria_immutable',
      'card_acceptance_criteria_set_updated_at',
      'card_stage_changes_guard_update',
      'card_stage_changes_no_delete',
      'card_stage_changes_no_truncate',
      'cards_immutable',
      'cards_no_delete',
      'cards_set_updated_at',
      'cards_version_no_decrease',
      'project_stages_key_immutable',
      'project_stages_no_delete',
      'project_stages_set_updated_at',
    ])
  })
})

describe('projects.last_card_number', () => {
  it('defaults to 0; projects_last_card_number_check refuses a negative one', async () => {
    await inRollback(async (tx) => {
      const p = await project(tx)
      const [row] = await tx`select last_card_number from public.projects where id = ${p}`
      expect(row!.last_card_number).toBe(0)
      expect((await refusal(tx, () => tx`update public.projects set last_card_number = -1 where id = ${p}`))?.constraint).toBe(
        'projects_last_card_number_check',
      )
      await tx`update public.projects set last_card_number = 5 where id = ${p}`
    })
  })
})

describe('project_stages', () => {
  const insert = (tx: Tx, p: string, key: string, name = 'Name', position = 0, wip: number | null = null) =>
    tx`insert into public.project_stages (project_id, key, name, position, wip_limit)
       values (${p}, ${key}, ${name}, ${position}, ${wip})`

  it('project_stages_key_check', async () => {
    await inRollback(async (tx) => {
      const p = await project(tx)
      for (const bad of ['Upper', 'has space', '-a', 'a-', 'a--b', '', 'x'.repeat(41)]) {
        expect((await refusal(tx, () => insert(tx, p, bad)))?.constraint).toBe('project_stages_key_check')
      }
      await insert(tx, p, 'x'.repeat(40))
      await insert(tx, p, 'qa-on-pre')
    })
  })

  it.each([['empty', ''], ['blank', ' \t'], ['too long', 'x'.repeat(101)]])('project_stages_name_check: refuses %s', async (_n, name) => {
    await inRollback(async (tx) => {
      const p = await project(tx)
      expect((await refusal(tx, () => insert(tx, p, 'k', name)))?.constraint).toBe('project_stages_name_check')
      await insert(tx, p, 'k', 'x'.repeat(100))
    })
  })

  it('project_stages_position_check and project_stages_wip_limit_check', async () => {
    await inRollback(async (tx) => {
      const p = await project(tx)
      expect((await refusal(tx, () => insert(tx, p, 'a', 'A', -1)))?.constraint).toBe('project_stages_position_check')
      expect((await refusal(tx, () => insert(tx, p, 'b', 'B', 0, 0)))?.constraint).toBe('project_stages_wip_limit_check')
      expect((await refusal(tx, () => insert(tx, p, 'c', 'C', 0, -2)))?.constraint).toBe('project_stages_wip_limit_check')
      await insert(tx, p, 'd', 'D', 0, 1)
      await insert(tx, p, 'e', 'E', 0, null)
    })
  })

  it('project_stages_project_key_key: a duplicate key in one project, the same key in two projects is fine', async () => {
    await inRollback(async (tx) => {
      const p1 = await project(tx)
      const p2 = await project(tx)
      await insert(tx, p1, 'done')
      expect((await refusal(tx, () => insert(tx, p1, 'done')))?.constraint).toBe('project_stages_project_key_key')
      await insert(tx, p2, 'done')
    })
  })

  it('project_stages_project_id_fkey: an unknown project', async () => {
    await inRollback(async (tx) => {
      expect((await refusal(tx, () => insert(tx, NO_ID, 'k')))?.constraint).toBe('project_stages_project_id_fkey')
    })
  })

  it('project_stages_key_immutable: neither key nor project_id changes, name and wip_limit do', async () => {
    await inRollback(async (tx) => {
      const p = await project(tx)
      const p2 = await project(tx)
      const s = await stage(tx, p)
      const a = await refusal(tx, () => tx`update public.project_stages set key = ${`n${uniq()}`} where id = ${s}`)
      expect(a?.code).toBe('23001')
      expect(a?.message).toContain('key cannot be changed')
      const b = await refusal(tx, () => tx`update public.project_stages set project_id = ${p2} where id = ${s}`)
      expect(b?.code).toBe('23001')
      await tx`update public.project_stages set name = 'Renamed', wip_limit = 2, archived_at = now() where id = ${s}`
    })
  })

  it('project_stages_no_delete: stages are archived, never deleted', async () => {
    await inRollback(async (tx) => {
      const p = await project(tx)
      const s = await stage(tx, p)
      const d = await refusal(tx, () => tx`delete from public.project_stages where id = ${s}`)
      expect(d?.code).toBe('23001')
      expect(d?.message).toContain('archive the stage instead')
    })
  })

  it('project_stages_set_updated_at moves updated_at forward', async () => {
    await inRollback(async (tx) => {
      const p = await project(tx)
      const s = await stage(tx, p)
      await tx`update public.project_stages set updated_at = '2000-01-01'::timestamptz where id = ${s}`
      expect(await tx`select 1 from public.project_stages where id = ${s} and updated_at < '2001-01-01'`).toEqual([])
    })
  })
})

describe('cards', () => {
  type F = { p: string; s: string; user: string }
  let n = 1000
  async function ins(tx: Tx, f: F, cols: Record<string, unknown> = {}) {
    const row = { project_id: f.p, number: ++n, title: 'T', type: 'feature', stage_id: f.s, created_by_user_id: f.user, ...cols }
    return tx`insert into public.cards ${tx(row as unknown as Record<string, never>)}`
  }
  const bad = (tx: Tx, f: F, cols: Record<string, unknown>) => refusal(tx, () => ins(tx, f, cols))

  it('accepts a card with only the required columns and gives it the defaults', async () => {
    await inRollback(async (tx) => {
      const { c } = await fixture(tx)
      const [row] = await tx`select * from public.cards where id = ${c}`
      expect(row).toMatchObject({
        priority: null, problem: '', technical_approach: '', test_plan: '', qa_plan: '', release_notes: '', design_notes: '',
        touches_ui: false, security_relevant: false, position: 0, version: 1, last_criterion_number: 0,
        blocked_reason: null, approved_by_user_id: null, archived_at: null,
      })
    })
  })

  it('cards_number_check, cards_title_check, cards_type_check, cards_priority_check, cards_position_check, cards_version_check, cards_last_criterion_number_check', async () => {
    await inRollback(async (tx) => {
      const f = await fixture(tx)
      const cases: [string, Record<string, unknown>][] = [
        ['cards_number_check', { number: 0 }],
        ['cards_title_check', { title: '' }],
        ['cards_title_check', { title: '  \t' }],
        ['cards_title_check', { title: 'x'.repeat(201) }],
        ['cards_type_check', { type: 'epic' }],
        ['cards_priority_check', { priority: 'urgent' }],
        ['cards_position_check', { position: -1 }],
        ['cards_version_check', { version: 0 }],
        ['cards_last_criterion_number_check', { last_criterion_number: -1 }],
      ]
      for (const [name, cols] of cases) expect((await bad(tx, f, cols))?.constraint).toBe(name)
      for (const type of ['feature', 'bug', 'chore', 'content']) await ins(tx, f, { type })
      for (const priority of [null, 'high', 'medium', 'low']) await ins(tx, f, { priority })
      await ins(tx, f, { title: 'x'.repeat(200) })
    })
  })

  it.each(['problem', 'technical_approach', 'test_plan', 'qa_plan', 'release_notes', 'design_notes'])(
    'cards_%s_check: at most 10000 characters',
    async (col) => {
      await inRollback(async (tx) => {
        const f = await fixture(tx)
        expect((await bad(tx, f, { [col]: 'x'.repeat(10001) }))?.constraint).toBe(`cards_${col}_check`)
        await ins(tx, f, { [col]: 'x'.repeat(10000) })
      })
    },
  )

  it('cards_blocked_reason_check and cards_blocked_check', async () => {
    await inRollback(async (tx) => {
      const f = await fixture(tx)
      const now = new Date().toISOString()
      expect((await bad(tx, f, { blocked_reason: '', blocked_at: now }))?.constraint).toBe('cards_blocked_reason_check')
      expect((await bad(tx, f, { blocked_reason: '  ', blocked_at: now }))?.constraint).toBe('cards_blocked_reason_check')
      expect((await bad(tx, f, { blocked_reason: 'x'.repeat(2001), blocked_at: now }))?.constraint).toBe('cards_blocked_reason_check')
      expect((await bad(tx, f, { blocked_reason: 'waiting' }))?.constraint).toBe('cards_blocked_check')
      expect((await bad(tx, f, { blocked_at: now }))?.constraint).toBe('cards_blocked_check')
      await ins(tx, f, { blocked_reason: 'x'.repeat(2000), blocked_at: now })
    })
  })

  it('cards_branch_check, cards_pr_url_check, cards_staging_url_check, cards_commit_sha_check', async () => {
    await inRollback(async (tx) => {
      const f = await fixture(tx)
      expect((await bad(tx, f, { branch: '' }))?.constraint).toBe('cards_branch_check')
      expect((await bad(tx, f, { branch: 'x'.repeat(256) }))?.constraint).toBe('cards_branch_check')
      for (const url of ['ftp://x.test/a', 'javascript:alert(1)', 'https://', 'https://a b.test', 'x.test', `https://x.test/${'a'.repeat(2000)}`]) {
        expect((await bad(tx, f, { pr_url: url }))?.constraint).toBe('cards_pr_url_check')
        expect((await bad(tx, f, { staging_url: url }))?.constraint).toBe('cards_staging_url_check')
      }
      for (const sha of ['abc123', 'a'.repeat(41), 'ABCDEF1', 'xyzxyzx', '']) {
        expect((await bad(tx, f, { commit_sha: sha }))?.constraint).toBe('cards_commit_sha_check')
      }
      await ins(tx, f, {
        branch: 'x'.repeat(255),
        pr_url: 'https://github.com/a/b/pull/1',
        staging_url: 'http://localhost:3000/x',
        commit_sha: 'abcdef1',
      })
      await ins(tx, f, { commit_sha: 'a'.repeat(40) })
    })
  })

  it('cards_approval_check: the approval columns are all null or all set', async () => {
    await inRollback(async (tx) => {
      const f = await fixture(tx)
      const now = new Date().toISOString()
      const by = { approved_by_user_id: f.user }
      const halves = [by, { approved_at: now }, { approved_version: 1 }, { ...by, approved_at: now }, { ...by, approved_version: 1 }, { approved_at: now, approved_version: 1 }]
      for (const cols of halves) expect((await bad(tx, f, cols))?.constraint).toBe('cards_approval_check')
      await ins(tx, f, { ...by, approved_at: now, approved_version: 1 })
      const r = await refusal(tx, () => tx`update public.cards set approved_at = now() where id = ${f.c}`)
      expect(r?.constraint).toBe('cards_approval_check')
    })
  })

  it('cards_approved_version_check: null, or between 1 and the card version', async () => {
    await inRollback(async (tx) => {
      const f = await fixture(tx)
      const full = { approved_by_user_id: f.user, approved_at: new Date().toISOString() }
      for (const [approved, version] of [[0, 1], [2, 1], [-1, 3]]) {
        expect((await bad(tx, f, { ...full, approved_version: approved, version }))?.constraint).toBe('cards_approved_version_check')
      }
      await ins(tx, f, { ...full, approved_version: 1, version: 1 })
      await ins(tx, f, { ...full, approved_version: 2, version: 5 })
      const r = await refusal(tx, () => tx`update public.cards set approved_by_user_id = ${f.user}, approved_at = now(), approved_version = 9 where id = ${f.c}`)
      expect(r?.constraint).toBe('cards_approved_version_check')
    })
  })

  it('cards_stage_fkey: a stage of another project is refused', async () => {
    await inRollback(async (tx) => {
      const f = await fixture(tx)
      const other = await project(tx)
      const foreignStage = await stage(tx, other)
      expect((await bad(tx, f, { stage_id: foreignStage }))?.constraint).toBe('cards_stage_fkey')
      const r = await refusal(tx, () => tx`update public.cards set stage_id = ${foreignStage} where id = ${f.c}`)
      expect(r?.constraint).toBe('cards_stage_fkey')
      const second = await stage(tx, f.p)
      await tx`update public.cards set stage_id = ${second} where id = ${f.c}`
    })
  })

  it('other foreign keys: unknown project, creator and approver', async () => {
    await inRollback(async (tx) => {
      const f = await fixture(tx)
      expect((await bad(tx, f, { project_id: NO_ID }))?.constraint).toBe('cards_project_id_fkey')
      expect((await bad(tx, f, { created_by_user_id: NO_ID }))?.constraint).toBe('cards_created_by_user_id_fkey')
      const approved = { approved_by_user_id: NO_ID, approved_at: new Date().toISOString(), approved_version: 1 }
      expect((await bad(tx, f, approved))?.constraint).toBe('cards_approved_by_user_id_fkey')
    })
  })

  it('cards_project_number_key: a duplicate number in one project is refused, the same number in two projects is fine', async () => {
    await inRollback(async (tx) => {
      const f = await fixture(tx)
      expect((await bad(tx, f, { number: 1 }))?.constraint).toBe('cards_project_number_key')
      const other = await project(tx)
      const s2 = await stage(tx, other)
      await card(tx, other, s2, f.user, 1)
      await ins(tx, f, { number: 2 })
    })
  })

  it('cards_immutable: neither number, project_id nor created_by_user_id changes; the title does', async () => {
    await inRollback(async (tx) => {
      const f = await fixture(tx)
      const other = await project(tx)
      const a = await refusal(tx, () => tx`update public.cards set number = 9 where id = ${f.c}`)
      expect(a?.code).toBe('23001')
      expect(a?.message).toContain('number cannot be changed')
      const b = await refusal(tx, () => tx`update public.cards set project_id = ${other} where id = ${f.c}`)
      expect(b?.code).toBe('23001')
      const other2 = await agent(tx)
      const c = await refusal(tx, () => tx`update public.cards set created_by_user_id = ${other2} where id = ${f.c}`)
      expect(c?.code).toBe('23001')
      expect(c?.message).toContain('created_by_user_id cannot be changed')
      await tx`update public.cards set title = 'New', version = 2, updated_at = '2000-01-01'::timestamptz where id = ${f.c}`
      expect(await tx`select 1 from public.cards where id = ${f.c} and updated_at < '2001-01-01'`).toEqual([])
    })
  })

  it('cards_version_no_decrease: the version never goes down', async () => {
    await inRollback(async (tx) => {
      const f = await fixture(tx)
      await tx`update public.cards set version = 5 where id = ${f.c}`
      const r = await refusal(tx, () => tx`update public.cards set version = 3 where id = ${f.c}`)
      expect(r?.code).toBe('23001')
      expect(r?.message).toContain('cards.version cannot go down')
      await tx`update public.cards set version = 5 where id = ${f.c}`
      await tx`update public.cards set version = 6 where id = ${f.c}`
    })
  })

  it('cards_no_delete: cards are archived, never deleted', async () => {
    await inRollback(async (tx) => {
      const f = await fixture(tx)
      const d = await refusal(tx, () => tx`delete from public.cards where id = ${f.c}`)
      expect(d?.code).toBe('23001')
      expect(d?.message).toContain('archive the card instead')
    })
  })

  it('cards_stage_position_idx serves the cards of a project by stage and position', async () => {
    const rows = await sql`select indexdef from pg_indexes where schemaname = 'public' and indexname = 'cards_stage_position_idx'`
    expect(rows[0]!.indexdef).toContain('(project_id, stage_id, "position")')
  })
})

describe('card_acceptance_criteria', () => {
  const insert = (tx: Tx, cardId: string, number: number, text = 'It works', position = 0) =>
    tx`insert into public.card_acceptance_criteria (card_id, number, text, position) values (${cardId}, ${number}, ${text}, ${position})`

  it('card_acceptance_criteria_number_check, _text_check, _position_check', async () => {
    await inRollback(async (tx) => {
      const { c } = await fixture(tx)
      expect((await refusal(tx, () => insert(tx, c, 0)))?.constraint).toBe('card_acceptance_criteria_number_check')
      for (const t of ['', '  ', 'x'.repeat(2001)]) {
        expect((await refusal(tx, () => insert(tx, c, 1, t)))?.constraint).toBe('card_acceptance_criteria_text_check')
      }
      expect((await refusal(tx, () => insert(tx, c, 1, 'ok', -1)))?.constraint).toBe('card_acceptance_criteria_position_check')
      await insert(tx, c, 1, 'x'.repeat(2000))
    })
  })

  it('card_acceptance_criteria_card_number_key: unique per card, the same number on two cards is fine', async () => {
    await inRollback(async (tx) => {
      const f = await fixture(tx)
      const c2 = await card(tx, f.p, f.s, f.user, 2)
      await insert(tx, f.c, 1)
      expect((await refusal(tx, () => insert(tx, f.c, 1)))?.constraint).toBe('card_acceptance_criteria_card_number_key')
      await insert(tx, c2, 1)
    })
  })

  it('card_acceptance_criteria_card_id_fkey: an unknown card', async () => {
    await inRollback(async (tx) => {
      expect((await refusal(tx, () => insert(tx, NO_ID, 1)))?.constraint).toBe('card_acceptance_criteria_card_id_fkey')
    })
  })

  it('card_acceptance_criteria_immutable: card_id and number stay, text changes; rows can be deleted', async () => {
    await inRollback(async (tx) => {
      const f = await fixture(tx)
      const c2 = await card(tx, f.p, f.s, f.user, 2)
      await insert(tx, f.c, 1)
      const a = await refusal(tx, () => tx`update public.card_acceptance_criteria set number = 2 where card_id = ${f.c}`)
      expect(a?.code).toBe('23001')
      const b = await refusal(tx, () => tx`update public.card_acceptance_criteria set card_id = ${c2} where card_id = ${f.c}`)
      expect(b?.code).toBe('23001')
      await tx`update public.card_acceptance_criteria set text = 'Changed', position = 3, updated_at = '2000-01-01'::timestamptz where card_id = ${f.c}`
      expect(await tx`select 1 from public.card_acceptance_criteria where card_id = ${f.c} and updated_at < '2001-01-01'`).toEqual([])
      await tx`delete from public.card_acceptance_criteria where card_id = ${f.c}`
      expect(await tx`select 1 from public.card_acceptance_criteria where card_id = ${f.c}`).toEqual([])
    })
  })
})

describe('card_stage_changes', () => {
  type Change = { p: string; card: string; from: string | null; to: string; actor: string }
  const insert = (tx: Tx, c: Change, kind = c.from === null ? 'create' : 'move', extra: { note?: string; version?: number } = {}) =>
    tx`insert into public.card_stage_changes (project_id, card_id, from_stage_id, to_stage_id, actor_user_id, kind, note, card_version)
       values (${c.p}, ${c.card}, ${c.from}, ${c.to}, ${c.actor}, ${kind}, ${extra.note ?? null}, ${extra.version ?? 1})`

  async function setup(tx: Tx) {
    const f = await fixture(tx)
    const s2 = await stage(tx, f.p)
    const base: Change = { p: f.p, card: f.c, from: f.s, to: s2, actor: f.user }
    return { ...f, s2, base }
  }

  it('accepts a creation record (no from stage) and each kind of move', async () => {
    await inRollback(async (tx) => {
      const f = await setup(tx)
      await insert(tx, { ...f.base, from: null, to: f.s })
      await insert(tx, f.base)
      for (const kind of ['approve', 'send_back', 'edit_return']) await insert(tx, f.base, kind)
    })
  })

  it('card_stage_changes_kind_check, _from_stage_check, _note_check, _card_version_check', async () => {
    await inRollback(async (tx) => {
      const f = await setup(tx)
      expect((await refusal(tx, () => insert(tx, f.base, 'jump')))?.constraint).toBe('card_stage_changes_kind_check')
      expect((await refusal(tx, () => insert(tx, { ...f.base, from: null }, 'move')))?.constraint).toBe('card_stage_changes_from_stage_check')
      expect((await refusal(tx, () => insert(tx, f.base, 'create')))?.constraint).toBe('card_stage_changes_from_stage_check')
      expect((await refusal(tx, () => insert(tx, f.base, 'move', { note: 'x'.repeat(2001) })))?.constraint).toBe('card_stage_changes_note_check')
      expect((await refusal(tx, () => insert(tx, f.base, 'move', { version: 0 })))?.constraint).toBe('card_stage_changes_card_version_check')
      await insert(tx, f.base, 'move', { note: 'x'.repeat(2000) })
    })
  })

  it('the stages and the card must belong to the same project (_from_stage_fkey, _to_stage_fkey, _card_fkey)', async () => {
    await inRollback(async (tx) => {
      const f = await setup(tx)
      const other = await project(tx)
      const foreign = await stage(tx, other)
      const otherCard = await card(tx, other, foreign, f.user, 1)
      expect((await refusal(tx, () => insert(tx, { ...f.base, to: foreign })))?.constraint).toBe('card_stage_changes_to_stage_fkey')
      expect((await refusal(tx, () => insert(tx, { ...f.base, from: foreign })))?.constraint).toBe('card_stage_changes_from_stage_fkey')
      expect((await refusal(tx, () => insert(tx, { ...f.base, card: otherCard })))?.constraint).toBe('card_stage_changes_card_fkey')
      expect((await refusal(tx, () => insert(tx, { ...f.base, p: other })))?.constraint).toBe('card_stage_changes_card_fkey')
      expect((await refusal(tx, () => insert(tx, { ...f.base, actor: NO_ID })))?.constraint).toBe('card_stage_changes_actor_user_id_fkey')
    })
  })

  it('card_stage_changes_guard_update (threads-data.test.ts has every column), card_stage_changes_no_delete and card_stage_changes_no_truncate', async () => {
    await inRollback(async (tx) => {
      const f = await setup(tx)
      await insert(tx, f.base)
      const u = await refusal(tx, () => tx`update public.card_stage_changes set note = 'x' where card_id = ${f.c}`)
      expect(u?.code).toBe('23001')
      expect(u?.message).toBe('card_stage_changes.note can only be cleared')
      const d = await refusal(tx, () => tx`delete from public.card_stage_changes where card_id = ${f.c}`)
      expect(d?.code).toBe('23001')
      expect(d?.message).toContain('append-only')
      // card_entries now points at card_stage_changes, so Postgres refuses a TRUNCATE of the table alone
      // (0A000) before any trigger runs; naming every table that points at it reaches the trigger.
      expect((await refusal(tx, () => tx`truncate public.card_stage_changes`))?.code).toBe('0A000')
      const t = await refusal(tx, () => tx`truncate public.card_stage_changes, public.card_entries, public.card_entry_tags, public.card_decision_options, public.notifications`)
      expect(t?.code).toBe('23001')
      expect(t?.message).toContain('append-only')
      expect(await tx`select 1 from public.card_stage_changes where card_id = ${f.c}`).toHaveLength(1)
    })
  })
})
