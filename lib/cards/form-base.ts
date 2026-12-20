// The version a form posts, as a pure rule (no React, no database). A form with values the server holds (a criterion's text,
// the four links) keeps a BASE: the server values it last adopted and the version they belong to. It posts the base's version,
// never the card's newest one, so a save made on values that are out of date is refused as `stale` instead of overwriting what
// someone else saved. The rule must hold whether or not React happens to remount the form.

/** `values` is null when the form shows values whose server counterpart is not known (see `initialBase`). */
export type FormBase<V extends Record<string, string>> = { values: V | null; version: number }

const same = (a: Record<string, string>, b: Record<string, string>) => {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)])
  for (const key of keys) if (a[key] !== b[key]) return false
  return true
}

/**
 * The base of a form when it mounts. Normally the server's current values and the card's version. But a form that mounts while it
 * shows a REFUSED answer (a server render after a post without JavaScript, or a post sent before the page was hydrated) shows
 * the values of that post, which were typed against the version the post carried (`refusedVersion`), not against the card's
 * current one. If that version is older than the card's, the values the form was showing are unknown: the base is that older
 * version with unknown values (`values: null`). It posts that version, never equals the server's values (so it does not advance
 * by itself), and is refused as `stale` again until the form is clean and adopts the server's (see `nextBase`).
 */
export function initialBase<V extends Record<string, string>>(server: FormBase<V> & { values: V }, refusedVersion: number | undefined): FormBase<V> {
  if (refusedVersion === undefined || refusedVersion >= server.version) return server
  return { values: null, version: refusedVersion }
}

/**
 * The base after the page was drawn again with `server` (the server's current values for this form and the card's version).
 *
 * - The values are equal to the base: nobody changed what this form shows, so the base version advances to the card's
 *   (another form's success in the same tab must not make this form's next save falsely stale).
 * - The values differ (or the base's are unknown) and the form is `clean` (nothing typed since its last answer, no refusal
 *   showing): adopt the server's values and version, so the form shows what is there now (also after its own success).
 * - The values differ (or are unknown) and the form is not clean: keep the base. What the person sees and typed belongs to the
 *   old version, so the save is refused as `stale` and nothing is overwritten.
 *
 * A server version older than the base is ignored. The same object is returned when nothing changes.
 */
export function nextBase<V extends Record<string, string>>(base: FormBase<V>, server: FormBase<V> & { values: V }, clean: boolean): FormBase<V> {
  if (server.version < base.version) return base
  if (base.values !== null && same(base.values, server.values)) return server.version > base.version ? { values: base.values, version: server.version } : base
  return clean ? server : base
}
