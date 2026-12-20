import { afterAll, describe, expect, it } from 'vitest'
import { DECISION_CONTEXT_MAX, OPTION_LABEL_MAX, OPTION_TRADE_OFF_MAX } from '@/lib/cards/limits'
import { agent, card, human, inRollback, project, refusal, role, sql, stage, type Tx } from './helpers'

// Every constraint and trigger of the Decisions migration (supabase/migrations/*_decisions.sql), by name: each test breaks only
// that one rule. The limits of lib/cards/limits.ts are checked on both sides against their database check. Deferred triggers
// fire at commit, which these tests never reach, so a test that wants one calls `set constraints all immediate`.

const CHECK = '23514'
const UNIQUE = '23505'
const FK = '23503'
const RESTRICT = '23001'

afterAll(async () => {
  await sql.end()
})

type World = { user: string; other: string; project: string; otherProject: string; role: string; card: string }

async function world(tx: Tx): Promise<World> {
  const user = await human(tx)
  const other = await agent(tx)
  const p = await project(tx)
  const q = await project(tx)
  const s = await stage(tx, p)
  const c = await card(tx, p, s, user)
  return { user, other, project: p, otherProject: q, role: await role(tx, p), card: c }
}

type Row = Record<string, unknown>
let entryNumber = 0

async function entry(tx: Tx, w: World, over: Row = {}): Promise<{ id: string }> {
  const row: Row = { project_id: w.project, card_id: w.card, number: ++entryNumber, kind: 'comment', author_user_id: w.user, body: 'text', ...over }
  const [r] = await tx<{ id: string }[]>`insert into public.card_entries ${tx(row as never, Object.keys(row) as never)} returning id`
  return r!
}

/** A valid Decision entry, no options yet. */
const decision = (tx: Tx, w: World, over: Row = {}) => entry(tx, w, { kind: 'decision', body: 'Which way?', addressed_role_id: w.role, ...over })

async function option(tx: Tx, w: World, entryId: string, position: number, over: Row = {}): Promise<{ id: string }> {
  const row: Row = { project_id: w.project, card_id: w.card, entry_id: entryId, position, label: `Option ${position}`, trade_off: `Trade-off ${position}`, recommended: false, ...over }
  const [r] = await tx<{ id: string }[]>`insert into public.card_decision_options ${tx(row as never, Object.keys(row) as never)} returning id`
  return r!
}

/** A valid Decision with `n` options, the first one recommended. */
async function full(tx: Tx, w: World, n = 2, over: Row = {}) {
  const d = await decision(tx, w, over)
  const options: string[] = []
  for (let i = 1; i <= n; i++) options.push((await option(tx, w, d.id, i, { recommended: i === 1 })).id)
  return { id: d.id, options }
}

async function expectRefused(tx: Tx, name: string, code: string, fn: () => Promise<unknown>) {
  const r = await refusal(tx, fn)
  expect(r?.constraint).toBe(name)
  expect(r?.code).toBe(code)
}

const close = (tx: Tx, w: World, id: string, how: string, optionId: string | null = null) =>
  tx`update public.card_entries set closed_at = now(), closed_by_user_id = ${w.user}, closed_how = ${how}, closed_option_id = ${optionId} where id = ${id}`

describe('a valid Decision', () => {
  it('is accepted whole, and its pick, withdrawal and removal are too', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const picked = await full(tx, w, 4)
      await tx`set constraints all immediate`
      await tx`set constraints all deferred`
      await close(tx, w, picked.id, 'picked', picked.options[1]!)
      const withdrawn = await full(tx, w, 2, { blocking: true })
      await close(tx, w, withdrawn.id, 'withdrawn')
      const removed = await full(tx, w)
      await tx`update public.card_decision_options set label = null, trade_off = null where entry_id = ${removed.id}`
      await tx`update public.card_entries set body = null, removed_at = now(), removed_by_user_id = ${w.user}, closed_at = now(), closed_by_user_id = ${w.user}, closed_how = 'withdrawn' where id = ${removed.id}`
    })
  })
})

