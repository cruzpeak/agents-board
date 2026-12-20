import { z } from 'zod'

// Rules for text a person reads as a name: project names, display names, agent kinds.
// One definition, so every name in the app refuses the same invisible tricks.

// Postgres counts characters (code points), JavaScript counts UTF-16 units. The
// first test is only there so a huge string is never spread into an array.
export const tooLong = (value: string, max: number) => value.length > max * 2 || Array.from(value).length > max

/**
 * True when the string has no lone UTF-16 surrogate. Postgres cannot store one (the driver turns it into
 * U+FFFD, and a JSON value holding one is refused), so such text is refused instead.
 */
export const isWellFormed = (value: string) => !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(value)

// Characters that draw nothing but are not whitespace to JavaScript or Postgres: format
// characters (zero-width space, joiners, marks, bidi controls), line and paragraph
// separators, Braille blank, Hangul fillers.
const INVISIBLE = /[\s\p{Cf}\p{Zl}\p{Zp}\p{Zs}\u{2800}\u{3164}\u{115F}\u{1160}\u{FFA0}]/gu
// ZWJ (U+200D) joins emoji sequences and ZWNJ (U+200C) is part of Persian and Indic
// spelling, so both are allowed inside a name. Every other format character is refused,
// the bidi overrides and isolates among them. Tag characters (used in subdivision flags) are too.
const FORMAT_ALLOWED = /[\u{200C}\u{200D}]/gu

/**
 * A trimmed, single-line name of 1 to `max` characters with at least one visible
 * character. `empty` is the message for a missing or blank value; `noun` (default `name`) is
 * the word the other messages use.
 */
export function visibleText(opts: { max: number; empty: string; noun?: string }) {
  const noun = opts.noun ?? 'name'
  return z
    .string({ error: opts.empty })
    .trim()
    .min(1, opts.empty)
    .refine((v) => !tooLong(v, opts.max), `Use ${opts.max} characters or fewer`)
    .refine(isWellFormed, `Use a ${noun} without invalid characters`)
    .refine((v) => !/\p{Cc}/u.test(v), `Use a ${noun} without line breaks or control characters`)
    .refine((v) => !/[\u{E0000}-\u{E007F}]/u.test(v), `Flags made of tag characters are not supported in ${noun}s`)
    .refine((v) => !/[\p{Cf}\p{Zl}\p{Zp}]/u.test(v.replace(FORMAT_ALLOWED, '')), `Use a ${noun} without invisible or direction-changing characters`)
    // A letter, number, punctuation or symbol (emoji included). Marks, variation selectors and the blanks above do not count.
    .refine((v) => /[\p{L}\p{N}\p{P}\p{S}]/u.test(v.replace(INVISIBLE, '')), `Enter a ${noun} with at least one visible character`)
}
