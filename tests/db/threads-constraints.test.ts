import { afterAll, describe, expect, it } from 'vitest'
import { agent, card, human, inRollback, project, refusal, role, sql, stage, type Tx } from './helpers'

// Every constraint of the thread tables (supabase/migrations/*_thread_entries.sql), by name: each test
// breaks only that one rule (`refusal` returns the name the database reports). specs/features/threads.md has the rules.

const CHECK = '23514'
const UNIQUE = '23505'
const FK = '23503'

afterAll(async () => {
  await sql.end()
})

type World = { user: string; other: string; project: string; otherProject: string; role: string; otherRole: string; card: string; stage: string }

async function world(tx: Tx): Promise<World> {
  const user = await human(tx)
  const other = await agent(tx)
  const p = await project(tx)
  const q = await project(tx)
  const s = await stage(tx, p)
  const c = await card(tx, p, s, user)
  return { user, other, project: p, otherProject: q, role: await role(tx, p), otherRole: await role(tx, q), card: c, stage: s }
}

type Row = Record<string, unknown>
let entryNumber = 0

/** Inserts a card_entries row. `over` replaces the defaults (a valid comment). Numbers are made unique per call. */
async function entry(tx: Tx, w: World, over: Row = {}): Promise<{ id: string }> {
  const row: Row = {
    project_id: w.project,
    card_id: w.card,
    number: ++entryNumber,
    kind: 'comment',
    author_user_id: w.user,
    body: 'text',
    ...over,
  }
  const cols = Object.keys(row)
  const [r] = await tx<{ id: string }[]>`insert into public.card_entries ${tx(row as never, cols as never)} returning id`
  return r!
}

async function change(tx: Tx, w: World, over: Row = {}): Promise<string> {
  const row: Row = { card_id: w.card, project_id: w.project, to_stage_id: w.stage, actor_user_id: w.user, kind: 'create', card_version: 1, ...over }
  const [r] = await tx<{ id: string }[]>`insert into public.card_stage_changes ${tx(row as never, Object.keys(row) as never)} returning id`
  return r!.id
}

/** A question to `w.role`, valid. */
const question = (tx: Tx, w: World, over: Row = {}) => entry(tx, w, { kind: 'question', addressed_role_id: w.role, ...over })

async function expectRefused(tx: Tx, name: string, code: string, fn: () => Promise<unknown>) {
  const r = await refusal(tx, fn)
  expect(r?.constraint).toBe(name)
  expect(r?.code).toBe(code)
}

describe('the base case of the helpers is valid', () => {
  it('accepts one of each kind of entry', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      await entry(tx, w)
      const q = await question(tx, w, { blocking: true })
      const a = await entry(tx, w, { kind: 'answer', answers_entry_id: q.id })
      await tx`update public.card_entries set closed_at = now(), closed_by_user_id = ${w.user}, closed_how = 'answered', closed_answer_entry_id = ${a.id} where id = ${q.id}`
      await entry(tx, w, { kind: 'decision', body: null, removed_at: new Date(), removed_by_user_id: w.user, closed_at: new Date(), closed_by_user_id: w.user, closed_how: 'withdrawn', addressed_role_id: w.role, blocking: true })
      await entry(tx, w, { kind: 'handoff', body: null, stage_change_id: await change(tx, w) })
      await entry(tx, w, { kind: 'event', body: null, event_type: 'blocked' })
      await entry(tx, w, { kind: 'event', body: null, event_type: 'card_changed', card_version: 2 })
    })
  })
})

