---
type: architecture
status: active
owner: tech-lead
updated: 2026-12-09
---

# Markdown

The six texts of a card and each acceptance criterion are written in Markdown and shown rendered (spec section 6, decision 22). Everything typed is untrusted: agents write it as well as people. This page is the contract of the renderer; the thread's messages and handoff fields (T6) and the decision context (T7) reuse it.

Stays plain text: the title, the blocked reason, the board, every heading and name in the thread, and stage and role names. The five texts of a handoff (summary, what was verified, what was not, what was changed, next step) are Markdown, rendered in the thread with headings from h5.

## Where it lives

| File | Purpose |
| --- | --- |
| `lib/markdown/parse.ts` | `parseMarkdown(text)`: the one configuration. `codeRanges(root)`: the source ranges of every code block and inline code span. Pure, no React, no `server-only` |
| `lib/markdown/href.ts` | `markdownLink(url)`: the one rule for where a link may go |
| `components/markdown.tsx` | `<Markdown text headingLevel />`: the allowlist renderer. Has `import 'server-only'`: the parser and the renderer never reach the browser |
| `lib/markdown/corpus.ts` | The raw-HTML corpus the tests share |

## Configuration

`mdast-util-from-markdown` (micromark) with three GFM pieces added one by one: tables, strikethrough and bare-URL autolinks. Not the umbrella `micromark-extension-gfm`: it brings footnotes (ids that would collide across the many Markdown blocks of one page), task lists and the tag filter. Packages are pinned exactly (see `package.json`); bump them only together with the agreement table in `lib/threads/tags-markdown.test.tsx`, because the tag rule depends on where the parser puts code.

Raw HTML is switched off in the parser (`{ disable: { null: ['htmlFlow', 'htmlText'] } }`), so it is ordinary text and there is never an `html` node. `<https://a.example>` still works (the autolink construct is separate). The renderer also shows an `html` node, if one ever appeared, as source text.

There is no HTML string anywhere and no `dangerouslySetInnerHTML`: the renderer maps node types to React elements, and React escapes all text. Every element and attribute that can appear is written in `components/markdown.tsx`. No node data is spread into props.

`parseMarkdown` never throws, and two guards keep a hostile text from costing a second or the stack. (1) A line that opens more than 100 quotes or list items is not parsed (a `-`, `*`, `+` or number counts as a list marker only when a space or tab follows, so a line of `-----` or `*****`, even inside a fence, is fine): the whole text is one plain paragraph. (2) A text with more than 1,500 emphasis marks (`*`, `~`, and `_` that is not between two letters or digits) is parsed once, with a configuration chosen beforehand that has micromark's `attention` construct disabled and no strikethrough extension (there is no second parse) (checked: emphasis then stays as typed and `_*a` repeated parses in milliseconds): lists, code, links and tables stay, so honest long texts keep their formatting and code masking is unchanged; only emphasis and strikethrough are lost. The `catch` in `parseMarkdown` is a backstop for any parser error, not only a stack overflow: the text is then one plain paragraph.

## What is shown

Headings, paragraphs, bold, italic, strikethrough, inline code, code blocks, lists (a numbered list keeps its start), quotes, rules, tables, links and images (as links). `#` becomes the caller's `headingLevel` (4 on the card page, under the section's h3), each deeper level one more, capped at h6. Headings get no `id`. A line break inside a paragraph is a `<br>` (decision D1): texts written as plain text keep their lines. A code block's language and meta are ignored. Indented code blocks stay (D10). `[x]` is text and footnotes are text (D5).

If the tree shows nothing (the text is only usable link definitions), the source is shown as text. Nothing typed is hidden: a definition is hidden only when its address passes `markdownLink`; any other (`./README.md`, `javascript:`, a footnote `[^1]: note`) is shown as typed, and a link or image reference whose definition is missing or refused shows its source. An image with an unsafe address and no alt text shows its source.

## Safety rules

Each one has a named test in `components/markdown.test.tsx`, `lib/markdown/href.test.ts` or `lib/markdown/parse.test.ts`, and `e2e/markdown.spec.ts` checks them in a browser, with JavaScript on and off.

