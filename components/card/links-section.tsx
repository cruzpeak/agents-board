import { setLinksAction } from '@/lib/cards/actions'
import { safeHref } from '@/lib/cards/card-page'
import type { CardDetail } from '@/lib/cards/data'
import { cardUrl } from '@/lib/cards/form-state'
import { LinksForm } from './action-forms'

/** A stored address: a link only when it is a web address, with the rel a link to another site needs; otherwise plain text. */
function Address({ value }: { value: string }) {
  const href = safeHref(value)
  return href ? (
    <a href={href} target="_blank" rel="noreferrer noopener" className="ao-link">
      {value}
      <span className="sr-only"> (opens in a new tab)</span>
    </a>
  ) : (
    <span>{value}</span>
  )
}

const Empty = () => <span data-empty>Not set</span>

/** Branch, pull request, commit and staging URL. Everyone sees them; someone who may change the card gets the form. */
export function LinksSection({ slug, card, canEdit }: { slug: string; card: CardDetail; canEdit: boolean }) {
  const rows = [
    { label: 'Branch', value: card.branch, node: card.branch ? <code className="font-mono wrap-anywhere">{card.branch}</code> : null },
    { label: 'Pull request', value: card.prUrl, node: card.prUrl ? <Address value={card.prUrl} /> : null },
    { label: 'Commit', value: card.commitSha, node: card.commitSha ? <code className="font-mono wrap-anywhere">{card.commitSha}</code> : null },
    { label: 'Staging URL', value: card.stagingUrl, node: card.stagingUrl ? <Address value={card.stagingUrl} /> : null },
  ]
  return (
    <section className="ao-surface ao-links" aria-labelledby="links-heading">
      <h3 id="links-heading" className="text-base font-semibold">
        Links
      </h3>
      <dl className="ao-linklist">
        {rows.map((r) => (
          <div key={r.label}>
            <dt>{r.label}</dt>
            <dd data-empty={r.node ? undefined : true}>{r.node ?? <Empty />}</dd>
          </div>
        ))}
      </dl>
      {canEdit ? (
        <div>
          <LinksForm
            action={setLinksAction.bind(null, slug, card.number)}
            version={card.version}
            cardHref={cardUrl(slug, card.number)}
            initial={{ branch: card.branch ?? '', prUrl: card.prUrl ?? '', stagingUrl: card.stagingUrl ?? '', commitSha: card.commitSha ?? '' }}
          />
        </div>
      ) : null}
    </section>
  )
}
