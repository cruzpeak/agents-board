export type MarkdownLink = {
  /** The address to write: the parsed `URL.href`. */
  href: string
  kind: 'web' | 'mail'
  /** The host of a web address, or the address of a mail link. */
  shown: string
}

/**
 * The one rule for where a link in Markdown may go. Only a web address (`http:` or `https:`, with no user name or
 * password) or a `mailto:` address. A relative, protocol-relative or fragment address does not parse without a base
 * and is refused; so is every other scheme. Entities in the address have been decoded by the parser before this runs.
 */
export function markdownLink(url: string): MarkdownLink | null {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return null
  }
  if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
    if (parsed.username !== '' || parsed.password !== '' || parsed.host === '') return null
    return { href: parsed.href, kind: 'web', shown: parsed.host }
  }
  if (parsed.protocol === 'mailto:') {
    let address: string
    try {
      address = decodeURIComponent(parsed.pathname)
    } catch {
      return null
    }
    if (!/^[^\s@,<>"]+@[^\s@,<>"]+$/.test(address) || /[\p{Cf}\p{Cc}?]/u.test(address)) return null
    // The address and nothing else: no `?cc=` or `subject=`, so what is shown is everything the link does.
    return { href: `mailto:${parsed.pathname}`, kind: 'mail', shown: address }
  }
  return null
}