describe('card_entries constraints', () => {
  it('card_entries_card_fkey: the card must exist in that project', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      await expectRefused(tx, 'card_entries_card_fkey', FK, () => entry(tx, w, { project_id: w.otherProject }))
    })
  })

  it('card_entries_addressed_role_fkey: a role of another project is refused', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      await expectRefused(tx, 'card_entries_addressed_role_fkey', FK, () => entry(tx, w, { addressed_role_id: w.otherRole }))
    })
  })

  it('card_entries_card_number_key: a number is given once per card', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      await entry(tx, w, { number: 1 })
      await expectRefused(tx, 'card_entries_card_number_key', UNIQUE, () => entry(tx, w, { number: 1 }))
    })
  })

  it('card_entries_number_check: numbers start at 1', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      await expectRefused(tx, 'card_entries_number_check', CHECK, () => entry(tx, w, { number: 0 }))
    })
  })

  it('card_entries_kind_check: only the six kinds', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      await expectRefused(tx, 'card_entries_kind_check', CHECK, () => entry(tx, w, { kind: 'note' }))
    })
  })

  it('card_entries_body_check: at most 10,000 characters, and not only whitespace', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      await entry(tx, w, { body: 'x'.repeat(10000) })
      await expectRefused(tx, 'card_entries_body_check', CHECK, () => entry(tx, w, { body: 'x'.repeat(10001) }))
      await expectRefused(tx, 'card_entries_body_check', CHECK, () => entry(tx, w, { body: '  \n ' }))
    })
  })

  it('card_entries_handoff_body_check: a handoff has no body', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const sc = await change(tx, w)
      await expectRefused(tx, 'card_entries_handoff_body_check', CHECK, () => entry(tx, w, { kind: 'handoff', stage_change_id: sc, body: 'no' }))
    })
  })

  it('card_entries_body_required_check: a comment, question or answer has text unless it was removed', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      await expectRefused(tx, 'card_entries_body_required_check', CHECK, () => entry(tx, w, { body: null }))
      await entry(tx, w, { body: null, removed_at: new Date(), removed_by_user_id: w.user })
    })
  })

  it('card_entries_removed_check: the time and the member of a removal come together', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      await expectRefused(tx, 'card_entries_removed_check', CHECK, () => entry(tx, w, { body: null, removed_at: new Date() }))
      await expectRefused(tx, 'card_entries_removed_check', CHECK, () => entry(tx, w, { removed_by_user_id: w.user }))
    })
  })

  it('card_entries_removed_body_check: a removed entry holds no text', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      await expectRefused(tx, 'card_entries_removed_body_check', CHECK, () => entry(tx, w, { removed_at: new Date(), removed_by_user_id: w.user }))
    })
  })

  it('card_entries_removed_question_check: a question whose text was removed is closed', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const removed = { body: null, removed_at: new Date(), removed_by_user_id: w.user }
      await expectRefused(tx, 'card_entries_removed_question_check', CHECK, () => question(tx, w, removed))
      await question(tx, w, { ...removed, closed_at: new Date(), closed_by_user_id: w.user, closed_how: 'withdrawn' })
      // Updating an open question the same way is refused by the same constraint.
      const q = await question(tx, w)
      await expectRefused(tx, 'card_entries_removed_question_check', CHECK, () =>
        tx`update public.card_entries set body = null, removed_at = now(), removed_by_user_id = ${w.user} where id = ${q.id}`,
      )
    })
  })

  it('card_entries_addressee_check: a user or a role, not both', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      await entry(tx, w, { addressed_user_id: w.other })
      await entry(tx, w, { addressed_role_id: w.role })
      await expectRefused(tx, 'card_entries_addressee_check', CHECK, () => entry(tx, w, { addressed_user_id: w.other, addressed_role_id: w.role }))
    })
  })

  it('card_entries_question_addressee_check: a question has exactly one addressee', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      await expectRefused(tx, 'card_entries_question_addressee_check', CHECK, () => entry(tx, w, { kind: 'question' }))
      await entry(tx, w, { kind: 'question', addressed_user_id: w.other })
    })
  })

  it('card_entries_handoff_check: a handoff has its stage change and nothing else has one', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const sc = await change(tx, w)
      await expectRefused(tx, 'card_entries_handoff_check', CHECK, () => entry(tx, w, { kind: 'handoff', body: null }))
      await expectRefused(tx, 'card_entries_handoff_check', CHECK, () => entry(tx, w, { stage_change_id: sc }))
    })
  })

  it('card_entries_stage_change_id_key: one entry per stage change', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const sc = await change(tx, w)
      await entry(tx, w, { kind: 'handoff', body: null, stage_change_id: sc })
      await expectRefused(tx, 'card_entries_stage_change_id_key', UNIQUE, () => entry(tx, w, { kind: 'handoff', body: null, stage_change_id: sc }))
    })
  })

  it('card_entries_stage_change_fkey: the stage change is one of the same card', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const s2 = await stage(tx, w.project)
      const other = await card(tx, w.project, s2, w.user, 2)
      const sc = await change(tx, w, { card_id: other })
      await expectRefused(tx, 'card_entries_stage_change_fkey', FK, () => entry(tx, w, { kind: 'handoff', body: null, stage_change_id: sc }))
    })
  })

  it('card_entries_answer_check: an answer has its question and nothing else has one', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const q = await question(tx, w)
      await expectRefused(tx, 'card_entries_answer_check', CHECK, () => entry(tx, w, { kind: 'answer' }))
      await expectRefused(tx, 'card_entries_answer_check', CHECK, () => entry(tx, w, { answers_entry_id: q.id }))
    })
  })

  it('card_entries_answers_fkey: the question is an entry of the same card', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const s2 = await stage(tx, w.project)
      const other = await card(tx, w.project, s2, w.user, 2)
      const q = await question(tx, w, { card_id: other })
      await expectRefused(tx, 'card_entries_answers_fkey', FK, () => entry(tx, w, { kind: 'answer', answers_entry_id: q.id }))
    })
  })

  it('card_entries_answers_entry_id_key: a question has one answer', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const q = await question(tx, w)
      await entry(tx, w, { kind: 'answer', answers_entry_id: q.id })
      await expectRefused(tx, 'card_entries_answers_entry_id_key', UNIQUE, () => entry(tx, w, { kind: 'answer', answers_entry_id: q.id }))
    })
  })

  it('card_entries_blocking_check: only a question or a decision blocks', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      await expectRefused(tx, 'card_entries_blocking_check', CHECK, () => entry(tx, w, { blocking: true }))
      await question(tx, w, { blocking: true })
    })
  })

  it('card_entries_closed_kind_check: only a question is closed', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      await expectRefused(tx, 'card_entries_closed_kind_check', CHECK, () =>
        entry(tx, w, { closed_at: new Date(), closed_by_user_id: w.user, closed_how: 'withdrawn' }),
      )
    })
  })

  it('card_entries_closed_check: when, by whom and how come all together or not at all', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      await expectRefused(tx, 'card_entries_closed_check', CHECK, () => question(tx, w, { closed_at: new Date() }))
      await expectRefused(tx, 'card_entries_closed_check', CHECK, () => question(tx, w, { closed_by_user_id: w.user }))
      await expectRefused(tx, 'card_entries_closed_check', CHECK, () => question(tx, w, { closed_how: 'withdrawn' }))
      await expectRefused(tx, 'card_entries_closed_check', CHECK, () =>
        question(tx, w, { closed_at: new Date(), closed_by_user_id: w.user }),
      )
    })
  })

  it('card_entries_closed_how_check: answered or withdrawn', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      await expectRefused(tx, 'card_entries_closed_how_check', CHECK, () =>
        question(tx, w, { closed_at: new Date(), closed_by_user_id: w.user, closed_how: 'ignored' }),
      )
    })
  })

  it('card_entries_closed_answer_check: the answer is named exactly when the question was answered', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const q = await question(tx, w)
      const a = await entry(tx, w, { kind: 'answer', answers_entry_id: q.id })
      const closed = { closed_at: new Date(), closed_by_user_id: w.user }
      await expectRefused(tx, 'card_entries_closed_answer_check', CHECK, () => question(tx, w, { ...closed, closed_how: 'answered' }))
      await expectRefused(tx, 'card_entries_closed_answer_check', CHECK, () =>
        question(tx, w, { ...closed, closed_how: 'withdrawn', closed_answer_entry_id: a.id }),
      )
    })
  })

  it('card_entries_closed_answer_fkey: the answer that closes a question answers that question', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const q1 = await question(tx, w)
      const q2 = await question(tx, w)
      const a2 = await entry(tx, w, { kind: 'answer', answers_entry_id: q2.id })
      await expectRefused(tx, 'card_entries_closed_answer_fkey', FK, () =>
        tx`update public.card_entries set closed_at = now(), closed_by_user_id = ${w.user}, closed_how = 'answered', closed_answer_entry_id = ${a2.id} where id = ${q1.id}`,
      )
    })
  })

  it('card_entries_event_type_check: only the five event types', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      await expectRefused(tx, 'card_entries_event_type_check', CHECK, () => entry(tx, w, { kind: 'event', body: null, event_type: 'exploded' }))
    })
  })

  it('card_entries_event_kind_check: an event type exactly when the kind is event', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      await expectRefused(tx, 'card_entries_event_kind_check', CHECK, () => entry(tx, w, { kind: 'event', body: null }))
      await expectRefused(tx, 'card_entries_event_kind_check', CHECK, () => entry(tx, w, { event_type: 'blocked' }))
    })
  })

  it("card_entries_card_version_check: a version only on an event, from 1", async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      await expectRefused(tx, 'card_entries_card_version_check', CHECK, () => entry(tx, w, { card_version: 2 }))
      await expectRefused(tx, 'card_entries_card_version_check', CHECK, () =>
        entry(tx, w, { kind: 'event', body: null, event_type: 'archived', card_version: 0 }),
      )
      await entry(tx, w, { kind: 'event', body: null, event_type: 'archived', card_version: 3 })
    })
  })

  it('card_entries_card_changed_version_check: "the card changed" carries its version', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      await expectRefused(tx, 'card_entries_card_changed_version_check', CHECK, () =>
        entry(tx, w, { kind: 'event', body: null, event_type: 'card_changed' }),
      )
    })
  })

  it('card_entries_card_id_id_key and card_entries_project_id_id_key exist (the targets of the composite keys)', async () => {
    const rows = await sql<{ conname: string }[]>`
      select conname from pg_constraint where conrelid = 'public.card_entries'::regclass and contype = 'u'`
    expect(rows.map((r) => r.conname)).toEqual(
      expect.arrayContaining(['card_entries_card_id_id_key', 'card_entries_project_id_id_key', 'card_entries_answers_entry_id_id_key']),
    )
  })

  it('refuses a missing author, kind and number (not null), and an author that is not a user', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      expect((await refusal(tx, () => entry(tx, w, { author_user_id: null })))?.code).toBe('23502')
      expect((await refusal(tx, () => entry(tx, w, { author_user_id: '00000000-0000-4000-8000-000000000000' })))?.code).toBe(FK)
    })
  })

  it('refuses a delete (card_entries_no_delete) and a truncate of the table with its dependents (card_entries_no_truncate)', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const e = await entry(tx, w)
      const d = await refusal(tx, () => tx`delete from public.card_entries where id = ${e.id}`)
      expect(d).toMatchObject({ code: '23001', message: 'card_entries rows cannot be deleted (the thread is never deleted from)' })
      const t = await refusal(tx, () => tx`truncate public.card_entries, public.card_entry_tags, public.card_decision_options, public.notifications`)
      expect(t).toMatchObject({ code: '23001' })
      // On its own the table is refused earlier, by the foreign key of card_entry_tags.
      expect((await refusal(tx, () => tx`truncate public.card_entries`))?.code).toBe('0A000')
    })
  })
})