describe('card_decision_options constraints', () => {
  it('card_decision_options_card_fkey: the card must exist in that project', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const d = await decision(tx, w)
      await expectRefused(tx, 'card_decision_options_card_fkey', FK, () => option(tx, w, d.id, 1, { project_id: w.otherProject }))
    })
  })

  it('card_decision_options_entry_fkey: the entry must be an entry of the same card', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const other = await card(tx, w.project, await stage(tx, w.project), w.user, 2)
      const d = await decision(tx, w)
      await expectRefused(tx, 'card_decision_options_entry_fkey', FK, () => option(tx, w, d.id, 1, { card_id: other }))
      await expectRefused(tx, 'card_decision_options_entry_fkey', FK, () => option(tx, w, crypto.randomUUID(), 1))
    })
  })

  it('card_decision_options_position_check: positions 1 to 4', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const d = await decision(tx, w)
      await option(tx, w, d.id, 1)
      await option(tx, w, d.id, 4)
      await expectRefused(tx, 'card_decision_options_position_check', CHECK, () => option(tx, w, d.id, 0))
      await expectRefused(tx, 'card_decision_options_position_check', CHECK, () => option(tx, w, d.id, 5))
    })
  })

  it('card_decision_options_entry_position_key: a position once per Decision', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const d = await decision(tx, w)
      await option(tx, w, d.id, 2)
      await expectRefused(tx, 'card_decision_options_entry_position_key', UNIQUE, () => option(tx, w, d.id, 2))
      const e = await decision(tx, w)
      await option(tx, w, e.id, 2)
    })
  })

  it('card_decision_options_label_check: 200 characters, and not only white space', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const d = await decision(tx, w)
      await option(tx, w, d.id, 1, { label: 'x'.repeat(OPTION_LABEL_MAX) })
      await expectRefused(tx, 'card_decision_options_label_check', CHECK, () => option(tx, w, d.id, 2, { label: 'x'.repeat(OPTION_LABEL_MAX + 1) }))
      await expectRefused(tx, 'card_decision_options_label_check', CHECK, () => option(tx, w, d.id, 3, { label: ' \n\t' }))
    })
  })

  it('card_decision_options_trade_off_check: 300 characters, and not only white space', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const d = await decision(tx, w)
      await option(tx, w, d.id, 1, { trade_off: 'x'.repeat(OPTION_TRADE_OFF_MAX) })
      await expectRefused(tx, 'card_decision_options_trade_off_check', CHECK, () => option(tx, w, d.id, 2, { trade_off: 'x'.repeat(OPTION_TRADE_OFF_MAX + 1) }))
      await expectRefused(tx, 'card_decision_options_trade_off_check', CHECK, () => option(tx, w, d.id, 3, { trade_off: '   ' }))
    })
  })

  it('card_decision_options_removed_check: the two texts are both set or both null', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const d = await decision(tx, w)
      await option(tx, w, d.id, 1, { label: null, trade_off: null })
      await expectRefused(tx, 'card_decision_options_removed_check', CHECK, () => option(tx, w, d.id, 2, { label: null }))
      await expectRefused(tx, 'card_decision_options_removed_check', CHECK, () => option(tx, w, d.id, 3, { trade_off: null }))
    })
  })

  it('card_decision_options_one_recommended_idx: one recommended option per Decision', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const d = await decision(tx, w)
      await option(tx, w, d.id, 1, { recommended: true })
      await expectRefused(tx, 'card_decision_options_one_recommended_idx', UNIQUE, () => option(tx, w, d.id, 2, { recommended: true }))
      await option(tx, w, d.id, 3, { recommended: false })
      const e = await decision(tx, w)
      await option(tx, w, e.id, 1, { recommended: true })
    })
  })

  it('card_decision_options_entry_id_id_key: (entry, id) is unique', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const d = await full(tx, w)
      const rows = await tx<{ n: number }[]>`select count(*)::int as n from pg_constraint where conname = 'card_decision_options_entry_id_id_key' and contype = 'u'`
      expect(rows[0]!.n).toBe(1)
      expect(d.options).toHaveLength(2)
    })
  })

  it('has row-level security on, no policies and no rights for the API roles', async () => {
    const [t] = await sql<{ rowsecurity: boolean }[]>`select rowsecurity from pg_tables where schemaname = 'public' and tablename = 'card_decision_options'`
    expect(t?.rowsecurity).toBe(true)
    expect(await sql`select 1 from pg_policies where schemaname = 'public' and tablename = 'card_decision_options'`).toHaveLength(0)
    const [g] = await sql<{ n: number }[]>`
      select count(*)::int as n from information_schema.role_table_grants
      where table_schema = 'public' and table_name = 'card_decision_options' and grantee in ('anon', 'authenticated', 'service_role', 'PUBLIC')`
    expect(g?.n).toBe(0)
  })
})

