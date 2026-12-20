# Visual design

The tokens live in `app/globals.css`. This file says what they are for. `tests/contrast.test.ts` reads the palette from that CSS and checks the contrast of the pairs listed below, in both themes. `e2e/design.spec.ts` guards the cascade, forced colours, the current tab, the tablet width, the board's edges, focus and Move control states, and the card page's focus, forced-colours look and width.

## The idea

Agents Board is one person working with a crew of agents, so the interface keeps two kinds of member visibly apart and everything else quiet. A person is a **round** glyph in plum; an agent is a **rounded square** in teal. The same two shapes make the logo (a circle overlapping a square), the glyph at the head of each member, and, later, the author mark on a chat message and the assignee on a card. Neither colour is the brand blue: that one means "you can act here" (primary actions, focus, selection, the current place, links), so a person or an agent dot can never be mistaken for something selected or clickable.

The rest is a calm, cool grey workbench with white sheets on it, flat and bordered, so a dense board can sit on it without fighting for attention. Dark is a first-class theme chosen by `prefers-color-scheme`, not an inverted copy.

## Type

System fonts only (nothing is downloaded, no licence to carry): `ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, ...` and `ui-monospace, "SF Mono", Menlo, Consolas, ...` for handles, slugs and anything the machine reads (`--font-sans`, `--font-mono`).

| Use | Size | Weight |
| --- | --- | --- |
| Page title (h1) | 1.5rem; the project title and sign-in 1.875rem | 600, tracking -0.012em |
| Section title (h2) | 1.125rem | 600 |
| Item title (h3) | 1rem | 600 |
| Body | 0.9375rem, line height 1.55 | 400 |
| Label, helper | 0.8125 to 0.875rem | 600 for labels, 400 for helpers |
| Meta: timestamps, counts, "Current", ids (`text-meta`) | 0.75rem, line height 1.125rem | 400 to 600 |

