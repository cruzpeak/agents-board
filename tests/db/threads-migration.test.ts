import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import postgres from 'postgres'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { DEFAULT_STAGES } from '@/lib/projects/data'
import { sql } from './helpers'
import { applyMigration, createThrowawayDatabase, listMigrations, type Throwaway } from './throwaway'

// The thread migration (third file), on a database that holds what the CURRENT release wrote
// (the first two migrations only, statements shaped like lib/projects/data.ts and lib/cards/data.ts
// before this task), and the previous release's statements run against the migrated schema.

const THREAD = () => listMigrations().find((f) => f.endsWith('_thread_entries.sql'))!
const BEFORE_THREAD = () => listMigrations().filter((f) => f < THREAD())
const open = (url: string) => postgres(url, { prepare: false, max: 1, onnotice: () => {} })

afterAll(async () => {
  await sql.end()
})

const t = (n: number) => new Date(Date.UTC(2026, 10, 29, 10, 0, n))

type Fixture = {
  owner: string
  approver: string
  shop: string // project with the four default roles and eight stages
  odd: string // project with only the Product role and only three stages
  bare: string // project without stages (made between the board migration and its deploy)
  arch: string // project whose QA role is archived
}

/** Writes, with raw SQL, exactly what the release before this task writes. */
async function seed(db: postgres.Sql): Promise<Fixture & { cards: Record<string, string>; ids: Record<string, string> }> {
  const mkUser = async (handle: string, owner: boolean) => {
    const auth = randomUUID()
    await db`insert into auth.users (id, aud, role, email) values (${auth}, 'authenticated', 'authenticated', ${handle + '@example.test'})`
    const [u] = await db<{ id: string }[]>`
      insert into public.users (kind, auth_user_id, display_name, handle, is_owner)
      values ('human', ${auth}, ${handle}, ${handle}, ${owner}) returning id`
    return u!.id
  }
  const owner = await mkUser('mig-owner', true)
  const approver = await mkUser('mig-approver', false)

  const mkProject = async (slug: string) => {
    const [p] = await db<{ id: string }[]>`insert into public.projects (slug, name) values (${slug}, ${slug}) returning id`
    return p!.id
  }
  const shop = await mkProject('shop')
  const odd = await mkProject('odd')
  const bare = await mkProject('bare')
  const arch = await mkProject('arch')

  for (const [i, [key, name]] of [['product', 'Product'], ['developer', 'Developer'], ['qa', 'QA'], ['approver', 'Approver']].entries()) {
    await db`insert into public.project_roles (project_id, key, name, kind, position) values (${shop}, ${key!}, ${name!}, 'participant', ${i})`
  }
  await db`insert into public.project_roles (project_id, key, name, kind) values (${odd}, 'product', 'Product', 'participant')`
  for (const p of [shop, bare]) {
    await db`insert into public.project_roles (project_id, key, name, kind) values (${p}, 'extra', 'Extra', 'participant')`
  }
  for (const [i, [key, name]] of [['product', 'Product'], ['developer', 'Developer'], ['qa', 'QA'], ['approver', 'Approver']].entries()) {
    // The QA role was archived before the migration.
    await db`insert into public.project_roles (project_id, key, name, kind, position, archived_at) values (${arch}, ${key!}, ${name!}, 'participant', ${i}, ${key === 'qa' ? new Date() : null})`
  }
  for (const project of [shop, arch]) {
    for (const [i, s] of DEFAULT_STAGES.entries()) {
      await db`insert into public.project_stages (project_id, key, name, position, wip_limit) values (${project}, ${s.key}, ${s.name}, ${i}, ${s.wipLimit})`
    }
  }
  for (const [i, key] of ['backlog', 'refining', 'done'].entries()) {
    await db`insert into public.project_stages (project_id, key, name, position) values (${odd}, ${key}, ${key}, ${i})`
  }

  const ids: Record<string, string> = {}
  for (const [name, pid] of [['shop', shop], ['odd', odd], ['arch', arch]] as const) {
    for (const r of await db<{ id: string; key: string }[]>`select id, key from public.project_stages where project_id = ${pid}`) ids[`${name}:${r.key}`] = r.id
  }

  const cards: Record<string, string> = {}
  const mkCard = async (name: string, project: string, number: number, stage: string) => {
    const [c] = await db<{ id: string }[]>`
      insert into public.cards (project_id, number, title, type, stage_id, created_by_user_id, created_at)
      values (${project}, ${number}, ${name}, 'feature', ${ids[stage]!}, ${owner}, ${t(0)}) returning id`
    cards[name] = c!.id
    await db`update public.projects set last_card_number = ${number} where id = ${project}`
  }
  // The five kinds, with the versions the code gives them: each change bumps the card's version under the project lock.
  const change = async (id: string, card: string, project: string, from: string | null, to: string, actor: string, kind: string, at: Date, version: number, note: string | null = null) => {
    await db`
      insert into public.card_stage_changes (id, card_id, project_id, from_stage_id, to_stage_id, actor_user_id, kind, note, card_version, created_at)
      values (${id}, ${cards[card]!}, ${project}, ${from ? ids[from]! : null}, ${ids[to]!}, ${actor}, ${kind}, ${note}, ${version}, ${at})`
  }
  const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`

  await mkCard('full', shop, 1, 'shop:done')
  await change(uuid(5), 'full', shop, null, 'shop:backlog', owner, 'create', t(1), 1)
  await change(uuid(2), 'full', shop, 'shop:backlog', 'shop:refining', owner, 'move', t(2), 2, 'pull in')
  await change(uuid(9), 'full', shop, 'shop:refining', 'shop:awaiting-approval', owner, 'move', t(3), 3)
  await change(uuid(4), 'full', shop, 'shop:awaiting-approval', 'shop:refining', approver, 'send_back', t(4), 4, 'not clear')
  await change(uuid(7), 'full', shop, 'shop:refining', 'shop:awaiting-approval', owner, 'move', t(5), 5)
  await change(uuid(8), 'full', shop, 'shop:awaiting-approval', 'shop:ready', approver, 'approve', t(6), 6)
  await change(uuid(1), 'full', shop, 'shop:ready', 'shop:in-development', owner, 'move', t(7), 7)
  await change(uuid(3), 'full', shop, 'shop:in-development', 'shop:in-review', owner, 'move', t(8), 8)
  await change(uuid(6), 'full', shop, 'shop:in-review', 'shop:qa-on-pre', owner, 'move', t(9), 9)
  await change(uuid(10), 'full', shop, 'shop:qa-on-pre', 'shop:done', owner, 'move', t(10), 10)

  // Three stage changes at the same created_at: the version decides, whatever the ids say.
  await mkCard('tied', shop, 2, 'shop:refining')
  await change(uuid(30), 'tied', shop, null, 'shop:backlog', owner, 'create', t(1), 1)
  await change(uuid(33), 'tied', shop, 'shop:backlog', 'shop:in-development', approver, 'move', t(20), 2)
  await change(uuid(31), 'tied', shop, 'shop:in-development', 'shop:refining', owner, 'edit_return', t(20), 3)
  await change(uuid(32), 'tied', shop, 'shop:refining', 'shop:awaiting-approval', owner, 'move', t(20), 4)

  // created_at is the time a transaction STARTED: the later change (version 3) began first.
  await mkCard('skewed', shop, 5, 'shop:ready')
  await change(uuid(60), 'skewed', shop, null, 'shop:backlog', owner, 'create', t(1), 1)
  await change(uuid(61), 'skewed', shop, 'shop:refining', 'shop:ready', owner, 'move', t(3), 3)
  await change(uuid(62), 'skewed', shop, 'shop:backlog', 'shop:refining', owner, 'move', t(5), 2)

  await mkCard('plain', shop, 3, 'shop:backlog')
  await change(uuid(40), 'plain', shop, null, 'shop:backlog', owner, 'create', t(1), 1)
  await mkCard('no-history', shop, 4, 'shop:backlog') // a card with no stage change at all
  await mkCard('odd-card', odd, 1, 'odd:backlog')
  await change(uuid(50), 'odd-card', odd, null, 'odd:backlog', owner, 'create', t(1), 1)
  await change(uuid(51), 'odd-card', odd, 'odd:backlog', 'odd:refining', owner, 'move', t(2), 2)
  await mkCard('arch-card', arch, 1, 'arch:qa-on-pre')
  await change(uuid(70), 'arch-card', arch, null, 'arch:backlog', owner, 'create', t(1), 1)
  await change(uuid(71), 'arch-card', arch, 'arch:in-review', 'arch:qa-on-pre', owner, 'move', t(2), 2)
  return { owner, approver, shop, odd, bare, arch, cards, ids }
}

describe('the thread migration on existing data', () => {
  let box: Throwaway
  let db: postgres.Sql
  let fx: Awaited<ReturnType<typeof seed>>
  let before: { updatedAt: Map<string, string>; versions: Map<string, number>; stageChanges: string }

  beforeAll(async () => {
    expect(BEFORE_THREAD()).toHaveLength(2)
    box = await createThrowawayDatabase(BEFORE_THREAD())
    db = open(box.url)
    fx = await seed(db)
    const cardRows = await db<{ id: string; updated_at: Date; version: number }[]>`select id, updated_at, version from public.cards`
    before = {
      updatedAt: new Map(cardRows.map((c) => [c.id, c.updated_at.toISOString()])),
      versions: new Map(cardRows.map((c) => [c.id, c.version])),
      stageChanges: JSON.stringify(await db`select id, card_id, kind, note, actor_user_id, created_at from public.card_stage_changes order by id`),
    }
    await applyMigration(box.url, THREAD())
  }, 60_000)

  afterAll(async () => {
    await db?.end()
    await box?.drop()
  }, 60_000)

  it('sets the acting role of every stage whose role exists, and nothing else', async () => {
    const rows = await db<{ project: string; key: string; role: string | null }[]>`
      select p.slug as project, s.key, r.key as role
      from public.project_stages s join public.projects p on p.id = s.project_id
      left join public.project_roles r on r.project_id = s.project_id and r.id = s.acting_role_id
      order by p.slug, s.position`
    const byProject = (slug: string) => Object.fromEntries(rows.filter((r) => r.project === slug).map((r) => [r.key, r.role]))
    expect(byProject('shop')).toEqual(Object.fromEntries(DEFAULT_STAGES.map((s) => [s.key, s.actingRole])))
    // 'odd' has only the Product role: Backlog and Refining get it, Done has none.
    expect(byProject('odd')).toEqual({ backlog: 'product', refining: 'product', done: null })
    expect(byProject('bare')).toEqual({})
    // 'arch' has its QA role archived: QA on PRE gets no acting role, the others are as for any project.
    expect(byProject('arch')).toEqual({ ...Object.fromEntries(DEFAULT_STAGES.map((s) => [s.key, s.actingRole])), 'qa-on-pre': null })
  })

  it('copies no archived role into a stage change either', async () => {
    const [row] = await db<{ from_role: string | null; to_role: string | null }[]>`
      select fr.key as from_role, tr.key as to_role from public.card_stage_changes sc
      join public.cards c on c.id = sc.card_id and c.title = 'arch-card'
      left join public.project_roles fr on fr.id = sc.from_role_id left join public.project_roles tr on tr.id = sc.to_role_id
      where sc.kind = 'move'`
    expect(row).toEqual({ from_role: null, to_role: null }) // In review has none; QA is archived
  })

  it('writes one handoff entry per stage change, numbered from 1 in the order of card_version, then created_at, then id', async () => {
    const rows = await db<{ title: string; number: number; id: string; created_at: Date; author: string; kind: string; body: string | null }[]>`
      select c.title, e.number, sc.id, e.created_at, e.author_user_id as author, e.kind, e.body
      from public.card_entries e
      join public.card_stage_changes sc on sc.id = e.stage_change_id
      join public.cards c on c.id = e.card_id
      order by c.title, e.number`
    const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
    const forCard = (title: string) => rows.filter((r) => r.title === title)
    // The history of "full" in the order of its versions (the ids are not in order), and the number of each.
    expect(forCard('full').map((r) => [r.number, r.id])).toEqual([5, 2, 9, 4, 7, 8, 1, 3, 6, 10].map((n, i) => [i + 1, uuid(n)]))
    // Same created_at: the version decides, not the id.
    expect(forCard('tied').map((r) => [r.number, r.id])).toEqual([[1, uuid(30)], [2, uuid(33)], [3, uuid(31)], [4, uuid(32)]])
    // created_at says create, refining->ready, backlog->refining; the versions say create, backlog->refining, refining->ready.
    expect(forCard('skewed').map((r) => [r.number, r.id])).toEqual([[1, uuid(60)], [2, uuid(62)], [3, uuid(61)]])
    expect(forCard('arch-card').map((r) => r.number)).toEqual([1, 2])
    expect(forCard('plain').map((r) => r.number)).toEqual([1])
    expect(forCard('odd-card').map((r) => r.number)).toEqual([1, 2])
    expect(forCard('no-history')).toEqual([])
    for (const r of rows) {
      expect(r.kind).toBe('handoff')
      expect(r.body).toBeNull()
    }
  })

  it("takes each entry's author and time from its stage change", async () => {
    const rows = await db<{ author: string; actor: string; at: Date; sc_at: Date }[]>`
      select e.author_user_id as author, sc.actor_user_id as actor, e.created_at as at, sc.created_at as sc_at
      from public.card_entries e join public.card_stage_changes sc on sc.id = e.stage_change_id`
    expect(rows).toHaveLength(22)
    for (const r of rows) {
      expect(r.author).toBe(r.actor)
      expect(r.at.getTime()).toBe(r.sc_at.getTime())
    }
    // A send-back by the approver is authored by the approver.
    const [sb] = await db<{ author: string }[]>`
      select e.author_user_id as author from public.card_entries e join public.card_stage_changes sc on sc.id = e.stage_change_id where sc.kind = 'send_back'`
    expect(sb!.author).toBe(fx.approver)
  })

  it('sets every counter to the number of entries of its card, and a card without history stays at 0', async () => {
    const rows = await db<{ title: string; last_entry_number: number; n: number }[]>`
      select c.title, c.last_entry_number, (select count(*)::int from public.card_entries e where e.card_id = c.id) as n
      from public.cards c order by c.title`
    expect(Object.fromEntries(rows.map((r) => [r.title, r.last_entry_number]))).toEqual({ full: 10, tied: 4, skewed: 3, plain: 1, 'no-history': 0, 'odd-card': 2, 'arch-card': 2 })
    for (const r of rows) expect(r.last_entry_number).toBe(r.n)
  })

  it('fills the "from" and "to" role of every stage change from the acting roles, null where a stage has none', async () => {
    const rows = await db<{ kind: string; from_stage: string | null; to_stage: string; project: string; from_role: string | null; to_role: string | null }[]>`
      select sc.kind, fs.key as from_stage, ts.key as to_stage, p.slug as project, fr.key as from_role, tr.key as to_role
      from public.card_stage_changes sc
      join public.projects p on p.id = sc.project_id
      left join public.project_stages fs on fs.id = sc.from_stage_id
      join public.project_stages ts on ts.id = sc.to_stage_id
      left join public.project_roles fr on fr.id = sc.from_role_id
      left join public.project_roles tr on tr.id = sc.to_role_id`
    const acting = Object.fromEntries(DEFAULT_STAGES.map((s) => [s.key, s.actingRole]))
    for (const r of rows) {
      if (r.project === 'shop') {
        expect(r.from_role).toBe(r.from_stage ? acting[r.from_stage] : null)
        expect(r.to_role).toBe(acting[r.to_stage])
      }
    }
    const create = rows.find((r) => r.kind === 'create' && r.project === 'shop')!
    expect(create).toMatchObject({ from_role: null, to_role: 'product' })
    const toDone = rows.find((r) => r.to_stage === 'done' && r.project === 'shop')!
    expect(toDone).toMatchObject({ from_stage: 'qa-on-pre', from_role: 'qa', to_role: null })
    const toReview = rows.find((r) => r.to_stage === 'in-review')!
    expect(toReview).toMatchObject({ from_role: 'developer', to_role: null })
    const odd = rows.filter((r) => r.project === 'odd')
    expect(odd.map((r) => [r.from_role, r.to_role])).toContainEqual(['product', 'product'])
  })

  it('changes nothing else: versions, updated_at and the stage changes themselves stay as they were', async () => {
    const cardRows = await db<{ id: string; updated_at: Date; version: number }[]>`select id, updated_at, version from public.cards`
    for (const c of cardRows) {
      expect(c.updated_at.toISOString()).toBe(before.updatedAt.get(c.id))
      expect(c.version).toBe(before.versions.get(c.id))
    }
    const after = JSON.stringify(await db`select id, card_id, kind, note, actor_user_id, created_at from public.card_stage_changes order by id`)
    expect(after).toBe(before.stageChanges)
  })

  it('leaves the append-only trigger of card_stage_changes and the updated_at trigger of cards enabled', async () => {
    const rows = await db<{ tgname: string; tgenabled: string }[]>`
      select tgname, tgenabled from pg_trigger where tgname in ('card_stage_changes_no_update', 'cards_set_updated_at')`
    expect(rows.map((r) => r.tgenabled)).toEqual(['O', 'O'])
    await expect(db`update public.card_stage_changes set note = 'x'`).rejects.toMatchObject({ code: '23001' })
  })

  it('a later pass (steps 9 and 10 again) touches only stage changes that have no entry, and numbers them after newer entries', async () => {
    const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
    const stage = (key: string) => fx.ids[`shop:${key}`]!
    // The previous release wrote these after the migration: they have no entry and no roles. 'plain' also
    // got a newer entry from the new release (a comment, number 2) in between.
    const gap = (id: string, card: string, from: string, to: string, version: number, at: Date) => db`
      insert into public.card_stage_changes (id, card_id, project_id, from_stage_id, to_stage_id, actor_user_id, kind, card_version, created_at)
      values (${id}, ${fx.cards[card]!}, ${fx.shop}, ${stage(from)}, ${stage(to)}, ${fx.owner}, 'move', ${version}, ${at})`
    await gap(uuid(80), 'plain', 'backlog', 'refining', 2, t(40))
    await db`insert into public.card_entries (project_id, card_id, number, kind, author_user_id, body) values (${fx.shop}, ${fx.cards['plain']!}, 2, 'comment', ${fx.owner}, 'newer')`
    await db`update public.cards set last_entry_number = 2 where id = ${fx.cards['plain']!}`
    // Two gap rows on a card with no entry beyond its own: ordered by version, not by created_at.
    await gap(uuid(81), 'no-history', 'backlog', 'refining', 2, t(50))
    await gap(uuid(82), 'no-history', 'refining', 'in-review', 3, t(45))
    const snapshot = async () =>
      JSON.stringify(await db`select id, from_role_id, to_role_id from public.card_stage_changes where id < ${uuid(80)} order by id`)
    const entriesBefore = JSON.stringify(await db`select id, number, card_id from public.card_entries order by id`)
    const rolesBefore = await snapshot()
    const text = readFileSync(new URL(`../../supabase/migrations/${THREAD()}`, import.meta.url), 'utf8')
    await db.unsafe(text.slice(text.indexOf('-- 9. The "from"')))
    // Rows that had entries: untouched (including the ones whose two roles are legitimately null).
    expect(await snapshot()).toBe(rolesBefore)
    const old = JSON.parse(entriesBefore) as { id: string }[]
    const now = await db<{ id: string; number: number; card_id: string }[]>`select id, number, card_id from public.card_entries order by id`
    for (const e of old) expect(now.find((n) => n.id === e.id)).toEqual(old.find((o) => o.id === e.id))
    expect(now).toHaveLength(old.length + 3)
    // The gap rows: numbered after the newer entry of their card, in version order, roles filled.
    const rows = await db<{ id: string; number: number; from_role: string | null; to_role: string | null }[]>`
      select sc.id, e.number, fr.key as from_role, tr.key as to_role
      from public.card_stage_changes sc join public.card_entries e on e.stage_change_id = sc.id
      left join public.project_roles fr on fr.id = sc.from_role_id left join public.project_roles tr on tr.id = sc.to_role_id
      where sc.id >= ${uuid(80)} order by sc.id`
    expect(rows).toEqual([
      { id: uuid(80), number: 3, from_role: 'product', to_role: 'product' },
      { id: uuid(81), number: 1, from_role: 'product', to_role: 'product' },
      { id: uuid(82), number: 2, from_role: 'product', to_role: null }, // 81 has version 2, 82 version 3
    ])
    const counters = await db<{ title: string; n: number }[]>`select title, last_entry_number as n from public.cards where title in ('plain', 'no-history') order by title`
    expect(counters).toEqual([{ title: 'no-history', n: 2 }, { title: 'plain', n: 3 }])
    // And once more: nothing left to do.
    await db.unsafe(text.slice(text.indexOf('-- 9. The "from"')))
    const [again] = await db<{ n: number }[]>`select count(*)::int as n from public.card_entries`
    expect(again!.n).toBe(now.length)
    const [left] = await db<{ n: number }[]>`select count(*)::int as n from public.card_stage_changes c where not exists (select 1 from public.card_entries e where e.stage_change_id = c.id)`
    expect(left!.n).toBe(0)
  })
})

describe('the thread migration on an empty database', () => {
  it('applies to a database with the first two migrations and no rows, and to a fresh one', async () => {
    const box = await createThrowawayDatabase(BEFORE_THREAD())
    try {
      await applyMigration(box.url, THREAD())
      const db = open(box.url)
      try {
        const [n] = await db<{ n: number }[]>`select count(*)::int as n from public.card_entries`
        expect(n!.n).toBe(0)
      } finally {
        await db.end()
      }
    } finally {
      await box.drop()
    }
  }, 60_000)
})

describe('the previous release against the new schema', () => {
  let box: Throwaway
  let db: postgres.Sql

  beforeAll(async () => {
    box = await createThrowawayDatabase()
    db = open(box.url)
  }, 60_000)

  afterAll(async () => {
    await db?.end()
    await box?.drop()
  }, 60_000)

  it('creates a project, roles and stages, a card and every kind of stage change with none of the new columns', async () => {
    // Statements shaped like createProject, createCard, moveCard, approveCard, sendBackCard and the
    // return by an edit before this task: every new column is left out.
    const fx = await seed(db)
    expect(fx.cards['full']).toBeTruthy()
    const [c] = await db<{ last_entry_number: number }[]>`select last_entry_number from public.cards where id = ${fx.cards['full']!}`
    expect(c!.last_entry_number).toBe(0) // the old code leaves the default
    // The old code's own updates: bump with stage and approval columns, and a position-only update.
    await db`update public.cards set version = version + 1, stage_id = ${fx.ids['shop:ready']!}, position = 3,
             approved_by_user_id = ${fx.approver}, approved_at = now(), approved_version = 1 where id = ${fx.cards['full']!}`
    await db`update public.cards set version = version + 1, stage_id = ${fx.ids['shop:refining']!},
             approved_by_user_id = null, approved_at = null, approved_version = null where id = ${fx.cards['full']!}`
    await db`update public.cards set position = 7 where id = ${fx.cards['full']!}`
    await db`update public.project_stages set name = 'Renamed', wip_limit = 5, archived_at = now() where id = ${fx.ids['shop:backlog']!}`
    await db`update public.project_stages set archived_at = null where id = ${fx.ids['shop:backlog']!}`
    // The old code's reads: `select *` of the old column list still works, and a new row is shaped as before.
    const [row] = await db<{ n: number }[]>`select count(*)::int as n from public.card_stage_changes`
    expect(row!.n).toBe(22) // every row the old statements wrote is there
    const written = await db<{ title: string; n: number }[]>`
      select c.title, count(*)::int as n from public.card_stage_changes sc join public.cards c on c.id = sc.card_id group by c.title order by c.title`
    expect(written).toEqual([
      { title: 'arch-card', n: 2 }, { title: 'full', n: 10 }, { title: 'odd-card', n: 2 },
      { title: 'plain', n: 1 }, { title: 'skewed', n: 3 }, { title: 'tied', n: 4 },
    ])
    // Rows written like the old code write them carry no role and none of the four texts, and no entry.
    const [sc] = await db<{ roles: number; texts: number; entries: number }[]>`
      select count(*) filter (where from_role_id is not null or to_role_id is not null)::int as roles,
             count(*) filter (where verified is not null or not_verified is not null or changes_made is not null or next_step is not null)::int as texts,
             (select count(*)::int from public.card_entries) as entries
      from public.card_stage_changes`
    expect(sc).toEqual({ roles: 0, texts: 0, entries: 0 })
    // The updates the old code made went through: the card moved, was approved and un-approved, and the stage was renamed and archived.
    const [card] = await db<{ version: number; position: number; approved_at: Date | null }[]>`select version, position, approved_at from public.cards where id = ${fx.cards['full']!}`
    expect(card).toEqual({ version: 3, position: 7, approved_at: null })
  })
})