describe('triggers of the options table', () => {
  it('guard_card_decision_option_update: only label and trade_off change, and only to null', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const d = await full(tx, w, 3)
      const o = d.options[1]!
      for (const [col, value] of [['position', 4], ['recommended', true], ['entry_id', crypto.randomUUID()], ['card_id', crypto.randomUUID()], ['project_id', w.otherProject]] as const) {
        const r = await refusal(tx, () => tx.unsafe(`update public.card_decision_options set ${col} = $1 where id = $2`, [value as never, o]))
        expect(r, col).toMatchObject({ code: RESTRICT, message: `card_decision_options.${col} cannot be changed` })
      }
      expect(await refusal(tx, () => tx`update public.card_decision_options set label = 'rewritten' where id = ${o}`)).toMatchObject({
        code: RESTRICT,
        message: 'card_decision_options.label can only be cleared',
      })
      expect(await refusal(tx, () => tx`update public.card_decision_options set trade_off = 'rewritten' where id = ${o}`)).toMatchObject({
        code: RESTRICT,
        message: 'card_decision_options.trade_off can only be cleared',
      })
      // One text alone cannot be cleared: the check wants both.
      await expectRefused(tx, 'card_decision_options_removed_check', CHECK, () => tx`update public.card_decision_options set label = null where id = ${o}`)
      await tx`update public.card_decision_options set label = null, trade_off = null where id = ${o}`
      // And a text cannot come back.
      expect(await refusal(tx, () => tx`update public.card_decision_options set label = 'back', trade_off = 'back' where id = ${o}`)).toMatchObject({ code: RESTRICT })
    })
  })

  it('card_decision_options_no_delete: an option is never deleted', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const d = await full(tx, w)
      const r = await refusal(tx, () => tx`delete from public.card_decision_options where id = ${d.options[0]!}`)
      expect(r?.code).toBe(RESTRICT)
      expect(r?.message).toContain('card_decision_options rows cannot be deleted')
    })
  })

  it('card_decision_options_no_truncate: the table is never truncated', async () => {
    await inRollback(async (tx) => {
      // On its own the table is refused earlier (0A000), by the foreign key of card_entries; naming both reaches the trigger.
      expect((await refusal(tx, () => tx`truncate public.card_decision_options`))?.code).toBe('0A000')
      const r = await refusal(tx, () => tx`truncate public.card_decision_options, public.card_entries, public.card_entry_tags, public.notifications`)
      expect(r?.code).toBe(RESTRICT)
    })
  })

  it('card_decision_options_shape: an option belongs to a Decision entry (checked at commit)', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const comment = await entry(tx, w)
      await option(tx, w, comment.id, 1)
      const r = await refusal(tx, () => tx`set constraints all immediate`)
      expect(r).toMatchObject({ code: CHECK, message: 'card_decision_options belong to a decision entry' })
    })
  })
})

describe('the shape of a Decision entry (card_entries_decision_shape, at commit)', () => {
  const shape = (tx: Tx) => refusal(tx, () => tx`set constraints all immediate`)
  const MESSAGE = 'a decision has 2 to 4 options and exactly one recommended'

  it('accepts 2, 3 and 4 options with one recommended', async () => {
    for (const n of [2, 3, 4]) {
      await inRollback(async (tx) => {
        const w = await world(tx)
        await full(tx, w, n)
        expect(await shape(tx)).toBeUndefined()
      })
    }
  })

  it('refuses no options, one option, and an entry with none recommended', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      await decision(tx, w)
      expect(await shape(tx)).toMatchObject({ code: CHECK, message: MESSAGE })
    })
    await inRollback(async (tx) => {
      const w = await world(tx)
      const d = await decision(tx, w)
      await option(tx, w, d.id, 1, { recommended: true })
      expect(await shape(tx)).toMatchObject({ code: CHECK, message: MESSAGE })
    })
    await inRollback(async (tx) => {
      const w = await world(tx)
      const d = await decision(tx, w)
      await option(tx, w, d.id, 1)
      await option(tx, w, d.id, 2)
      expect(await shape(tx)).toMatchObject({ code: CHECK, message: MESSAGE })
    })
  })

  it('a fifth option cannot exist (the position check), and a second recommended one cannot (the unique index)', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const d = await full(tx, w, 4)
      await expectRefused(tx, 'card_decision_options_position_check', CHECK, () => option(tx, w, d.id, 5))
      await expectRefused(tx, 'card_decision_options_entry_position_key', UNIQUE, () => option(tx, w, d.id, 4, { recommended: true }))
    })
  })

  it('does not apply to any other kind of entry', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      await entry(tx, w)
      await entry(tx, w, { kind: 'question', addressed_role_id: w.role })
      expect(await shape(tx)).toBeUndefined()
    })
  })
})

