// What the owner's inbox page keeps between submits and puts in its address. Pure and browser-safe: the form and the action both import it.

/** The Dismiss form's state: a sentence for a refusal or a failure; a success leaves the page (a redirect), so it has none. */
export type DismissState = { message?: string }

export const emptyDismissState: DismissState = {}

/**
 * Where the inbox is shown after a dismiss: the newest page, with the item the dismissal was about named in the address. The
 * page states only what it reads about that item (`inboxDismissedNote`), never what the address says.
 */
export const inboxDismissedUrl = (slug: string, card: number, entry: number) => `/inbox?dismissed=${encodeURIComponent(slug)}.${card}.${entry}#inbox-status`