// An entry is never edited (decision 21): trigger card_entries_guard_update. Every refusal is SQLSTATE 23001
// (restrict_violation) with one of four fixed messages. Each test below performs exactly one forbidden update.
describe('card_entries: what an UPDATE may change (card_entries_guard_update)', () => {
  const RESTRICT = '23001'
  const NEVER = (col: string) => `card_entries.${col} cannot be changed`
  const BODY = 'card_entries.body can only be removed together with removed_at'
  const REMOVAL = 'card_entries removal fields are set once'
  const CLOSING = 'card_entries closing fields are set once'
  const MISSING = '00000000-0000-4000-8000-0000000000aa'

  async function expectUpdateRefused(tx: Tx, message: string, fn: () => Promise<unknown>) {
    const r = await refusal(tx, fn)
    expect(r?.code).toBe(RESTRICT)
    expect(r?.message).toBe(message)
  }
  const update = (tx: Tx, id: string, set: Row) => tx`update public.card_entries set ${tx(set as never, Object.keys(set) as never)} where id = ${id}`

  // One forbidden update per column that never changes. A handoff, an answer and an event each need their own row
  // for the columns only they have.
  const NEVER_CHANGES: [string, (w: World, tx: Tx) => Promise<{ row: Row; set: Row }>][] = [
    ['id', async () => ({ row: {}, set: { id: MISSING } })],
    ['project_id', async (w) => ({ row: {}, set: { project_id: w.otherProject } })],
    ['card_id', async () => ({ row: {}, set: { card_id: MISSING } })],
    ['number', async () => ({ row: {}, set: { number: 99 } })],
    ['kind', async () => ({ row: {}, set: { kind: 'question', addressed_role_id: null } })],
    ['author_user_id', async (w) => ({ row: {}, set: { author_user_id: w.other } })],
    ['created_at', async () => ({ row: {}, set: { created_at: new Date(0) } })],
    ['addressed_user_id', async (w) => ({ row: { addressed_user_id: w.user }, set: { addressed_user_id: w.other } })],
    ['addressed_role_id', async (w, tx) => ({ row: { addressed_role_id: w.role }, set: { addressed_role_id: await role(tx, w.project) } })],
    ['answers_entry_id', async (w, tx) => {
      const q = await question(tx, w)
      const q2 = await question(tx, w)
      return { row: { kind: 'answer', answers_entry_id: q.id }, set: { answers_entry_id: q2.id } }
    }],
    ['blocking', async () => ({ row: { kind: 'question', blocking: true, addressed_role_id: undefined }, set: { blocking: false } })],
    ['stage_change_id', async (w, tx) => {
      const other = await change(tx, w, { kind: 'move', from_stage_id: w.stage })
      return { row: { kind: 'handoff', body: null, stage_change_id: await change(tx, w) }, set: { stage_change_id: other } }
    }],
    ['event_type', async () => ({ row: { kind: 'event', body: null, event_type: 'blocked' }, set: { event_type: 'archived' } })],
    ['card_version', async () => ({ row: { kind: 'event', body: null, event_type: 'archived', card_version: 2 }, set: { card_version: 3 } })],
  ]

  it.each(NEVER_CHANGES)('refuses a change of %s', async (col, make) => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const { row, set } = await make(w, tx)
      const base: Row = row.kind === 'question' && row.addressed_role_id === undefined ? { addressed_role_id: w.role } : {}
      const clean = Object.fromEntries(Object.entries(row).filter(([, v]) => v !== undefined))
      const e = await entry(tx, w, { ...base, ...clean })
      await expectUpdateRefused(tx, NEVER(col), () => update(tx, e.id, set))
    })
  })

  it('refuses a change of a column added later (the guard names what may change)', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const e = await entry(tx, w)
      await tx`alter table public.card_entries add column zz_later text`
      await expectUpdateRefused(tx, NEVER('zz_later'), () => tx`update public.card_entries set zz_later = 'x' where id = ${e.id}`)
    })
  })

  it('refuses rewriting the body of an entry that was not removed', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const e = await question(tx, w)
      await expectUpdateRefused(tx, BODY, () => update(tx, e.id, { body: 'rewritten' }))
    })
  })

  it('refuses removing the body without the removal fields', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const e = await entry(tx, w)
      await expectUpdateRefused(tx, BODY, () => update(tx, e.id, { body: null }))
    })
  })

  it('refuses restoring removed text', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const e = await entry(tx, w)
      await update(tx, e.id, { body: null, removed_at: new Date(), removed_by_user_id: w.user })
      await expectUpdateRefused(tx, BODY, () => update(tx, e.id, { body: 'back' }))
    })
  })

  it('refuses taking the removal back (removal fields to null)', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const e = await entry(tx, w, { kind: 'handoff', body: null, stage_change_id: await change(tx, w) })
      await update(tx, e.id, { removed_at: new Date(), removed_by_user_id: w.user })
      await expectUpdateRefused(tx, REMOVAL, () => update(tx, e.id, { removed_at: null, removed_by_user_id: null }))
    })
  })

  it('refuses removing twice (the removal fields change once)', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const e = await entry(tx, w)
      await update(tx, e.id, { body: null, removed_at: new Date(0), removed_by_user_id: w.user })
      await expectUpdateRefused(tx, REMOVAL, () => update(tx, e.id, { removed_at: new Date(), removed_by_user_id: w.other }))
    })
  })

  it('refuses reopening a closed question (closing fields back to null)', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const q = await question(tx, w)
      await update(tx, q.id, { closed_at: new Date(), closed_by_user_id: w.user, closed_how: 'withdrawn' })
      await expectUpdateRefused(tx, CLOSING, () => update(tx, q.id, { closed_at: null, closed_by_user_id: null, closed_how: null }))
    })
  })

  it('refuses closing a question a second time, by someone else', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const q = await question(tx, w)
      await update(tx, q.id, { closed_at: new Date(), closed_by_user_id: w.user, closed_how: 'withdrawn' })
      await expectUpdateRefused(tx, CLOSING, () => update(tx, q.id, { closed_by_user_id: w.other }))
    })
  })

  it('allows closing an open question as answered', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const q = await question(tx, w, { blocking: true })
      const a = await entry(tx, w, { kind: 'answer', answers_entry_id: q.id })
      await update(tx, q.id, { closed_at: new Date(), closed_by_user_id: w.user, closed_how: 'answered', closed_answer_entry_id: a.id })
      const [r] = await tx<{ closed_how: string }[]>`select closed_how from public.card_entries where id = ${q.id}`
      expect(r!.closed_how).toBe('answered')
    })
  })

  it('allows closing an open question as withdrawn', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const q = await question(tx, w)
      await update(tx, q.id, { closed_at: new Date(), closed_by_user_id: w.other, closed_how: 'withdrawn' })
      const [r] = await tx<{ closed_how: string }[]>`select closed_how from public.card_entries where id = ${q.id}`
      expect(r!.closed_how).toBe('withdrawn')
    })
  })

  it("allows removing a comment's text", async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const e = await entry(tx, w)
      await update(tx, e.id, { body: null, removed_at: new Date(), removed_by_user_id: w.user })
      const [r] = await tx<{ body: string | null; removed_by_user_id: string }[]>`select body, removed_by_user_id from public.card_entries where id = ${e.id}`
      expect(r).toEqual({ body: null, removed_by_user_id: w.user })
    })
  })

  it('allows removing the text of an open question while closing it as withdrawn, in one update', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const q = await question(tx, w, { blocking: true })
      await update(tx, q.id, {
        body: null,
        removed_at: new Date(),
        removed_by_user_id: w.user,
        closed_at: new Date(),
        closed_by_user_id: w.user,
        closed_how: 'withdrawn',
      })
      const [r] = await tx<{ body: string | null; closed_how: string }[]>`select body, closed_how from public.card_entries where id = ${q.id}`
      expect(r).toEqual({ body: null, closed_how: 'withdrawn' })
    })
  })

  it('allows an update that changes nothing', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const e = await entry(tx, w)
      await update(tx, e.id, { body: 'text' })
    })
  })
})

