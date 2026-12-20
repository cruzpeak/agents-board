import type { Root } from 'mdast'
import { fromMarkdown } from 'mdast-util-from-markdown'
import { gfmAutolinkLiteralFromMarkdown } from 'mdast-util-gfm-autolink-literal'
import { gfmStrikethroughFromMarkdown } from 'mdast-util-gfm-strikethrough'
import { gfmTableFromMarkdown } from 'mdast-util-gfm-table'
import { gfmAutolinkLiteral } from 'micromark-extension-gfm-autolink-literal'
import { gfmStrikethrough } from 'micromark-extension-gfm-strikethrough'
import { gfmTable } from 'micromark-extension-gfm-table'

/**
 * The one Markdown configuration: CommonMark, GFM tables, strikethrough and bare-URL autolinks. Raw HTML is not
 * parsed (`htmlFlow` and `htmlText` are off), so it stays text; `<https://a.example>` is still a link. The input is
 * not altered, so the offsets of the tree index into it.
 *
 * It never throws. Two guards keep a hostile text from costing a second or the stack:
 * - a line that opens more than 100 quotes or list items (a marker is followed by a space or tab) is not parsed:
 *   the text is one plain paragraph, which is also what the page shows and what the tag rules then read;
 * - a text with more than 1,500 emphasis marks (`*`, `~`, and `_` that is not inside a word) is parsed without
 *   emphasis and strikethrough (micromark's `attention` construct is disabled): the matching of unclosed marks is
 *   what grows faster than the text. Lists, code, links and tables stay, so code masking is unchanged.
 */
export function parseMarkdown(text: string): Root {
  if (DEEP.test(text)) return plain(text)
  const calm = (text.match(MARKS)?.length ?? 0) > MAX_MARKS
  try {
    return fromMarkdown(text, {
      extensions: [
        gfmTable(),
        ...(calm ? [] : [gfmStrikethrough()]),
        gfmAutolinkLiteral(),
        { disable: { null: calm ? ['htmlFlow', 'htmlText', 'attention'] : ['htmlFlow', 'htmlText'] } },
      ],
      mdastExtensions: [gfmTableFromMarkdown(), ...(calm ? [] : [gfmStrikethroughFromMarkdown()]), gfmAutolinkLiteralFromMarkdown()],
    })
  } catch {
    // A backstop: it catches any error the parser throws, not only a stack overflow (the guard above does not cover
    // every shape). The text is then plain, and the tag rules follow the plain text.
    return plain(text)
  }
}

/** Emphasis marks: `*`, `~` and `_` that does not sit between two letters or digits (`snake_case` has none). */
const MARKS = /[*~]|(?<![\p{L}\p{N}])_|_(?![\p{L}\p{N}])/gu
const MAX_MARKS = 1500

/** Quote and list markers; a `-`, `*`, `+` or a number counts only when a space or tab follows (not `-----`). */
const DEEP = /^(?:[ \t]*(?:>|(?:[-*+]|\d{1,9}[.)])(?=[ \t]))){100}/m

function plain(text: string): Root {
  return { type: 'root', children: [{ type: 'paragraph', children: [{ type: 'text', value: text }] }] }
}

type Walkable = {
  type: string
  position?: { start: { offset?: number }; end: { offset?: number } }
  children?: Walkable[]
}

/** Source ranges [start, end) of every code block and inline code span, in document order. */
export function codeRanges(root: Root): Array<readonly [number, number]> {
  const out: Array<readonly [number, number]> = []
  // Iterative: the tree can be as deep as the parser managed to build.
  const stack: Walkable[] = [root as Walkable]
  while (stack.length > 0) {
    const node = stack.pop()!
    if (node.type === 'code' || node.type === 'inlineCode') {
      const s = node.position?.start.offset
      const e = node.position?.end.offset
      if (s !== undefined && e !== undefined) out.push([s, e])
      continue
    }
    const kids = node.children ?? []
    for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]!)
  }
  return out
}
