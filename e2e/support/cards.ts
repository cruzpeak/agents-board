import postgres from 'postgres'
import { assertLocalStack } from './local-stack.ts'
import { insertStageChange } from './stage-change.ts'

export type SeedCard = {
  title: string
  /** A stage key; default `backlog`. */
  stage?: string
  type?: 'feature' | 'bug' | 'chore' | 'content'
  priority?: 'high' | 'medium' | 'low' | null
  blockedReason?: string
  /** Approved by the owner (for a card in an approved stage). */
  approved?: boolean
  /** The six texts, by their names on the card (`problem`, `technicalApproach`, `testPlan`, `qaPlan`, `releaseNotes`, `designNotes`). */
  texts?: Partial<Record<'problem' | 'technicalApproach' | 'testPlan' | 'qaPlan' | 'releaseNotes' | 'designNotes', string>>
  touchesUi?: boolean
  securityRelevant?: boolean
  /** Acceptance criteria, numbered AC1, AC2 and so on in this order. */
  criteria?: string[]
  archived?: boolean
}

/**
 * Puts cards on a project's board with plain SQL, on the local stack only, for tests that need a
 * board no person would build by hand (thirty cards in one column, a blocked card, a very long
 * title). The cards are numbered after the project's last one. No audit or history rows are
 * written: a test that needs the real write path makes its cards through the screen instead.
 * Returns the numbers given.
 */
export async function seedCards(slug: string, cards: SeedCard[]): Promise<number[]> {
  assertLocalStack()
  const sql = postgres(process.env.POSTGRES_URL_NON_POOLING as string, { prepare: false, max: 1, connect_timeout: 10, onnotice: () => {} })
  try {
    return await sql.begin(async (tx) => {
      const [project] = await tx<{ id: string; last: number }[]>`select id, last_card_number as last from public.projects where slug = ${slug} for update`
      if (!project) throw new Error(`no project ${slug}`)
      const [owner] = await tx<{ id: string }[]>`select id from public.users where is_owner`
      const stages = await tx<{ id: string; key: string }[]>`select id, key from public.project_stages where project_id = ${project.id}`
      const positions = new Map<string, number>()
      const numbers: number[] = []
      let number = project.last
      for (const card of cards) {
        const stage = stages.find((s) => s.key === (card.stage ?? 'backlog'))
        if (!stage) throw new Error(`no stage ${card.stage}`)
        number += 1
        const position = positions.get(stage.id) ?? (await tx<{ next: number }[]>`select coalesce(max(position) + 1, 0) as next from public.cards where stage_id = ${stage.id}`)[0]!.next
        positions.set(stage.id, position + 1)
        await tx`
          insert into public.cards (project_id, number, title, type, priority, stage_id, position, blocked_reason, blocked_at, created_by_user_id,
            approved_by_user_id, approved_at, approved_version,
            problem, technical_approach, test_plan, qa_plan, release_notes, design_notes, touches_ui, security_relevant,
            last_criterion_number, archived_at)
          values (${project.id}, ${number}, ${card.title}, ${card.type ?? 'feature'}, ${card.priority ?? null}, ${stage.id}, ${position},
            ${card.blockedReason ?? null}, ${card.blockedReason ? tx`now()` : null}, ${owner!.id},
            ${card.approved ? owner!.id : null}, ${card.approved ? tx`now()` : null}, ${card.approved ? 1 : null},
            ${card.texts?.problem ?? ''}, ${card.texts?.technicalApproach ?? ''}, ${card.texts?.testPlan ?? ''}, ${card.texts?.qaPlan ?? ''},
            ${card.texts?.releaseNotes ?? ''}, ${card.texts?.designNotes ?? ''}, ${card.touchesUi ?? false}, ${card.securityRelevant ?? false},
            ${card.criteria?.length ?? 0}, ${card.archived ? tx`now()` : null})`
        if (card.approved) {
          // An approval has its history row, so the page can say who approved, and its handoff entry, like a real approval.
          const awaiting = stages.find((x) => x.key === 'awaiting-approval')
          const [row] = await tx<{ id: string }[]>`select id from public.cards where project_id = ${project.id} and number = ${number}`
          await insertStageChange(tx, { cardId: row!.id, projectId: project.id, fromStageId: awaiting!.id, toStageId: stage.id, actorId: owner!.id, kind: 'approve', cardVersion: 1 })
        }
        for (const [i, text] of (card.criteria ?? []).entries()) {
          await tx`
            insert into public.card_acceptance_criteria (card_id, number, text, position)
            values ((select id from public.cards where project_id = ${project.id} and number = ${number}), ${i + 1}, ${text}, ${i})`
        }
        numbers.push(number)
      }
      await tx`update public.projects set last_card_number = ${number} where id = ${project.id}`
      return numbers
    })
  } finally {
    await sql.end({ timeout: 5 })
  }
}

/**
 * Archives a project's stages (all of them, or only the given keys) with plain SQL, on the local stack
 * only: the screen has no way to do it, and a project made before boards existed has none.
 */
