import type { Metadata } from 'next'
import Link from 'next/link'
import { notFound } from 'next/navigation'
import { NewCardForm } from '@/components/board/new-card-form'
import { requireUser } from '@/lib/auth/dal'
import { createCardAction } from '@/lib/cards/actions'
import { boardUrl } from '@/lib/cards/form-state'
import { loadBoard } from '@/lib/cards/loaders'
import { loadProject } from '@/lib/projects/loaders'

type Props = { params: Promise<{ slug: string }> }

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { slug } = await params
  const project = await loadProject(slug)
  return { title: `New card - ${project ? project.name : 'Not found'} - Agents Board` }
}

export default async function NewCardPage({ params }: Props) {
  await requireUser()
  const { slug } = await params
  const board = await loadBoard(slug)
  if (!board.ok) notFound()

  return (
    <div className="flex max-w-xl min-w-0 flex-col gap-6">
      <div className="flex flex-col gap-1">
        <h2 className="text-xl font-semibold tracking-tight">New card</h2>
        <p className="text-sm text-ink-muted">The card starts in Backlog. You can fill in the rest of it later.</p>
      </div>
      {board.canManage ? (
        <NewCardForm action={createCardAction.bind(null, slug)} boardHref={boardUrl(slug)} />
      ) : (
        <p>
          Only the owner can add cards. <Link href={boardUrl(slug)} className="ao-link">Back to the board</Link>
        </p>
      )}
    </div>
  )
}