Text is sentence case and never all capitals. Lines stay under 80 characters because pages cap their width (forms 36rem, content 42rem; lists use the shell's 64rem; the board is as wide as the window and its columns are 16.5rem). Numbers that line up (counts, durations, timestamps) use `tabular-nums` on the element; the body does not set font features, so that utility works.

## Colour

Named for what they do, in `:root` (light) and the dark media block. Utilities: `bg-surface`, `text-ink-muted`, `border-line` and so on. No raw colours in components.

### Depth

One order in both themes, from furthest to nearest: **sunken** (a well), **canvas** (the page), **surface** (a sheet), **raised** (something that floats). Nearer is lighter in both themes, so a board can be a sunken column holding surface cards and the cards are always lighter than their column. `tests/contrast.test.ts` fails if the order breaks.

| Token | Light | Dark | Use |
| --- | --- | --- | --- |
| `sunken` | #e6e9ef | #080a0e | board columns, read-only and pending fields, a disabled member |
| `canvas` | #f3f4f7 | #0e1117 | the page |
| `surface` | #ffffff | #171c25 | cards, fields, the header |
| `raised` | #ffffff | #222937 | menus and anything that floats |

### Text, lines, accent, people

| Token | Light | Dark | Use |
| --- | --- | --- | --- |
| `ink` | #12151c | #e9ecf2 | text |
| `ink-muted` | #4a5365 | #9ba5b7 | secondary text, helper text |
| `line` | #d3d8e1 | #2a313d | separators inside a sheet (decoration only) |
| `line-strong` | #7b8597 | #6d788b | the edge of anything with meaning: controls, disclosure rows, a disabled member, an empty state |
| `accent`, `accent-ink` | #2f3fd0, #ffffff | #a0abff, #0a0f33 | primary button fill and its text, focus ring, current tab and menu item, selection |
| `accent-soft`, `accent-soft-ink` | #e4e7fb, #2230a8 | #232b58, #c2c9ff | checked chip, highlighted menu item, links |
| `person`, `person-soft` | #a3237a, #f8e4f1 | #f08fd0, #3a1630 | the person glyph |
| `agent`, `agent-soft` | #0b6b63, #dcf1ee | #5fd6c7, #12312e | the agent glyph |

### Feedback and work status

Each has a colour (text, border, dot) and a `-soft` tint it can sit on. Colour is never the only signal: always add an icon or a word.

| Token | Light | Dark | Use |
| --- | --- | --- | --- |
| `danger` / `-soft` | #b3261e / #fbe9e7 | #ff9187 / #3b1b19 | errors, invalid fields, destructive confirmation, failed |
| `success` / `-soft` | #19692f / #e2f3e6 | #74d68f / #153120 | status messages, done |
| `warn` / `-soft` | #86500a / #faefd9 | #f0b960 / #36270d | the Disabled badge, blocked, needs attention |
| `progress` / `-soft` | #0a6a8f / #dcf0f7 | #6cc7ee / #0f2d3b | in progress, a session running |
| `review` / `-soft` | #6a3db8 / #ebe3fa | #c4a8ff / #2a1f4d | in review, waiting for a person |
| `info` / `-soft` | #3d5a80 / #e3e9f2 | #9db8dc / #1c2738 | neutral notes, hints |

The contrast test checks: ink, muted ink and links on all four depths (4.5:1); `line-strong`, `accent`, `person`, `agent` and `danger` on all four depths (3:1); each feedback and status colour on its tint (4.5:1 as text, 3:1 as a border) and on `surface` and `sunken` (3:1 as a dot or border); the primary button text; the checked chip; for the board, muted ink and `success` text on a card that a move ended on (`accent-soft`), `success` text on `surface`, the checklist bar's `accent` and `success` fills on their `line` track, and the `warn` and `danger` edges on `sunken` and `surface`.

UI SDK's `--ui-*` tokens are pointed at these (`--ui-input` is `line-strong`, `--ui-primary` is `accent`, `--ui-muted` is `--hover`, the hover tint, and so on), so its components follow the theme.

## Space, size, radius, elevation

- **Spacing** is a 4px grid (`--ui-spacing: 0.25rem`, Tailwind's scale). Comfortable (forms, project pages): gaps inside a form 1rem, between sections 1.5 to 2rem, card padding 1rem for list items and 1.25rem for forms. **Compact** (board columns, long lists): card padding 0.5 to 0.75rem, 0.375rem to 0.5rem between cards, rows 2rem high, `text-meta` for the second line. A member row on the members page is compact: 0.5rem by 0.75rem padding and 0.5rem between rows. From 48rem the list is one grid and each row a subgrid (`.ao-members`, `.ao-member`), so every row has the same columns: the mark, the name with handle and kind, the roles, then Change roles, Tokens and Disable. The three control columns are sized by their widest content and are present, empty, on rows with fewer controls (a person's row has only Change roles); the read-only list has no control columns. The roles therefore start at the same x on every row, and the list is up to 56rem wide (the add forms stay 42rem). An opened panel, an answer and the Enable form span the whole row below, so nothing else in the row moves when one opens (the opened disclosure itself moves from its column to the full-width row). Below 48rem a row is a wrapping line: mark and name, the roles on their own line, then the controls on one line. The name's box is only as wide as its text (`dir="auto"` still shapes it), so a right-to-left name sits next to its mark. Opening a disclosure that only agents have (Tokens, Disable) empties its column, so the shared columns may shrink a little, equally on every row, which keeps the roles at the same x on both. The Change roles, Tokens and Disable disclosures are the quiet closed kind shared with the criterion tools (`ao-disclosure ao-quiet-panel`: text with a chevron, no edge or fill, muted ink, regular weight, an edge on hover and always in forced colours). The Enable button and its sentence share one line. Do not mix the two scales inside one card.
- **Radius**: `rounded-control` 7px (buttons, inputs, disclosure rows, callouts), `rounded-surface` 12px (cards, menus), `rounded-pill` (badges, role chips).
- **Elevation** is flat. A sheet is a 1px `line` border on `surface`, no shadow. Only floating things (the switcher menu, a dragged card) are `raised`, with a `line-strong` border and `shadow-float`. The skip link is a `surface` chip with `shadow-float`. In dark a shadow on near-black is invisible, so the lighter `raised` fill and the border carry the elevation, and the shadow is a bonus.
- **Glyph sizes**: 2.25rem (36px) for the mark that holds initials (the members page, see below), 0.875rem for the plain glyph in the thread, 1.25rem (20px) at the head of a card, 1rem (16px) inline in a line of meta text, 2rem (32px) for a chat message author, 1.75rem by 2.5rem for the logo mark. A glyph is `aria-hidden`; the name beside it is the accessible text. The mark that holds initials is also hidden from assistive technology: the name is always next to it.
- **The mark with initials** (`MemberMark` in `components/member-mark.tsx`, size `initials`; `.ao-actor-lg`). 2.25rem square (so two wide letters such as MM, WW or two CJK characters clear the round edge), `box-sizing: border-box`, a real 2px solid edge in `person` (round) or `agent` (8px radius, rounded square), the letters in the same colour at 0.75rem and weight 650 on `person-soft` or `agent-soft`. The pairs are the checked ones: the colour on its tint (4.5:1 for the letters, 3:1 for the edge) and on every depth. Initials are shown only in this size, on the members page; the small glyph (`.ao-actor`, stage history) never carries letters. A disabled member's mark drops the fill and takes a dashed `line-strong` edge and `ink-muted` letters (half-strength letters would fail contrast). In forced colours the fill is `Canvas` and the edge and letters `CanvasText` (`GrayText` when disabled), so the shape is the edge. **Rule for the letters** (`initialsOf` in `lib/initials.ts`): split the display name on whitespace and keep the words that contain a letter or a number (punctuation and emoji never make a word); take the first letter or number, as a grapheme (`Intl.Segmenter`, so an accented letter or a Hangul syllable is one unit), of the first word and of the last word (one when there is one word), upper-case them, at most two. "Ana 🚀 Gomez" gives AG and "🤖 Helper" gives H. A pictograph (an emoji, or a flag, which is two regional indicators) is used only when the name has no letter or number at all, and then alone, as its first grapheme ("🤖 🚀" gives 🤖, "🇪🇸" gives 🇪🇸). Each picked grapheme is upper-cased on its own, independent of the server's locale, and kept as it was when the upper-case form is not exactly one grapheme (ß, a ligature), so the result is never more than two graphemes. A name with nothing usable gives no letters and the mark stays an empty glyph.

## Controls and states

| State | Look |
| --- | --- |
| Rest | Controls have a 1px `line-strong` border on `surface`. The primary action is UI SDK's solid variant (`data-variant="solid"`), filled with `accent`; the quiet default is the outlined button. A destructive confirmation is `data-variant="destructive"` |
| Hover | Outline buttons, disclosure rows and chips fill with `--hover`, a 7% tint of the text colour over the sheet (so it is never a black well in dark). A solid button mixes 15% of the surface into the accent (a little lighter in light, a little darker in dark). Input borders go to `ink-muted`; cards' borders to `line-strong`; a checked chip gets a stronger `accent-soft` |
| Focus (keyboard) | One ring everywhere: 2px solid `accent`, 2px offset (inputs 1px; menu items 0, since they sit edge to edge), on links, summaries, buttons, fields, chips and menu items. In a menu UI SDK gives the keyboard-focused item real focus plus `data-highlighted`; the fill follows `data-highlighted` and the ring follows `:focus-visible`. An invalid field's ring is `danger`. It is never removed. Answers focused by script (`tabindex=-1`) show a ring in their own colour only on keyboard focus |
| Active | A 0.5px press on buttons |
| Disabled | A disabled button is 55% opacity with a progress cursor |
| Pending | While a form submits, its text fields are read-only, and fields, role chips (with their checkbox) and the native select all take the `sunken` fill and a progress cursor, because clicks on them are ignored; the submit button is disabled |
| Invalid | `danger` border plus an inset 1px line, a `danger` message under the field with a warning icon, a `danger` focus ring. Role checkboxes get the same border |
| Status | `ao-callout ao-callout-success` (tick icon) for "Saved." and the like; `ao-callout-danger` (warning icon) for alerts |
| Selected | Filled `accent-soft` with an `accent` border and a tick (role chips); a 3px `accent` underline, heavier text and full-strength ink (current tab); a 3px `accent` bar at the inline start (`Highlight` in forced colours), heavier text and the muted "Current" label (current menu item; never an outline, which would be mistaken for focus) |
| Move control | Closed: a label and a chevron, transparent edge, `--hover` fill and a `line-strong` edge on hover. Open: the disclosure row with its `line-strong` edge. A refusal: the select gets the invalid look and the sentence appears below it. In forced colours the closed edge is `ButtonText` |
| Limit and blocked | A column at its limit: a `warn` top edge and the "At limit" badge; over it: a `danger` top edge and the "Over limit" badge. A blocked card: a 4px `warn` start edge and the "Blocked" badge. Always an icon and a word beside the colour |
| Target of a create or move | `accent` border and ring, `accent-soft` fill; the card also takes focus |
| Disabled member | A well: `sunken` fill, 1.5px dashed `line-strong` edge, muted name, a dashed edge and muted letters on the mark, and the Disabled badge. The badge is not the only signal |

Handles and slugs (`code`) are a mono chip tinted with 9% of the text colour, so it reads on any depth.

**The Tokens panel** (members page, agents only). The disclosure is the quiet one of Change roles. Opened it spans the row and holds the count line, the list (`ao-tokens`: one `canvas` row per token with a `line` edge and `radius-control`, 0.5rem by 0.75rem; the label in 600, the prefix as a code chip, "Created" and "Last used" in `text-meta` muted with tabular numbers, the "Expired" `ao-badge-warn`, then a quiet Revoke disclosure that holds the question and the destructive Confirm revoke), a help line in `text-meta`, and the create form or the sentence in its place. Answers are callouts in the row outside the panel. The one-time **reveal box** (`ao-token-reveal`, a direct child of the row, spanning it, at most 42rem) is a `canvas` box with a 1px `line-strong` edge, `radius-surface` and 1rem padding: a label ("Token for {name}"), the token in `ao-secret` (a `code` chip at body size, `overflow-wrap: anywhere` and `word-break: break-all` so the 47 characters wrap inside the box, `user-select: all`), then Copy token (outline), Done (a link drawn as the outline button) and Copy's status text. No new colour and no new colour pair. In forced colours the reveal box's edge is `CanvasText`, the token chip keeps the code chip's `ButtonText` border, the list rows have a `ButtonText` edge, and Confirm revoke has the destructive button's double border (`e2e/design.spec.ts`).

### Forced colours (Windows high contrast)

`@media (forced-colors: active)` in `app/globals.css` gives every state a second signal that does not use a fill: native checkbox and select (`appearance: auto`), chips with a 3px `Highlight` border when checked against a 1px `ButtonText` one when not, disclosure chevrons made of borders, mask icons that opt out with `forced-color-adjust: none` and take `CanvasText`, the current tab as a `Highlight` border plus an underline, the primary button a 2px `Highlight` border, the destructive one a double border, disabled in `GrayText`, invalid fields a thicker double border. A new component must be checked in this mode; `e2e/design.spec.ts` shows how to emulate it.

## Class names

Our own CSS classes are prefixed `ao-` (`ao-surface`, `ao-select`, `ao-check`, `ao-tab`, `ao-link`, `ao-callout`, `ao-badge`, `ao-role-chip`, `ao-disclosure`, `ao-member`, `ao-main`, `ao-board`, `ao-column`, `ao-card`, `ao-move`, `ao-ready`, `ao-meter`, `ao-cardpage`, `ao-prose`, `ao-criteria`, `ao-checklist`, `ao-card-waiting`, `ao-live`, `ao-decision-options`, `ao-decisions`, `ao-tokens`, `ao-token-reveal`, `ao-secret`) so they cannot collide with UI SDK, Tailwind or a later library. Tokens are unprefixed because they are Tailwind utilities (`bg-surface`). New component classes go in the components layer of `app/globals.css` as `ao-<thing>`, with states as attributes (`[aria-current]`, `[data-disabled]`) rather than modifier classes where the DOM already has one.

The cascade relies on UI SDK's stylesheet being imported into a nested layer (`layer(components)` in the `@import`), so our rules in the components layer win. Never import it unlayered or remove the layer: the rings and variants in `e2e/design.spec.ts` would flip.

## Layout

The shell is a header over a 64rem column on the canvas. At 640px and wider the header is one row: logo, project switcher, then the person and Sign out at the right. Below that it is a deliberate two-row grid: logo at the left and person plus Sign out at the right on the first row, the project switcher as a full-width bar on the second (the DOM order is unchanged, the grid places the items). Pages are a stack of `surface` cards; the project page adds the title and tabs. The board is the one exception to the 64rem column: it spans the window (see "The board and the card"). Nothing is wider than the viewport (long names wrap anywhere); `e2e/design.spec.ts` checks 768px and the other browser tests 390px and 1280px.

### Truncation

- A name that identifies something (project, member) wraps anywhere in a page or card: it is never cut.
- In a constrained control (the switcher trigger, a menu item, a board card title) it truncates to one line with an ellipsis and the full text is in the page the control opens. Cards on a board clamp the title to two lines (`line-clamp-2`).
- Descriptions clamp to three lines in a list and show whole on their own page.
- Handles and slugs never truncate; they wrap anywhere.

## The board and the card

The first wide, dense screen (`components/board/`, `specs/features/cards.md`, "The board screen"). What it is now, where it differs from what this guide forecast before it existed:

### The board region

- **Full window width.** The eight columns do not fit the 64rem column, so the board breaks out of it. `<main>` is a size container (`.ao-main`, `container-type: inline-size`, as wide as the window) with the 64rem column inside it; `.ao-board` is `width: 100cqw` with `margin-inline: calc(50% - 50cqw)`, so it is centred on the page and as wide as the window, and pads itself with `max(gutter, (100cqw - 64rem) / 2 + gutter)` so the first column lines up with the page content at every width. Never `100vw`: with a classic scrollbar it is wider than the room the page has and makes the page scroll sideways (`e2e/board.spec.ts` checks it in a browser with classic scrollbars, at 390, 768 and 1280).
- **The board scrolls sideways; each column scrolls its own cards.** The region is `overflow-x: auto; overflow-y: hidden`. Each column is a flex column: a head that does not scroll (`flex: none`) over `.ao-column-scroll` (`flex: 1 1 0; min-height: 0; overflow-y: auto`), which holds the cards. This is what this guide first forecast ("a column's scroll area"). An earlier version of the screen had one scroller for both axes; it made the page scroll as well, scrolled every column when one card took focus, and at high zoom the column heads and the sideways scrollbar could never be in view together.
- **Height comes from the layout.** On a page with a board, `body:has(.ao-board)` is `100dvh` and a flex column, and the chain below it (`.ao-main`, `.ao-page`, `.ao-project`, `.ao-board-page`) is `flex: 1 1 0; min-height: 0`, so the board takes what is left under the page header, the project title, the tabs and the board's own heading, with no number for what sits above. `.ao-board` has `min-height: min(26rem, 80dvh)`: in a short window or at high zoom the page scrolls instead, and the board stays a height where the heads and its sideways scrollbar are in view together. At a normal desktop size the page does not scroll vertically while the board fits. (`:has()` keeps this to the board page; every other page keeps its natural flow.)
- **Keyboard.** The region is one keyboard stop (`role="region"`, `aria-label="Board columns"`, `tabindex="0"`; the arrows scroll it) with the 2px focus ring drawn inside its edge (`outline-offset: -3px`). Each column's list is a `role="group"` named "<Stage> cards". For someone who can manage cards the list has focusable content (the Move summaries), which scroll it when they take focus, so the list is not a stop of its own. For a reader (`canManage` false) there is nothing to focus, so the list has `tabindex="0"` (a stop that scrolls with the arrows and PageDown, ring inside its edge). That is up to eight extra stops, only for a reader and only for columns that have cards; a script that measured overflow could trim it, but the board works without scripts, so it is always there for them.
- **Touch and wheel.** The region has `overscroll-behavior-x: contain`; the column lists do NOT contain vertical overscroll, so once a list reaches its end a wheel turn or a swipe goes on to the page (in a short window, where the page scrolls, the bottom of the board and its sideways scrollbar stay reachable over a list). A vertical swipe over cards scrolls the column first; a sideways swipe over the same cards scrolls the board and not the column (`e2e/board.spec.ts` swipes with real touch events, and turns the wheel over a list at 1280 by 600).
- **A card taking focus** (after a move) scrolls into view inside its own column (the browser scrolls only the card's scrollable ancestors), so no other column moves.
- **`position: relative` on the region and the column lists is load-bearing.** Screen-reader-only text is `position: absolute`; without a positioned ancestor it escapes the overflow and widens the page.

### Column

A `sunken` strip (radius-surface, 16.5rem wide, not 17) holding cards. Its head is a fixed row above the column's own scroller, on `sunken` with a `line` bottom border (always shown; the forecast's "appears once scrolled" needs scroll-driven animation for nothing). The head has the name (`h3`, 650) and a count in `text-meta` muted, tabular. A stage with a limit reads "2 of 3" (and "Cards: 2 of 3 allowed" to a screen reader). **At the limit** the head gets a 3px `warn` top edge and an "At limit" badge; **over it** a 3px `danger` top edge and an "Over limit" badge. Both badges carry a warning icon and a word, so colour is never the only signal; in forced colours the top edge is `ButtonText` and the over-limit one is a 5px double. An empty column has a dashed `line-strong` "No cards" note. An empty column has the "No cards" note only on a board that has some cards; on a board with none the single "No cards yet" panel says it. Not built: a board header row that sticks under the app header (the board fills the window under the page header instead), and drag and drop.

### Card

A `surface` card at radius-control with a `line` border and `0.5rem 0.625rem` padding, 0.375rem apart. Top to bottom:

1. A meta line (`text-meta`): the number in mono (`#12`), the type and the priority as words, dot-separated; a high priority is in full ink and heavier. No priority prints nothing.
2. The title: 600, 0.875rem, two lines at most (`-webkit-line-clamp: 2`, `overflow-wrap: anywhere`, so a title with no spaces wraps).
3. A state row: the **Blocked** badge (`ao-badge-warn` with a "no entry" icon) when blocked, and, in Backlog and Refining only, the checklist progress: a 2.5rem bar (decorative, `aria-hidden`) and "4 of 7 ready". Complete is `success` with a heavier weight. The bar is never the only signal.
4. The Move control (below).

**Blocked** is the word plus a 4px `warn` bar at the start edge, drawn as a pseudo-element so it takes no room from the text (the text of a blocked card lines up with the others; in forced colours the bar is 6px `ButtonText`). The number, type and priority are separated by middle dots that are visual only (`content: "·" / ""`), so a screen reader does not read them. **The target of a create or a move** has an `accent` border with a 1px ring and an `accent-soft` fill (a 3px `Highlight` border in forced colours). The forecast's stage badge and assignee glyph on a card are not built: the column says the stage, and there are no assignees yet.

### The Move control

The quiet disclosure (`ao-disclosure`) made compact (`ao-move`). **Closed** it is a label in regular weight and muted ink with a chevron on the card's text edge and a transparent edge, so a column of cards is not a column of boxes; the strong edge shows on hover, when open and always in forced colours (a transparent edge would vanish there). **Open** it is the disclosure row with the edge, a `text-meta` label, a native select (`ao-select`) and the solid "Move card" button. A refusal marks the select invalid (a `danger` border, as inputs are) and shows the sentence as an `ao-callout-danger` alert below it. Names carry the card number (`specs/features/cards.md`).

### Messages

After a create or a move the sentence ("Card #7 is in Backlog.", the same after a reload) is an `ao-callout-info` status above the board, in the neutral information look with an "i" icon and no green tick, because it states where the card is and not that something just succeeded, and the card is marked (above). A refusal of a move is the alert inside the card's control; a card that is no longer on the board gets an `ao-callout-danger` alert at board level. The New card form is the new-project form: UI SDK `Field`s for the title and native selects for type and priority (`ao-select`, labelled by us, with an error line in the same style as `FieldError`).

## The card page

A reading page first (`components/card/`, `specs/features/cards.md`, "The card page"). It lives in the 64rem column like every page except the board.

- **Hierarchy.** Identity first: a mono number, the type and the priority in words on one muted line (a high priority in full ink and heavier), then the title at 1.5rem (600, wraps anywhere), then the stage as a bordered badge (`ao-badge-stage`, "Stage: Refining" to a screen reader) beside **Blocked** and **Archived** when they apply (`ao-badge-archived` is a dashed well). Under it the notices, then the content, the criteria and the checklist, each a `surface` sheet. The Edit button is the one outlined control in the header.
- **Notices** are callouts of 42rem at most: the saved or removed note and the returned-to-Refining note (`ao-callout-info`), **Blocked** with its reason and date (`ao-callout-warn`, new: `warn` on `warn-soft`, the same warning icon as the danger callout, a solid 2px border in forced colours), and the archived note (info). A reason is a word and a sentence, never colour alone.
- **Texts.** One sheet with 1.5rem padding and the six texts separated by a `line` rule and 1.25rem of space. Each has a 0.9375rem 650 heading and the text as Markdown, `.ao-md` (see "Markdown" below). The blocked reason stays `.ao-prose`: 42rem at most (the design guide's reading width), line height 1.6, `white-space: pre-wrap` so line breaks and spaces are kept, `overflow-wrap: anywhere` so a 400-character string wraps instead of widening the page. An empty text says "Not written yet" in muted ink, no box, no italics: quiet.
- **Wide and narrow.** At 64rem and up a grid of the content (`minmax(0, 1fr)`) and a 16rem column on the right (approval, checklist, flags, version), `align-items: start`. Below it is one column and the status column comes FIRST, so the checklist is the first thing under the title on a phone. The DOM order is the phone order; the grid places the columns.
- **Criteria.** A list on the sheet: a 3rem column for the mono ID (`AC1`) and the text beside it, a `line` rule between rows. The tools (Edit, Remove) are compact disclosures (`ao-disclosure ao-quiet-panel`, 0.8125rem) in a row under the text. Closed they are quiet: text with a chevron, no edge and no fill, muted ink, regular weight, 1.75rem high; hover brings back the `line-strong` edge and full ink, the focus ring is the usual one, and in forced colours the edge is always drawn (`ButtonText`). Open, one is the bordered panel (2rem summary), its textarea grows with its text (`field-sizing: content`, 5rem to 20rem) and below 48rem it leaves the ID column and spans the whole row, under the ID and the text. Stand-alone links (back, cancel, the stale link) keep their look but are at least 24px high (`ao-link-target`; the guide gave no minimum, so WCAG 2.2's 24px). From 48rem an open panel takes the full width of the tools row (`flex: 1 1 100%`). The Add form is under the list behind a `line` rule, always open. An empty list is a dashed `line-strong` box (`ao-empty-box`) with a sentence.
- **Checklist.** A sheet with the title and "4 of 7 done" (`success` and heavier when complete), a full-width `ao-meter ao-meter-wide`, then one row per item: an icon, the label, and the word **Done** (`success`, a tick) or **Missing** (`warn`, an empty ring), on the right. Icons are masks in the text colour and take `CanvasText` (done: `Highlight`) in forced colours; the words carry the meaning.
- **Edit form.** Two sheets at 42rem (the card: title, type and priority side by side from 640px, the flags as role chips; what it says: five texts and design notes) with, in an approved stage or Awaiting approval, an `ao-callout-warn` at the TOP of the form (above both sheets) saying what a change does. In an approved stage the confirmation checkbox (`ao-checkrow`, a native `ao-check`) is in its own sheet after the texts, just above the buttons; its refusal is a `field-error` line under it with the warning icon. Texts are UI SDK textareas at least 7rem high, resizable vertically only. Design notes are hidden by the look only while "Touches the UI" is unticked and the field is empty (`:has()` and `:placeholder-shown`), never when it holds text.
- **Feedback** is the callout shapes: success (tick) for what an in-place action said ("AC4 added."), info for facts the page states after a redirect, danger for refusals. All of them take focus when they appear (`tabindex="-1"`, a ring in their own colour on keyboard focus only).
- **The status column stays in view** from 64rem wide and 40rem tall (`.ao-cardaside`: `position: sticky; top: 1rem; max-height: calc(100dvh - 2rem); overflow-y: auto; overscroll-behavior: contain`). `position: sticky` is positioned, so screen-reader-only text cannot escape its scroll area (the rule for every scrolling container); it is not overridden in forced colours. A reader's column is a keyboard stop (`tabindex="0"`) with the 2px focus ring drawn inside its edge (`outline-offset: -3px`), like the board's lists; a writer's controls scroll it when they take focus. Below 64rem or below 40rem tall (which includes 200% zoom on a 1280 by 800 screen) it is static.
- **Waiting on** is an `ao-surface` sheet in that column; its blocking callout is the existing `ao-callout-warn` (2px solid border in forced colours). `ao-live` is the muted `text-meta` line of the open card page (Show new activity, Live updates stopped, the no-script line).
- **Board.** A card's title on the board is a link in the title's own colour and weight with no underline, underlined on hover, with the one focus ring.
- **Not found at the root.** `app/not-found.tsx`: a plain header with the logo and a `surface` sheet, the same as the in-shell page, for what renders outside the shell.

The contrast test adds `warn` on `surface` as text (4.5:1, "Missing"), `success` on `surface` (Done and a complete count), the stage and archived badges, and the text on the danger, warn and info tints for the new notices. `e2e/design.spec.ts` checks the card page's focus rings, the forced-colours look of the checklist, the blocked notice and the edit form, and that nothing scrolls sideways at 768px.

### Markdown

The card texts and criteria are rendered Markdown (`components/markdown.tsx`, contract in `docs/tech/markdown.md`), styled in `@layer components` with existing tokens only; no new token.

- **`.ao-md`**: 42rem at most, line height 1.6, `overflow-wrap: anywhere`, normal white space (line breaks are `<br>`). Blocks are 0.5rem apart; the first child has no margin above.
- **Headings** start at h4 on the card page: h4 0.9375rem, h5 0.875rem, h6 0.8125rem in `ink-muted`, all 600 (the section title above is 650, so a Markdown heading never outranks it).
- **A heading** after other content has 1rem above it (blocks are 0.5rem apart).
- **Lists** restore disc and decimal markers (Tailwind's reset removes them) with 1.25rem of inline-start padding. A numbered list that starts above 1 (`ol[start]`) puts its markers inside the box with no padding, so a long number such as `123456789.` stays inside the card on a phone.
- **Quote**: a 3px `line-strong` edge on the inline-start side (the 3:1 outline colour), 0.75rem of inline padding, `ink-muted`.
- **Code block**: the code chip's tint (`color-mix(in srgb, var(--ink) 9%, transparent)`, the contrast test checks the same share), control radius, 0.5rem 0.75rem of padding, mono, wrapping (`white-space: pre-wrap`, `overflow-wrap: anywhere`), so it has no scrolling of its own and needs no tab stop. Inline `code` keeps its chip.
- **Table**: in a positioned region (`.ao-md-table`, `role="region"`, `aria-label="Table"`, `tabindex="0"`) that scrolls sideways by itself and by keyboard, with the one focus ring. Cells have a 1px `line` border and 0.25rem 0.5rem of padding and do not break inside words; headers are 600.
- **Links** take `.ao-link`'s colour and decoration. The host after a link is `text-meta` in `ink-muted`; "Image:" is `ink-muted`.
- **Forced colours**: code block, quote and cell borders are `ButtonText` (the code block gets a real 1px border, since its tint is gone), links are `LinkText`; the inline-code chip's border is reset inside a code block (`.ao-md pre code`), so only the block has one.

`e2e/design.spec.ts` checks the edges, the link colour and underline, and the table's focus ring, in normal and forced colours.

## The card actions and the thread

Added to the card page (`components/card/actions-panel.tsx`, `links-section.tsx`, `thread-section.tsx`, `thread-entry.tsx`, `handoff-fields.tsx`, `action-forms.tsx`).

- **The actions panel** is the first sheet of the 16rem status column ("Actions", `ao-surface`, compact density). Groups are separated by a `line` rule (`ao-actions-group`). The primary action of the stage is a solid button (Send for approval, Approve, Restore card); a second action beside it is an outline button (Send back to Refining), and Unblock, the main thing to do on a blocked card, is an outline button below the stage's primary action and above the quiet row. The rest are quiet disclosures in a wrapping row (`ao-actions-row`): the board's Move control (`ao-move`) and the criteria's `ao-disclosure ao-quiet-panel` (Send back, Block, Archive, Edit links). Closed they are quiet text with a chevron (no edge, no fill, muted ink); open one is a bordered panel and takes the full width. The destructive look is only the confirming button inside Archive ("Yes, archive card #7") and inside Remove text ("Yes, remove the text of m7"), never a closed disclosure.
- **A refusal** is an `ao-callout-danger` alert in the form that caused it and takes focus; a success that leaves the page is the information status of the card page (`doneNote`), which takes focus. The links form answers in place with the success callout, like a criterion.
- **Links** are a sheet with a definition list: a muted 8rem label column and a value that wraps anywhere. A web address is a link (`ao-link`), other values plain text; "Not set" is muted.
- **The thread** replaced the stage history: a sheet (`ao-threadsheet`, the old sheet's padding) with an ordered list (`ao-thread`), oldest first. An entry (`ao-entry`) is a grid of the small glyph (`.ao-actor`, 0.875rem, a circle in `person` for a person and a 3px-radius square in `agent` for an agent; in forced colours both take `CanvasText` and only the shape differs) and a body, with a `line` rule between entries. Its h4 (`ao-entry-head`) is 0.9375rem in 650 weight and wraps anywhere, with the entry number first in the mono font, muted, regular weight. Under it a muted `text-meta` line (`ao-entry-meta`: name, time, version) and, for a handoff, a muted roles line (`ao-entry-roles`). **A handoff's texts** are a box (`ao-handoff`): `canvas` fill, `1px solid line`, `radius-control`, 0.5rem 0.75rem of padding, a `dl` whose rows are 0.5rem apart, the `dt` 0.8125rem 600 `ink-muted` and the `dd` the Markdown of the text. It is not an `accent-soft` callout: accent means "you can act here", and a handoff is something to read. In forced colours the fill is gone, so its edge is `CanvasText`. **A removed text** (`ao-entry-removed`) is muted with a dashed `line-strong` edge (`GrayText` in forced colours). **The entry the address points at** (`:target`) has a 3px accent bar at the inline start, drawn as a pseudo-element like the blocked bar (`Highlight` in forced colours). Entries, the list and the box have no `overflow` (a table scrolls inside its own positioned `.ao-md-table`; any scrolling container added must be positioned, or text meant for screen readers only escapes it and widens the page).
- **The handoff fields** are a nested quiet disclosure (`ao-disclosure ao-quiet-panel ao-handoff-fields`, "Add a handoff note") inside the Move control and above the Send for approval button: one muted line, then five labelled textareas (`ao-longtext`, 2 rows, the limit in the label's muted hint) with `FieldError` under an invalid one.
- **The board's blocked reason** is `ao-card-reason`: `text-meta` muted, one line, ellipsis. It is text, so it needs no hover and works in every mode. **The open-questions line** (`ao-card-waiting`, T6c) is the same, and the **Blocking** badge of a card is the thread's (`ao-badge-warn ao-badge-limit`: the triangle, a word and a real border, 2px in forced colours). No new token and no new colour pair: warn on warn-soft, and muted ink on `surface` and on `accent-soft`, are checked in `tests/contrast.test.ts`; `e2e/design.spec.ts` checks the badge and the line in normal and forced colours and the reader's focus ring inside the aside's edge.
- **Writing in the thread** (T6b). The writing box (`ao-composer`) ends the thread: a `line` rule above (`ButtonText` in forced colours), 1rem of padding and gaps, at most 42rem wide, its h4 in the entry heading style. Its Kind fieldset has no border; the legend is a 0.8125rem 600 label and the two radios are native (accent colour from the token, a real control in forced colours). The question's fields (`ao-composer-question`) are hidden by `:has()` while Comment is checked. The select is the shared `ao-select`; the Blocking checkbox is the shared `ao-checkrow` / `ao-check`. A question's state line (`ao-entry-state`, muted `text-meta`) holds the `Open` badge (`ao-badge-stage`) and the `Blocking` badge (`ao-badge-warn ao-badge-limit`, the warning triangle): a word and a real border each, 2px in forced colours; the tags line (`ao-entry-tags`) is muted like the roles line. The tools of an entry (`ao-entry-tools`) are the quiet disclosures of a criterion's row: closed they are muted text with a chevron, open one is a bordered panel that takes the row. The remove confirmation is destructive (double border in forced colours); Withdraw's is the outline button, because the question stays. The small glyph stays for every kind. No new token and no new colour pair.
- No new colour token or colour pairing: the glyphs are `person` and `agent` on `surface` (3:1, already checked), the reason is `ink-muted` on `surface` and on the target card's `accent-soft` (already checked). The thread adds no pair either: ink, muted ink and links on `canvas` are checked at all four depths in `tests/contrast.test.ts`, and the code chip over every depth. `e2e/design.spec.ts` checks the panel's quiet and open disclosures (normal and forced colours), that the only destructive control is the archive confirmation, the shapes of the two glyphs in both modes, the width at 768px, the edge of a handoff box and of a removed line in forced colours, and the bar of the entry the address points at.
- **Decisions** (T7b). In the thread a Decision has the question's state line (`Open`, `Blocking`) and its options as an ordered list (`ao-decision-options`): `li`s separated by a `line` rule with 0.5rem of padding, "Option 2" in the muted mono (`ao-decision-pos`, `text-meta`), the label in 650 weight (`ao-decision-label`) and the trade-off muted under it (`ao-decision-tradeoff`), all plain text. `Recommended` is the stage badge (`ao-badge-stage`); `Picked` is `ao-badge-success` (the `success` colour on `success-soft`, the tick of `ao-callout-success` drawn as a mask in front of the word, a real border), and the picked row has a 3px `success` bar on its inline start (`li[data-picked]`). The Decisions page is a column of `ao-surface` items (`ao-decisions`, `ao-decision-item`, 1rem gaps), each with an h2 link (`ao-decision-title`, 1rem, 650), the meta line of the thread, the context, the options and the pick form (`ao-pick`: a legend like the writing box's Kind, native radios in `ao-checkrow` with the accent colour, the solid button). The ask form (`ao-decision-form`, in `ao-decision-ask`) holds four option rows (`ao-decision-row`: a `line` edge, 0.75rem of padding) in a borderless fieldset. The header link (`ao-decisions-link`) is the shell's `ao-link` with the count as a stage badge, bold when it is the current page. In forced colours the badges' edge is 2px and their tick is `CanvasText`, rows and ask rows take `ButtonText` edges, and the picked row's bar is `Highlight`; the other rows have no bar at all (a transparent border would be forced visible on every row, so the room it takes is padding). No new token and no new pair: `success` on `success-soft` is one of the status pairs `tests/contrast.test.ts` checks, and `e2e/design.spec.ts` checks the badges' border and word in forced colours and the header link's 2px focus ring.

## How the next screens extend it

- **Drag and drop (not built).** Drop targets get an `accent` dashed outline; a dragged card is `raised` with `shadow-float`. No card is draggable yet; a move is the Move control.
- **Chat message.** A row with the 32px author glyph (round for a person, rounded square for an agent) at the left, the name in 600 and the time in `text-meta` muted, then the body at the body size, 42rem maximum. Agent messages are not tinted: the shape and colour of the glyph say who spoke, so a long thread stays quiet. A handover to another member is shown as the thread now shows a handoff: a `canvas` box with a `line` edge, not a callout in `accent-soft` (accent means "you can act here"). A message author in the thread (T6b) takes the 2.25rem initials mark, not a new 2rem size. Code is `font-mono` on `sunken`.

## Rules for new work

1. Use tokens through utilities or the `ao-` classes; do not write a colour.
2. A new pair of colours goes in `tests/contrast.test.ts` (4.5:1 for text, 3:1 for a border, icon or ring that carries meaning).
3. Keep controls native where the page must work without JavaScript, and restyle them with classes.
4. Use UI SDK's documented attribute variants (`data-variant`) before writing a new button style.
5. Check the new state in forced colours, at 390, 768 and 1280px, light and dark.
6. No external fonts, images or scripts: the pages make no third-party requests.
