import 'server-only'
import type { Definition, Nodes, Root, RootContent, TableRow } from 'mdast'
import { Fragment, type ReactElement, type ReactNode } from 'react'
import { markdownLink, type MarkdownLink } from '@/lib/markdown/href'
import { parseMarkdown } from '@/lib/markdown/parse'

// Markdown as React elements, from the parse tree, through an allowlist (docs/tech/markdown.md). There is no HTML string
// anywhere: React escapes every text, raw HTML is never parsed (it is text), and each element and attribute that can
// appear is written in this file. No node data is spread into props.

/** Container nesting (quote and list) deeper than this is shown as its source text. */
export const MAX_DEPTH = 10
/** Any nesting (inline included) deeper than this is shown as its source text, so a hostile text cannot exhaust the stack. */
const MAX_NODE_DEPTH = 40

const ALIGN = { left: 'left', right: 'right', center: 'center' } as const

type Ctx = {
  source: string
  headingLevel: number
  definitions: Map<string, Definition>
  /** Inside a link: an image must not open a second link. */
  inLink: boolean
}

/** A source text with its line breaks kept. */
function lines(text: string): ReactNode[] {
  const out: ReactNode[] = []
  text.split(/\r\n?|\n/).forEach((line, i) => {
    if (i > 0) out.push(<br key={`b${i}`} />)
    out.push(line)
  })
  return out
}

function slice(node: Nodes, ctx: Ctx): string {
  const s = node.position?.start.offset
  const e = node.position?.end.offset
  return s !== undefined && e !== undefined ? ctx.source.slice(s, e) : ''
}

/** The words a node shows, used only to compare a link's text with its address. */
function plain(node: Nodes, depth = 0): string {
  if ('value' in node && typeof node.value === 'string') return node.value
  if ('children' in node && depth < MAX_NODE_DEPTH) return (node.children as Nodes[]).map((c) => plain(c, depth + 1)).join('')
  return ''
}

const bare = (s: string) => s.trim().replace(/^[a-z][a-z0-9+.-]*:(\/\/)?/i, '').replace(/\/+$/, '').toLowerCase()

/** The text of a link is already its address, so no host is added after it. */
function textIsAddress(text: string, original: string, link: MarkdownLink): boolean {
  const t = bare(text)
  return t === bare(original) || t === bare(link.href) || t === link.shown.toLowerCase() || t === bare(link.shown)
}

function Anchor({ link, original, children, label }: { link: MarkdownLink; original: string; children: ReactNode; label: string }) {
  const showHost = !textIsAddress(label, original, link)
  const host = showHost ? <span className="ao-md-host"> (<bdi>{link.shown}</bdi>)</span> : null
  if (link.kind === 'mail') {
    return (
      <>
        <a href={link.href} className="ao-link">
          {children}
        </a>
        {host}
      </>
    )
  }
  return (
    <>
      <a href={link.href} target="_blank" rel="noreferrer noopener" className="ao-link">
        {children}
        <span className="sr-only"> (opens in a new tab)</span>
      </a>
      {host}
    </>
  )
}

function renderChildren(children: Nodes[], ctx: Ctx, depth: number, container: number): ReactNode[] {
  return children.map((child, i) => <RenderNode key={i} node={child} ctx={ctx} depth={depth} container={container} />)
}

const BLOCKS = new Set(['paragraph', 'heading', 'thematicBreak', 'blockquote', 'list', 'listItem', 'code', 'table', 'definition', 'html'])

/** What was typed, as text: in a paragraph when the node is a block, in place when it is inline. */
function Fallback({ node, ctx }: { node: Nodes; ctx: Ctx }) {
  const text = lines(slice(node, ctx))
  return BLOCKS.has(node.type) ? <p>{text}</p> : <>{text}</>
}

