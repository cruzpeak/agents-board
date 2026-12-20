const CUT_CODES = new Set(['25P03', 'CONNECTION_CLOSED', 'CONNECTION_ENDED', 'CONNECTION_DESTROYED'])

/**
 * True when the database closed a transaction (or its connection) under a READ: the idle-in-transaction limit (SQLSTATE 25P03,
 * which kills the connection) or the connection gone with it (the driver's `CONNECTION_*` codes), found through `.cause`. Nothing a
 * read did was written, so the read frame answers 503. Deliberately NOT part of `isDbTimeout`, which the write frame also uses.
 */
export function isReadCut(error: unknown): boolean {
  let e: unknown = error
  for (let i = 0; i < 5 && e && typeof e === 'object'; i++) {
    const err = e as { code?: unknown; cause?: unknown }
    if (typeof err.code === 'string' && CUT_CODES.has(err.code)) return true
    e = err.cause
  }
  return false
}

/** True when Postgres gave up a wait: a lock timeout (55P03) or a statement timeout (57014), found through `.cause`. Pure. */
export function isDbTimeout(error: unknown): boolean {
  let e: unknown = error
  for (let i = 0; i < 5 && e && typeof e === 'object'; i++) {
    const err = e as { code?: unknown; cause?: unknown }
    if (typeof err.code === 'string') return err.code === '55P03' || err.code === '57014'
    e = err.cause
  }
  return false
}