describe('card_entries constraints that now allow a Decision', () => {
  it('card_entries_closed_kind_check: a question or a Decision can be closed, nothing else', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const c = await entry(tx, w)
      await expectRefused(tx, 'card_entries_closed_kind_check', CHECK, () => close(tx, w, c.id, 'withdrawn'))
      const q = await entry(tx, w, { kind: 'question', addressed_role_id: w.role })
      await close(tx, w, q.id, 'withdrawn')
      const d = await full(tx, w)
      await close(tx, w, d.id, 'withdrawn')
    })
  })

  it('card_entries_closed_how_check: answered, withdrawn and picked only', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const q = await entry(tx, w, { kind: 'question', addressed_role_id: w.role })
      await expectRefused(tx, 'card_entries_closed_how_check', CHECK, () => close(tx, w, q.id, 'dismissed'))
    })
  })

  it('card_entries_closed_how_kind_check: answered closes a question only, picked a Decision only', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const d = await full(tx, w)
      const answer = await entry(tx, w, { kind: 'answer', answers_entry_id: (await entry(tx, w, { kind: 'question', addressed_role_id: w.role })).id })
      await expectRefused(tx, 'card_entries_closed_how_kind_check', CHECK, () =>
        tx`update public.card_entries set closed_at = now(), closed_by_user_id = ${w.user}, closed_how = 'answered', closed_answer_entry_id = ${answer.id} where id = ${d.id}`,
      )
      const q = await entry(tx, w, { kind: 'question', addressed_role_id: w.role })
      const other = await full(tx, w)
      // A pick on a question: the option belongs to another entry, so the check on the kind is what refuses first.
      await expectRefused(tx, 'card_entries_closed_how_kind_check', CHECK, () => close(tx, w, q.id, 'picked', other.options[0]!))
      await close(tx, w, d.id, 'picked', d.options[0]!)
    })
  })

  it('card_entries_closed_option_check: picked and an option come together', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const a = await full(tx, w)
      const b = await full(tx, w)
      await expectRefused(tx, 'card_entries_closed_option_check', CHECK, () => close(tx, w, a.id, 'picked'))
      await expectRefused(tx, 'card_entries_closed_option_check', CHECK, () => close(tx, w, b.id, 'withdrawn', b.options[0]!))
    })
  })

  it('card_entries_closed_option_fkey: the option must belong to that Decision', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const a = await full(tx, w)
      const b = await full(tx, w)
      await expectRefused(tx, 'card_entries_closed_option_fkey', FK, () => close(tx, w, a.id, 'picked', b.options[0]!))
      await expectRefused(tx, 'card_entries_closed_option_fkey', FK, () => close(tx, w, a.id, 'picked', crypto.randomUUID()))
      await close(tx, w, a.id, 'picked', a.options[1]!)
    })
  })

  it('card_entries_removed_question_check: a Decision whose text was removed is closed', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const d = await full(tx, w)
      await expectRefused(tx, 'card_entries_removed_question_check', CHECK, () =>
        tx`update public.card_entries set body = null, removed_at = now(), removed_by_user_id = ${w.user} where id = ${d.id}`,
      )
      await tx`update public.card_entries set body = null, removed_at = now(), removed_by_user_id = ${w.user}, closed_at = now(), closed_by_user_id = ${w.user}, closed_how = 'withdrawn' where id = ${d.id}`
    })
  })

  it('card_entries_body_required_check: a Decision has text unless it was removed', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      await expectRefused(tx, 'card_entries_body_required_check', CHECK, () => decision(tx, w, { body: null }))
    })
  })

  it('card_entries_decision_addressee_check: a Decision is addressed to a role, never a person', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      await expectRefused(tx, 'card_entries_decision_addressee_check', CHECK, () => decision(tx, w, { addressed_role_id: null }))
      await expectRefused(tx, 'card_entries_decision_addressee_check', CHECK, () => decision(tx, w, { addressed_role_id: null, addressed_user_id: w.other }))
      // Both: the older rule of the table refuses it first.
      await expectRefused(tx, 'card_entries_addressee_check', CHECK, () => decision(tx, w, { addressed_user_id: w.other }))
    })
  })

  it('card_entries_decision_body_check: the context is at most 2000 characters', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      await decision(tx, w, { body: 'x'.repeat(DECISION_CONTEXT_MAX) })
      await expectRefused(tx, 'card_entries_decision_body_check', CHECK, () => decision(tx, w, { body: 'x'.repeat(DECISION_CONTEXT_MAX + 1) }))
      // A comment may still be longer.
      await entry(tx, w, { body: 'x'.repeat(DECISION_CONTEXT_MAX + 1) })
    })
  })

  it('card_entries_blocking_check still lets a Decision block', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      await full(tx, w, 2, { blocking: true })
    })
  })
})