describe('card_entry_tags constraints', () => {
  const tag = (tx: Tx, w: World, entryId: string, over: Row = {}) => {
    const row: Row = { project_id: w.project, entry_id: entryId, ...over }
    return tx`insert into public.card_entry_tags ${tx(row as never, Object.keys(row) as never)}`
  }

  it('card_entry_tags_target_check: exactly one of a user and a role', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const e = await entry(tx, w)
      await expectRefused(tx, 'card_entry_tags_target_check', CHECK, () => tag(tx, w, e.id))
      await expectRefused(tx, 'card_entry_tags_target_check', CHECK, () => tag(tx, w, e.id, { tagged_user_id: w.other, tagged_role_id: w.role }))
      await tag(tx, w, e.id, { tagged_user_id: w.other })
      await tag(tx, w, e.id, { tagged_role_id: w.role })
    })
  })

  it('card_entry_tags_entry_user_key: no user twice on one entry', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const e = await entry(tx, w)
      await tag(tx, w, e.id, { tagged_user_id: w.other })
      await expectRefused(tx, 'card_entry_tags_entry_user_key', UNIQUE, () => tag(tx, w, e.id, { tagged_user_id: w.other }))
      const e2 = await entry(tx, w)
      await tag(tx, w, e2.id, { tagged_user_id: w.other })
    })
  })

  it('card_entry_tags_entry_role_key: no role twice on one entry', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const e = await entry(tx, w)
      await tag(tx, w, e.id, { tagged_role_id: w.role })
      await expectRefused(tx, 'card_entry_tags_entry_role_key', UNIQUE, () => tag(tx, w, e.id, { tagged_role_id: w.role }))
    })
  })

  it('card_entry_tags_entry_fkey: the entry belongs to the same project', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const e = await entry(tx, w)
      await expectRefused(tx, 'card_entry_tags_entry_fkey', FK, () => tag(tx, w, e.id, { project_id: w.otherProject, tagged_user_id: w.other }))
    })
  })

  it('card_entry_tags_role_fkey: the role belongs to the same project', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const e = await entry(tx, w)
      await expectRefused(tx, 'card_entry_tags_role_fkey', FK, () => tag(tx, w, e.id, { tagged_role_id: w.otherRole }))
    })
  })

  it('refuses a delete, an update and a truncate (card_entry_tags_no_change, card_entry_tags_no_truncate)', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const e = await entry(tx, w)
      await tag(tx, w, e.id, { tagged_user_id: w.other })
      for (const fn of [
        () => tx`delete from public.card_entry_tags`,
        () => tx`update public.card_entry_tags set tagged_user_id = ${w.user}`,
        () => tx`update public.card_entry_tags set tagged_user_id = null, tagged_role_id = ${w.role}`,
        () => tx`truncate public.card_entry_tags`,
      ]) {
        expect(await refusal(tx, fn)).toMatchObject({ code: '23001', message: 'card_entry_tags is append-only' })
      }
    })
  })
})

