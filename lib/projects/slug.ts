import { slugify } from '@/lib/format'
import { SLUG_MAX } from './limits'

/** The slug offered for a project name: `slugify`, cut to the slug limit with no trailing hyphen. */
export function suggestSlug(name: string): string {
  return slugify(name).slice(0, SLUG_MAX).replace(/-+$/, '')
}
