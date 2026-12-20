import type { Segments } from '@/lib/notifications/inbox-page'

/** A sentence with the names in it drawn as text, each in its own `<bdi>` so a right-to-left override in a name cannot reorder the sentence around it. */
export function Sentence({ parts }: { parts: Segments }) {
  // One element around the whole sentence: it is often put inside a flex row (the note's icon and text, the cause line's badges), where
  // each loose part would become an item with a gap of its own.
  return (
    <span className="ao-sentence">
      {parts.map((p, i) =>
        typeof p === 'string' ? (
          <span key={i}>{p}</span>
        ) : (
          <bdi key={i} dir="auto">
            {p.name}
          </bdi>
        ),
      )}
    </span>
  )
}