function RenderNode({ node, ctx, depth, container }: { node: Nodes; ctx: Ctx; depth: number; container: number }): ReactElement | null {
  if (depth > MAX_NODE_DEPTH || (container >= MAX_DEPTH && (node.type === 'blockquote' || node.type === 'list'))) {
    return <Fallback node={node} ctx={ctx} />
  }
  const next = depth + 1
  const kids = (n: { children: unknown[] }, c = container) => renderChildren(n.children as Nodes[], ctx, next, c)
  switch (node.type) {
    case 'root':
      return <>{kids(node)}</>
    case 'paragraph':
      return <p>{kids(node)}</p>
    case 'heading': {
      const level = Math.min(ctx.headingLevel + node.depth - 1, 6)
      const Tag = `h${level}` as 'h3' | 'h4' | 'h5' | 'h6'
      return <Tag>{kids(node)}</Tag>
    }
    case 'thematicBreak':
      return <hr />
    case 'blockquote':
      return <blockquote>{kids(node, container + 1)}</blockquote>
    case 'list': {
      const items = kids(node, container + 1)
      return node.ordered ? <ol {...(node.start !== null && node.start !== undefined && node.start !== 1 ? { start: node.start } : {})}>{items}</ol> : <ul>{items}</ul>
    }
    case 'listItem': {
      if (node.spread) return <li>{kids(node)}</li>
      // A tight item shows its paragraphs without the paragraph box.
      return (
        <li>
          {node.children.map((child, i) =>
            child.type === 'paragraph' ? (
              <Fragment key={i}>{renderChildren(child.children, ctx, next + 1, container)}</Fragment>
            ) : (
              <RenderNode key={i} node={child} ctx={ctx} depth={next} container={container} />
            ),
          )}
        </li>
      )
    }
    case 'code':
      return (
        <pre>
          <code>{node.value}</code>
        </pre>
      )
    case 'inlineCode':
      return <code>{node.value}</code>
    case 'emphasis':
      return <em>{kids(node)}</em>
    case 'strong':
      return <strong>{kids(node)}</strong>
    case 'delete':
      return <del>{kids(node)}</del>
    case 'break':
      return <br />
    case 'text':
      return <>{lines(node.value)}</>
    case 'link':
      return renderLink(node.url, node, ctx, next)
    case 'linkReference': {
      const def = ctx.definitions.get(node.identifier)
      // A reference to a missing or refused definition shows what was typed.
      return def && markdownLink(def.url) ? renderLink(def.url, node, ctx, next) : <Fallback node={node} ctx={ctx} />
    }
    case 'image':
      return renderImage(node.url, node.alt, ctx, node)
    case 'imageReference': {
      const def = ctx.definitions.get(node.identifier)
      if (!def || !markdownLink(def.url)) return <Fallback node={node} ctx={ctx} />
      return renderImage(def.url, node.alt, ctx, node)
    }
    case 'definition':
      // A definition is hidden only when it is a usable address; anything else (a refused address, a footnote, a
      // relative path) is shown as typed.
      return markdownLink(node.url) ? null : <Fallback node={node} ctx={ctx} />
    case 'table':
      return (
        <div className="ao-md-table" role="region" aria-label="Table" tabIndex={0}>
          <table>
            <thead>{node.children.slice(0, 1).map((row, i) => renderRow(row, node.align, ctx, next, true, i))}</thead>
            {node.children.length > 1 ? (
              <tbody>{node.children.slice(1).map((row, i) => renderRow(row, node.align, ctx, next, false, i))}</tbody>
            ) : null}
          </table>
        </div>
      )
    default:
      // `html` (it is never produced; this is defensive) and every other type: what was typed, as text.
      return <Fallback node={node} ctx={ctx} />
  }
}

function renderRow(row: TableRow, align: ('left' | 'right' | 'center' | null)[] | null | undefined, ctx: Ctx, depth: number, head: boolean, key: number) {
  return (
    <tr key={key}>
      {row.children.map((cell, i) => {
        const a = align?.[i]
        const style = a && ALIGN[a] ? { textAlign: ALIGN[a] } : undefined
        const inner = renderChildren(cell.children as Nodes[], ctx, depth + 1, 0)
        return head ? (
          <th key={i} scope="col" style={style}>
            {inner}
          </th>
        ) : (
          <td key={i} style={style}>
            {inner}
          </td>
        )
      })}
    </tr>
  )
}

function renderLink(url: string, node: Nodes & { children: unknown[] }, ctx: Ctx, depth: number): ReactElement {
  const inner = renderChildren(node.children as Nodes[], { ...ctx, inLink: true }, depth, 0)
  const link = markdownLink(url)
  if (!link || ctx.inLink) return <>{inner}</>
  return (
    <Anchor link={link} original={url} label={plain(node)}>
      {inner}
    </Anchor>
  )
}

function renderImage(url: string, alt: string | null | undefined, ctx: Ctx, node: Nodes): ReactElement {
  const link = ctx.inLink ? null : markdownLink(url)
  const text = alt && alt.trim() !== '' ? alt : link ? url : ''
  // No address to link and no words to show: what was typed.
  if (text === '') return <Fallback node={node} ctx={ctx} />
  return (
    <span className="ao-md-image">
      <span className="ao-md-image-label">Image:</span> {link ? <Anchor link={link} original={url} label={text}>{text}</Anchor> : text}
    </span>
  )
}

function collectDefinitions(node: Nodes, into: Map<string, Definition>, depth = 0) {
  if (node.type === 'definition') {
    if (!into.has(node.identifier)) into.set(node.identifier, node)
    return
  }
  // Below the depth the renderer shows, nothing is rendered as a link, so nothing is needed.
  if ('children' in node && depth < MAX_NODE_DEPTH) for (const child of node.children as Nodes[]) collectDefinitions(child, into, depth + 1)
}

const hasContent = (root: Root) => root.children.some((c: RootContent) => c.type !== 'definition' || !markdownLink(c.url))

/**
 * Card text as safe Markdown (docs/tech/markdown.md). `headingLevel` is the level a `#` heading gets; each deeper level adds
 * one, up to `h6`. Server only: the parser and this renderer never reach the browser.
 */
export function Markdown({ text, headingLevel }: { text: string; headingLevel: 3 | 4 | 5 | 6 }): ReactElement {
  const root = parseMarkdown(text)
  // Nothing typed is hidden: a tree with nothing to show (only link definitions) shows the source.
  if (!hasContent(root)) {
    return (
      <div className="ao-md" dir="auto">
        <p>{lines(text)}</p>
      </div>
    )
  }
  const definitions = new Map<string, Definition>()
  collectDefinitions(root, definitions)
  const ctx: Ctx = { source: text, headingLevel, definitions, inLink: false }
  return (
    <div className="ao-md" dir="auto">
      {renderChildren(root.children, ctx, 1, 0)}
    </div>
  )
}