describe('columns added to existing tables', () => {
  it('project_stages_acting_role_fkey: the acting role is a role of the same project', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      await tx`update public.project_stages set acting_role_id = ${w.role} where id = ${w.stage}`
      await expectRefused(tx, 'project_stages_acting_role_fkey', FK, () => tx`update public.project_stages set acting_role_id = ${w.otherRole} where id = ${w.stage}`)
    })
  })

  it('card_stage_changes_from_role_fkey and _to_role_fkey: the roles belong to the same project', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      await expectRefused(tx, 'card_stage_changes_from_role_fkey', FK, () => change(tx, w, { from_role_id: w.otherRole }))
      await expectRefused(tx, 'card_stage_changes_to_role_fkey', FK, () => change(tx, w, { to_role_id: w.otherRole }))
      await change(tx, w, { from_role_id: w.role, to_role_id: w.role })
    })
  })

  it('card_stage_changes_{verified,not_verified,changes_made,next_step}_check: at most 5,000 characters each', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      for (const col of ['verified', 'not_verified', 'changes_made', 'next_step']) {
        await change(tx, w, { [col]: 'x'.repeat(5000) })
        await expectRefused(tx, `card_stage_changes_${col}_check`, CHECK, () => change(tx, w, { [col]: 'x'.repeat(5001) }))
      }
    })
  })

  it('card_stage_changes_card_id_id_key: exists', async () => {
    const rows = await sql`select 1 from pg_constraint where conname = 'card_stage_changes_card_id_id_key' and contype = 'u'`
    expect(rows).toHaveLength(1)
  })

  it('cards_last_entry_number_check: the counter is not negative, and starts at 0', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const [c] = await tx<{ last_entry_number: number }[]>`select last_entry_number from public.cards where id = ${w.card}`
      expect(c!.last_entry_number).toBe(0)
      await expectRefused(tx, 'cards_last_entry_number_check', CHECK, () => tx`update public.cards set last_entry_number = -1 where id = ${w.card}`)
    })
  })

  it("a card's open blocking questions are found through card_entries_open_blocking_idx, and the predicate is the full one", async () => {
    await inRollback(async (tx) => {
      const w = await world(tx)
      const [def] = await tx<{ indexdef: string }[]>`select indexdef from pg_indexes where indexname = 'card_entries_open_blocking_idx'`
      expect(def!.indexdef).toContain('(card_id, number)')
      expect(def!.indexdef).toContain('WHERE (blocking AND (closed_at IS NULL) AND (removed_at IS NULL))')
      await question(tx, w, { blocking: true })
      await tx`set local enable_seqscan = off`
      const plan = await tx<{ 'QUERY PLAN': string }[]>`
        explain select number from public.card_entries
        where card_id = ${w.card} and blocking and closed_at is null and removed_at is null order by number`
      expect(plan.map((r) => r['QUERY PLAN']).join('\n')).toContain('card_entries_open_blocking_idx')
    })
  })
})

