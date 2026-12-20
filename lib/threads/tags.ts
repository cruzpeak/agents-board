// Tags in the text of a message (specs/features/threads.md, "Tags"). Pure: it finds the candidates, and
// `lib/threads/data.ts` resolves them against the project's members and roles. A candidate that matches
// nothing stays plain text and stores nothing.
//
// What counts as a tag:
//   - `@` followed by letters, digits, `_` or `-`, case ignored (`@Grok-QA` and `@grok-qa` are the same).
//     A trailing `-` or `_` is punctuation, not part of the tag (`@qa-` is `qa`).
//   - the `@` stands at the start of the text or after a space, a line break or one of `( [ { < " ' , ; : ! ?`, Markdown emphasis (`* _ ~`)
//     or a typographic quote or dash. So `a@b.com` (an email) and `foo@qa` are not tags, `<b>@qa</b>` (raw HTML) is not, and `**@qa**`, `_@qa_` and `~~@qa~~` are.
//   - a letter or digit of any script right after the name makes it no tag (`@josé` is not `jos`): a tag cannot be corrected later.
//   - it is not followed by `/` or `@`, or by `.` and a word character: `@qa.team`, `@qa/x` and `@a@b` are not
//     tags (a domain, a path, a second address), while `@qa.` at the end of a sentence is.
//   - not inside code, as the Markdown parser reads it (`lib/markdown/parse.ts`, the one the page renders with): a
//     fenced block (also inside a quote or a list item, where an unclosed one ends with its container), an indented
//     block, and an inline code span (also across a line break, in a table cell or in link text). Escaped
//     backticks are no code, but the `\`` before the `@` is not in the set above, so `\`@qa\`` is no tag either.
//   - the same candidate twice counts once.

import { codeRanges, parseMarkdown } from '@/lib/markdown/parse'

/** The characters a tag may follow. */
const BEFORE = /[\s([{<"',;:!?*_~‘’“”–—]/
const TOKEN = /[A-Za-z0-9][A-Za-z0-9_-]*/y
const MASK = '\uFFFF'

/**
 * The text with every code block and inline code span replaced by U+FFFF (which never precedes a tag). Same length.
 * What is code is decided by the Markdown parser the page renders with (`lib/markdown/parse.ts`), so a tag is never
 * found in text the page shows as code.
 */
function maskCode(text: string): string {
  let masked = text
  for (const [start, end] of codeRanges(parseMarkdown(text))) {
    masked = masked.slice(0, start) + MASK.repeat(end - start) + masked.slice(end)
  }
  return masked
}

/** The tag candidates of `text`: lowercased, without the `@`, in order of appearance, each once. */
export function findTags(text: string): string[] {
  const s = maskCode(text.replace(/\r\n?/g, '\n'))
  const found: string[] = []
  for (let i = s.indexOf('@'); i !== -1; i = s.indexOf('@', i + 1)) {
    if (i > 0 && !BEFORE.test(s[i - 1]!)) continue
    TOKEN.lastIndex = i + 1
    const m = TOKEN.exec(s)
    if (!m) continue
    const rest = s.slice(i + 1 + m[0].length)
    if (/^[/@]/.test(rest) || /^\.\w/.test(rest) || /^[\p{L}\p{N}]/u.test(rest)) continue
    const tag = m[0].replace(/[-_]+$/, '').toLowerCase()
    if (tag && !found.includes(tag)) found.push(tag)
  }
  return found
}
