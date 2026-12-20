'use client'

import { useEffect, useRef, type ReactNode } from 'react'

/**
 * A sentence the page states after a write that left the page (an edit, a removed criterion): a neutral fact built on
 * the server from the card as just read (`savedNote`, `removedNote`), in the information look. The write's button is
 * gone after the redirect, so focus would fall to the top of the document; it moves here once, on arrival. The
 * address ends in the element's id, so without scripts the browser scrolls here and the next Tab starts from here.
 * It is a status, so a screen reader announces it when the page is re-rendered with it.
 */
export function StatusNote({ id, message, resultKey, children }: { id: string; message: string; resultKey: string; children?: ReactNode }) {
  const ref = useRef<HTMLParagraphElement>(null)
  useEffect(() => {
    ref.current?.focus()
  }, [resultKey])
  return (
    <p id={id} ref={ref} tabIndex={-1} role="status" className="ao-callout ao-callout-info wrap-anywhere">
      {children ?? message}
    </p>
  )
}