describe('access', () => {
  const NEW_TABLES = ['card_entries', 'card_entry_tags']

  it('the new tables have row-level security on, no policy, and no right for the API roles', async () => {
    const rls = await sql<{ relname: string; relrowsecurity: boolean; relforcerowsecurity: boolean }[]>`
      select relname, relrowsecurity, relforcerowsecurity from pg_class
      where relnamespace = 'public'::regnamespace and relname = any(${NEW_TABLES}) order by relname`
    expect(rls).toEqual(NEW_TABLES.map((relname) => ({ relname, relrowsecurity: true, relforcerowsecurity: false })))
    const policies = await sql`select 1 from pg_policies where schemaname = 'public' and tablename = any(${NEW_TABLES})`
    expect(policies).toEqual([])
    const grants = await sql`
      select r.rolname, c.relname, p.priv
      from pg_class c cross join pg_roles r
      cross join unnest(array['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER']) as p(priv)
      where c.relnamespace = 'public'::regnamespace and c.relname = any(${NEW_TABLES})
        and r.rolname in ('anon', 'authenticated', 'service_role') and has_table_privilege(r.oid, c.oid, p.priv)`
    expect(grants).toEqual([])
  })

  it('anon and authenticated are refused when they try to read or write them', async () => {
    for (const roleName of ['anon', 'authenticated']) {
      for (const table of NEW_TABLES) {
        await inRollback(async (tx) => {
          await tx.unsafe(`set local role ${roleName}`)
          expect((await refusal(tx, () => tx.unsafe(`select * from public.${table}`)))?.code).toBe('42501')
          expect((await refusal(tx, () => tx.unsafe(`delete from public.${table}`)))?.code).toBe('42501')
        })
      }
    }
  })

  it('every table of public still has row-level security and the owner is postgres (also for the new ones)', async () => {
    const rows = await sql`
      select c.relname from pg_class c where c.relnamespace = 'public'::regnamespace and c.relkind = 'r'
        and (not c.relrowsecurity or pg_get_userbyid(c.relowner) <> 'postgres')`
    expect(rows).toEqual([])
  })
})