- **Raw HTML is text.** `<script>`, `<img onerror>`, `<iframe>`, `<svg onload>`, `<style>`, comments, CDATA, in a paragraph, a list item, a quote and a table cell, show as the typed characters. The markup never contains `<script`, `<style`, `<img`, `<iframe`, `<object`, `<embed`, `<svg`, `<math`, `<form`, `<input`, `<link`, `<meta`, `<base` or `<details`, and no event attribute.
- **Links** (`markdownLink`): `new URL(url)` with no base, and only `http:` or `https:` with no user name or password, or `mailto:` with one address and no format (bidi, zero-width) or control characters and no `?` in the decoded address (the real query is dropped first). The written `href` is `url.href` for a web link, and `mailto:` plus the address alone for a mail link (no `?cc=`, `subject=` or other header, so what is shown is everything the link does). Everything else (`javascript:` in any case or spelling, `data:`, `vbscript:`, `file:`, `ftp:`, `tel:`, `sms:`, `intent:`, `chrome:`, `//host`, `/path`, `?q`, `#frag`, `https://user@host`) renders as its text, with no `<a>`. A reference definition holding `javascript:` is the same.
- **Link attributes.** A web link has `target="_blank"`, `rel="noreferrer noopener"` and a visually hidden " (opens in a new tab)" (as in the links section of the card). A mail link has neither. A link's title is dropped.
- **The host after a link** (D3). When the link's text is not its own address, the host (or the mail address) follows in muted text: `docs (github.com)`. It defeats `[github.com](https://evil.example)`. It is wrapped in `<bdi>` and the link and the host have `unicode-bidi: isolate`, so a right-to-left override in the link text cannot reorder it.
- **Images** never make an `<img>` and never a request. `![alt](url)` shows "Image:" and a link whose text is the alt text (the address when the alt is empty); an unsafe address leaves "Image: alt" as text. Reference images are the same. An image inside a link is its alt text only (no link in a link).
- **A web address inside HTML shown as text** becomes a normal link like any bare address (`<img src="https://a.example/p.png">` shows the text with a link on the address; for `<iframe src="https://a.example/f">` the link also takes the closing `">`, so its href ends in `%22%3E`). It is still only `http` or `https`, and no `<img>` or `<iframe>` exists.
- **Autolinks.** `<https://a.example>`, `https://a.example/x` and `www.a.example` (given `http://`) and `a@b.example` (`mailto:`) are links. `<javascript:x>` is text.
- **Entities and case.** `&lt;script&gt;` and `&#60;script&#62;` show as the text `<script>`. `HTTPS://A.EXAMPLE` is allowed and written normalised.
- **Elements and attributes.** The elements are `div`, `p`, `h4` to `h6` (or `h3` to `h6`), `hr`, `blockquote`, `ul`, `ol`, `li`, `pre`, `code`, `em`, `strong`, `del`, `br`, `a`, `span`, `bdi` and the table elements (a test checks the element names over a full sample). The attributes the renderer may set are a closed list that a test checks too: `href` (vetted), `rel`, `target`, `start`, `style` (only `text-align` from the fixed map left, right, center), `class` (constants), `dir`, `tabindex`, `role` and `aria-label` (constants, on the table wrapper) and `scope` (on `th`).
- **Nesting and size.** Quotes and lists nested more than `MAX_DEPTH = 10` show that subtree's source as text. Any node nested more than 40 deep is shown as source text too, so a hostile text cannot exhaust the stack. Pathological 10,000-character inputs (`>`, `- `, `[`, `*a`, `_*a`, backticks, `<`, `|`, `&#` repeated) render and are searched for tags in under a second.

## Tags and code

`findTags` (`lib/threads/tags.ts`) masks the source ranges of every `code` and `inlineCode` node of `parseMarkdown(text)` and applies its own rules (what may precede `@`, the token, what may follow) to the rest. The tag rule and the page therefore agree on what is code, by construction:

- An `@` the page shows inside `<code>` or `<pre>` is never a tag.
- An `@` shown as text is a tag exactly when the rules accept it, read on the source. So an escaped `` \`@qa\` `` is no tag (the backtick is not in the set of characters a tag may follow): conservative, and documented.
- A fence inside a quote or a list item, an unclosed fence (it ends with its container), an indented block, a code span across a line break, and code in a table cell or in link text are all code for both.
- Code inside a link reference whose definition is missing or refused (``[`x @qa`][r]`` with `[r]: ./rel`) is shown as source text and is still not tagged.
- Known exception: code nested deeper than `MAX_DEPTH` (quotes and lists, 10) or than `MAX_NODE_DEPTH` (any node, 40) is shown as source text and is still not tagged.
- A text the parser cannot handle (stack exhausted) is one plain paragraph and tags follow the plain rules.

`lib/threads/tags-markdown.test.tsx` is the agreement table.

## Decisions

`docs/product/decisions.md` decision 25: settled 2026-12-08 while building milestone 3; accepted by the owner when the close-out is merged.

| # | Decision |
| --- | --- |
| D1 | A single line break shows as a line break (GitHub-comment style, not strict CommonMark) |
| D2 | Web links open in a new tab with `rel="noreferrer noopener"` |
| D3 | A link whose text is not its address shows the host (or mail address) after it |
| D4 | Relative, `#` and protocol-relative links are text. `#mN` citations between entries are not links yet (carried: `specs/SPEC.md`, section 14, "Carried forward from milestone 3") |
| D5 | Task lists and footnotes are not rendered |
| D6 | Addresses with a user name or password are text |
| D7 | A one-line Markdown hint in the edit form |
| D8 | An image shows as "Image:" followed by a link with the alt text |
| D9 | Strikethrough and bare-URL or email autolinks are on |
| D10 | Indented code blocks stay (CommonMark) |

## What the later tasks reuse

`<Markdown text headingLevel>` renders, today, a card's texts and criteria, the thread's messages and handoff texts (each under its own heading level) and a Decision's context, on the card page and the Decisions page; a Decision's option lines stay plain. `parseMarkdown` and `codeRanges` are what `findTags` reads. A later milestone reuses the same component for whatever text it adds (QA verdicts and roadmap threads in milestone 6), and would change it for images when attachments exist (milestone 4). Existing card texts change look on deploy, with no migration: lines starting `#`, `1)` or `-`, `*emphasis*` and four-space indents now render as Markdown.