export async function archiveStages(slug: string, keys?: string[]): Promise<void> {
  assertLocalStack()
  const sql = postgres(process.env.POSTGRES_URL_NON_POOLING as string, { prepare: false, max: 1, connect_timeout: 10, onnotice: () => {} })
  try {
    await sql`
      update public.project_stages set archived_at = now()
      where project_id = (select id from public.projects where slug = ${slug})
        and (${keys === undefined} or key = any(${keys ?? []}))`
  } finally {
    await sql.end({ timeout: 5 })
  }
}

/** Where a card is, and whether it is approved, read straight from the database. */
export async function cardState(slug: string, number: number): Promise<{ stage: string; approved: boolean; archived: boolean }> {
  assertLocalStack()
  const sql = postgres(process.env.POSTGRES_URL_NON_POOLING as string, { prepare: false, max: 1, connect_timeout: 10, onnotice: () => {} })
  try {
    const [row] = await sql<{ stage: string; approved: boolean; archived: boolean }[]>`
      select s.key as stage, c.approved_by_user_id is not null as approved, c.archived_at is not null as archived
      from public.cards c join public.projects p on p.id = c.project_id
      join public.project_stages s on s.project_id = c.project_id and s.id = c.stage_id
      where p.slug = ${slug} and c.number = ${number}`
    if (!row) throw new Error(`no card ${number} in ${slug}`)
    return row
  } finally {
    await sql.end({ timeout: 5 })
  }
}

/**
 * Changes a card behind the screen's back, as another person or tab would: moves it to a stage (approving it
 * for an approved stage) and/or archives it. Plain SQL on the local stack; the version is bumped as a real change would.
 */
export async function changeCardElsewhere(slug: string, number: number, change: { stage?: string; approved?: boolean; archive?: boolean }): Promise<void> {
  assertLocalStack()
  const sql = postgres(process.env.POSTGRES_URL_NON_POOLING as string, { prepare: false, max: 1, connect_timeout: 10, onnotice: () => {} })
  try {
    const [project] = await sql<{ id: string }[]>`select id from public.projects where slug = ${slug}`
    const [owner] = await sql<{ id: string }[]>`select id from public.users where is_owner`
    if (change.stage) {
      const [stage] = await sql<{ id: string }[]>`select id from public.project_stages where project_id = ${project!.id} and key = ${change.stage}`
      await sql`
        update public.cards set stage_id = ${stage!.id}, version = version + 1,
          approved_by_user_id = ${change.approved ? owner!.id : null}, approved_at = ${change.approved ? sql`now()` : null},
          approved_version = ${change.approved ? sql`version` : null}
        where project_id = ${project!.id} and number = ${number}`
    }
    if (change.archive) {
      await sql`update public.cards set archived_at = now(), version = version + 1 where project_id = ${project!.id} and number = ${number}`
    }
  } finally {
    await sql.end({ timeout: 5 })
  }
}

/** Archives a project behind a page's back, as another person would, so the next post meets a project that is gone. Plain SQL on the local stack. */
export async function archiveProjectElsewhere(slug: string): Promise<void> {
  assertLocalStack()
  const sql = postgres(process.env.POSTGRES_URL_NON_POOLING as string, { prepare: false, max: 1, connect_timeout: 10, onnotice: () => {} })
  try {
    await sql`update public.projects set archived_at = now() where slug = ${slug}`
  } finally {
    await sql.end({ timeout: 5 })
  }
}

/** A card's title and version, and the text of one criterion, read straight from the database. */
export async function cardRow(slug: string, number: number, criterion?: number): Promise<{ title: string; version: number; criterion: string | null }> {
  assertLocalStack()
  const sql = postgres(process.env.POSTGRES_URL_NON_POOLING as string, { prepare: false, max: 1, connect_timeout: 10, onnotice: () => {} })
  try {
    const [row] = await sql<{ title: string; version: number; criterion: string | null }[]>`
      select c.title, c.version,
        (select text from public.card_acceptance_criteria k where k.card_id = c.id and k.number = ${criterion ?? 0}) as criterion
      from public.cards c join public.projects p on p.id = c.project_id
      where p.slug = ${slug} and c.number = ${number}`
    if (!row) throw new Error(`no card ${number} in ${slug}`)
    return row
  } finally {
    await sql.end({ timeout: 5 })
  }
}

/** Changes a card's title, and optionally a criterion's text, behind a page's back, as another tab would; the version is bumped as a real change would. */
export async function editCardElsewhere(slug: string, number: number, change: { title?: string; criterion?: { number: number; text: string } }): Promise<void> {
  assertLocalStack()
  const sql = postgres(process.env.POSTGRES_URL_NON_POOLING as string, { prepare: false, max: 1, connect_timeout: 10, onnotice: () => {} })
  try {
    await sql.begin(async (tx) => {
      const [card] = await tx<{ id: string }[]>`
        select c.id from public.cards c join public.projects p on p.id = c.project_id where p.slug = ${slug} and c.number = ${number}`
      if (change.criterion) {
        await tx`update public.card_acceptance_criteria set text = ${change.criterion.text} where card_id = ${card!.id} and number = ${change.criterion.number}`
      }
      await tx`update public.cards set title = ${change.title ?? tx`title`}, version = version + 1 where id = ${card!.id}`
    })
  } finally {
    await sql.end({ timeout: 5 })
  }
}
