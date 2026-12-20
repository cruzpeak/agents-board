import type { DecisionOption } from '@/lib/threads/data'

/**
 * The options of a Decision, in position order, as plain text: the label in bold, the trade-off muted under it (both
 * `dir="auto"`, neither is Markdown). `Recommended` and, once picked, `Picked` are words in a real border (DESIGN.md), so
 * nothing depends on colour. After the text of a Decision was removed its options have no text, and nothing is drawn.
 */
export function DecisionOptions({ options, picked = null }: { options: DecisionOption[]; picked?: number | null }) {
  const shown = options.filter((o) => o.label !== null)
  if (shown.length === 0) return null
  return (
    <ol className="ao-decision-options">
      {shown.map((o) => (
        <li key={o.position} data-picked={o.position === picked || undefined}>
          <p className="ao-decision-line">
            <span className="ao-decision-pos">Option {o.position}</span>
            <strong dir="auto" className="ao-decision-label">
              {o.label}
            </strong>
            {o.recommended ? <span className="ao-badge ao-badge-stage">Recommended</span> : null}
            {o.position === picked ? <span className="ao-badge ao-badge-success">Picked</span> : null}
          </p>
          {o.tradeOff !== null ? (
            <p dir="auto" className="ao-decision-tradeoff">
              {o.tradeOff}
            </p>
          ) : null}
        </li>
      ))}
    </ol>
  )
}