describe('guard_card_entry_update with closed_option_id', () => {
  it('the closing fields, the option included, are set once', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const d = await full(tx, w, 3)
      await close(tx, w, d.id, 'picked', d.options[0]!)
      for (const set of [
        tx`update public.card_entries set closed_option_id = ${d.options[1]!} where id = ${d.id}`,
        tx`update public.card_entries set closed_option_id = null, closed_how = 'withdrawn' where id = ${d.id}`,
        tx`update public.card_entries set closed_how = 'withdrawn', closed_option_id = null where id = ${d.id}`,
      ]) {
        const r = await refusal(tx, () => set)
        expect(r).toMatchObject({ code: RESTRICT, message: 'card_entries closing fields are set once' })
      }
    })
  })

  it('the option can be set only together with the closing, never on its own on an open entry', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const d = await full(tx, w)
      await expectRefused(tx, 'card_entries_closed_option_check', CHECK, () => tx`update public.card_entries set closed_option_id = ${d.options[0]!} where id = ${d.id}`)
    })
  })

  it('a column that is not on the list still cannot change', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const d = await full(tx, w)
      const r = await refusal(tx, () => tx`update public.card_entries set blocking = true where id = ${d.id}`)
      expect(r).toMatchObject({ code: RESTRICT, message: 'card_entries.blocking cannot be changed' })
    })
  })
})

describe('the options of a Decision are fixed when it is asked (the second migration, *_decision_options_fixed.sql)', () => {
  const MESSAGE = 'card_decision_options belong to a decision entry'
  const later = (tx: Tx) => refusal(tx, () => tx`set constraints all immediate`)

  it('refuses a third option added to a Decision that is open, when it was asked by an earlier transaction', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      // An earlier transaction's Decision: an earlier created_at (the check of its own options is off while it is built).
      await tx`alter table public.card_decision_options disable trigger card_decision_options_shape`
      const d = await decision(tx, w, { created_at: new Date('2026-01-01T00:00:00Z') })
      await option(tx, w, d.id, 1, { recommended: true })
      await option(tx, w, d.id, 2)
      await tx`alter table public.card_decision_options enable trigger card_decision_options_shape`
      await option(tx, w, d.id, 3)
      expect(await later(tx)).toMatchObject({ code: CHECK, message: MESSAGE })
    })
  })

  it('refuses a third option added to a Decision that was picked', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const d = await full(tx, w, 2)
      await tx`set constraints all immediate`
      await tx`set constraints all deferred`
      await close(tx, w, d.id, 'picked', d.options[0]!)
      await option(tx, w, d.id, 3)
      expect(await later(tx)).toMatchObject({ code: CHECK, message: MESSAGE })
    })
  })

  it('refuses a third option added to a Decision whose text was removed', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const d = await full(tx, w, 2)
      await tx`set constraints all immediate`
      await tx`set constraints all deferred`
      await tx`update public.card_decision_options set label = null, trade_off = null where entry_id = ${d.id}`
      await tx`update public.card_entries set body = null, removed_at = now(), removed_by_user_id = ${w.user}, closed_at = now(), closed_by_user_id = ${w.user}, closed_how = 'withdrawn' where id = ${d.id}`
      await option(tx, w, d.id, 3)
      expect(await later(tx)).toMatchObject({ code: CHECK, message: MESSAGE })
    })
  })

  it('still accepts the options of a Decision written by the same transaction', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      await full(tx, w, 4)
      expect(await later(tx)).toBeUndefined()
    })
  })
})
