// The limits the database enforces (projects_*_check in the migration). Safe to import in the browser.
export const NAME_MAX = 100
export const SLUG_MAX = 40
export const DESCRIPTION_MAX = 2000
/** `/projects/new` is the create page, so a project cannot use it as its address. */
export const RESERVED_SLUGS = ['new'] as const
