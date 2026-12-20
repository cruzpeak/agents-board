// The segmenter is built once, when this module loads. `initialsOf` is used from Server Components only.
const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' })

/** A letter or a number, and a pictograph (an emoji; a flag is two regional indicators). */
const WORDY = /[\p{L}\p{N}]/u
const PICTOGRAPH = /\p{Extended_Pictographic}|\p{Regional_Indicator}/u

const graphemes = (text: string): string[] => Array.from(segmenter.segment(text), (s) => s.segment)

function firstMatch(text: string, re: RegExp): string {
  for (const { segment } of segmenter.segment(text)) {
    if (re.test(segment)) return segment
  }
  return ''
}

/**
 * Upper-case one grapheme, independent of the server's locale. Some characters grow when upper-cased
 * (ß gives SS, a ligature gives two letters); then the grapheme is kept as it was, so one pick is always one unit.
 */
function upper(grapheme: string): string {
  const up = grapheme.toUpperCase()
  return graphemes(up).length === 1 ? up : grapheme
}

/**
 * The initials a member mark shows: the first grapheme of the first word and of the last word
 * (one when there is one word), upper-cased, at most two. Only words that contain a letter or a
 * number count, so punctuation and emoji are skipped ("Ana 🚀 Gomez" gives AG, "🤖 Helper" gives H).
 * Graphemes, not UTF-16 units, so an accented letter, a Hangul syllable or an emoji is one unit.
 * A pictograph (an emoji or a flag) is used only when the name has no letter or number at all, and
 * then alone: one grapheme, the first. Returns '' when nothing usable is left, and the mark stays
 * an empty glyph.
 */
export function initialsOf(name: string): string {
  const words = name.split(/\s+/u).filter((w) => firstMatch(w, WORDY) !== '')
  if (words.length === 0) return firstMatch(name, PICTOGRAPH)
  const first = upper(firstMatch(words[0] as string, WORDY))
  if (words.length === 1) return first
  const last = upper(firstMatch(words[words.length - 1] as string, WORDY))
  return `${first}${last}`
}
