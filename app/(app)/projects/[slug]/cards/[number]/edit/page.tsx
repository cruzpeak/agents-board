import type { Metadata } from 'next'
import Link from 'next/link'
import { notFound } from 'next/navigation'
import { EditCardForm } from '@/components/card/edit-card-form'
import { requireUser } from '@/lib/auth/dal'
import { editCardAction } from '@/lib/cards/actions'
import { editMode } from '@/lib/cards/card-page'
import { cardUrl } from '@/lib/cards/form-state'
import { loadCard } from '@/lib/cards/loaders'
import { ARCHIVED_MESSAGE } from '@/lib/cards/messages'
import { loadProject } from '@/lib/projects/loaders'

type Props = { params: Promise<{ slug: string; number: string }> }

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { slug, number } = await params
  const [project, card] = await Promise.all([loadProject(slug), loadCard(slug, number)])
  if (!project || !card.ok) return { title: 'Not found - Agents Board' }
  return { title: `Edit #${card.value.number} - ${project.name} - Agents Board` }
}

export default async function EditCardPage({ params }: Props) {
  await requireUser()
  const { slug, number } = await params
  const result = await loadCard(slug, number)
  if (!result.ok) notFound()
  const card = result.value
  const href = cardUrl(slug, card.number)
  const back = (
    <Link href={href} className="ao-link ao-link-target">
      Back to card #{card.number}
    </Link>
  )

  // The page decides nothing about rights on its own: `canManage` is the data layer's answer, and the action refuses anyway.
  if (!result.canManage) {
    return (
      <div className="ao-surface flex max-w-xl flex-col gap-3 p-5">
        <h2 className="text-xl font-semibold tracking-tight">Edit card #{card.number}</h2>
        <p>Only the owner can edit cards.</p>
        <p>{back}</p>
      </div>
    )
  }
  if (card.archivedAt !== null) {
    return (
      <div className="ao-surface flex max-w-xl flex-col gap-3 p-5">
        <h2 className="text-xl font-semibold tracking-tight">Edit card #{card.number}</h2>
        <p>{ARCHIVED_MESSAGE}</p>
        <p>{back}</p>
      </div>
    )
  }

  return (
    <div className="flex max-w-2xl min-w-0 flex-col gap-6">
      <div className="flex flex-col gap-1">
        <p>
          <Link href={href} className="ao-link ao-link-target text-sm">
            <span aria-hidden="true">&larr;</span>Back to card #{card.number}
          </Link>
        </p>
        <h2 className="text-xl font-semibold tracking-tight">Edit card #{card.number}</h2>
        <p dir="auto" className="text-sm text-ink-muted wrap-anywhere">
          {card.title}
        </p>
      </div>
      <EditCardForm
        action={editCardAction.bind(null, slug, card.number)}
        initial={{
          title: card.title,
          type: card.type,
          priority: card.priority ?? '',
          problem: card.problem,
          technicalApproach: card.technicalApproach,
          testPlan: card.testPlan,
          qaPlan: card.qaPlan,
          releaseNotes: card.releaseNotes,
          designNotes: card.designNotes,
          touchesUi: card.touchesUi,
          securityRelevant: card.securityRelevant,
          confirmReturn: false,
        }}
        version={card.version}
        mode={editMode(card.stage.key)}
        stageName={card.stage.name}
        cardHref={href}
      />
    </div>
  )
}
