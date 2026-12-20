import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

// Reads the palette from app/globals.css (the :root block for light, the one inside
// prefers-color-scheme: dark for dark) and checks the pairs DESIGN.md says are used.
const css = readFileSync(path.resolve(import.meta.dirname, '..', 'app', 'globals.css'), 'utf8')

function block(source: string, start: number): string {
  const open = source.indexOf('{', start)
  let depth = 0
  for (let i = open; i < source.length; i++) {
    if (source[i] === '{') depth++
    if (source[i] === '}' && --depth === 0) return source.slice(open + 1, i)
  }
  throw new Error('unbalanced braces in globals.css')
}

function hexTokens(body: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const m of body.matchAll(/^\s*--([a-z-]+):\s*(#[0-9a-fA-F]{6})\s*;/gm)) out[m[1] as string] = m[2] as string
  return out
}

const light = hexTokens(block(css, css.indexOf(':root {')))
const darkStart = css.indexOf('@media (prefers-color-scheme: dark)')
const darkOnly = hexTokens(block(css, css.indexOf(':root', darkStart)))
const dark = { ...light, ...darkOnly }

function luminance(hex: string): number {
  const channel = (i: number) => {
    const c = parseInt(hex.slice(1 + i * 2, 3 + i * 2), 16) / 255
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
  }
  return 0.2126 * channel(0) + 0.7152 * channel(1) + 0.0722 * channel(2)
}

function contrast(a: string, b: string): number {
  const [la, lb] = [luminance(a), luminance(b)]
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05)
}

// [foreground, background, minimum, what it is]
const TEXT = 4.5
const NON_TEXT = 3
const DEPTH = ['sunken', 'canvas', 'surface', 'raised'] as const
const STATUS = ['danger', 'success', 'warn', 'progress', 'review', 'info'] as const
const pairs: [string, string, number, string][] = [
  // text on every depth it can sit on
  ...DEPTH.flatMap((bg): [string, string, number, string][] => [
    ['ink', bg, TEXT, 'body text'],
    ['ink-muted', bg, TEXT, 'muted text'],
    ['accent-soft-ink', bg, TEXT, 'links'],
    // meaning-carrying edges, icons and glyphs
    ['line-strong', bg, NON_TEXT, 'control, disclosure and disabled-card edges'],
    ['accent', bg, NON_TEXT, 'focus ring, current tab underline, current menu item outline'],
    ['person', bg, NON_TEXT, 'person glyph'],
    ['agent', bg, NON_TEXT, 'agent glyph'],
    ['danger', bg, NON_TEXT, 'invalid border and danger focus ring'],
  ]),
  ['ink', 'accent-soft', TEXT, 'text on a hovered chip base'],
  ['accent-ink', 'accent', TEXT, 'text on the primary button'],
  ['accent-soft-ink', 'accent-soft', TEXT, 'text on a checked role chip and a highlighted menu item'],
  ['accent', 'accent-soft', NON_TEXT, 'checked chip border on its fill'],
  ['person', 'person-soft', TEXT, 'person label and the initials in a person mark on its tint'],
  ['person', 'person-soft', NON_TEXT, 'person mark edge on its tint'],
  ['agent', 'agent-soft', TEXT, 'agent label and the initials in an agent mark on its tint'],
  ['agent', 'agent-soft', NON_TEXT, 'agent mark edge on its tint'],
  ['line-strong', 'sunken', NON_TEXT, 'dashed edge of a disabled member mark'],
  ['ink-muted', 'sunken', TEXT, 'muted text in a disabled member'],
  // the board: a card marked as the target of a move, the checklist progress and its bar
  ['ink-muted', 'accent-soft', TEXT, 'muted card meta on the card a move ended on'],
  ['success', 'surface', TEXT, 'a complete checklist ("7 of 7 ready") on a card'],
  ['success', 'accent-soft', TEXT, 'a complete checklist on the card a move ended on'],
  ['accent', 'line', NON_TEXT, 'checklist bar fill on its track'],
  ['success', 'line', NON_TEXT, 'complete checklist bar fill on its track'],
  ['warn', 'sunken', NON_TEXT, 'top edge of a column at its limit'],
  ['danger', 'sunken', NON_TEXT, 'top edge of a column over its limit'],
  ['warn', 'surface', NON_TEXT, 'start edge of a blocked card'],
  // the card page: the checklist words, the stage badge, the archived badge, the blocked and returned notices
  ['warn', 'surface', TEXT, '"Missing" in the Definition of Ready checklist'],
  ['success', 'surface', TEXT, '"Done" in the Definition of Ready checklist and a complete count'],
  ['ink', 'surface', TEXT, 'the stage badge'],
  ['ink-muted', 'sunken', TEXT, 'the Archived badge on its well'],
  ['line-strong', 'sunken', NON_TEXT, 'the Archived badge edge'],
  ['accent', 'surface', NON_TEXT, 'the focus ring on a card page control'],
  ['danger', 'surface', NON_TEXT, 'the focus ring and edge of an invalid card field'],
  ['danger', 'danger-soft', TEXT, 'a refusal at a card form and at the confirmation checkbox'],
  ['warn', 'warn-soft', TEXT, 'the blocked notice and the freeze-rule warning'],
  ['info', 'info-soft', TEXT, 'the saved and removed notes and the archived notice'],
  ['success', 'success-soft', TEXT, 'the Picked badge (a word and a tick) on its tint'],
  ['success', 'success-soft', NON_TEXT, 'the Picked badge border and the tick on its tint'],
  ['success', 'surface', NON_TEXT, 'the bar on the edge of the picked option on a sheet'],
  // status colours: text on their tint, and the same colour as an edge or dot on the sheets
  ...STATUS.flatMap((name): [string, string, number, string][] => [
    [name, `${name}-soft`, TEXT, `${name} text on its tint`],
    [name, `${name}-soft`, NON_TEXT, `${name} border on its tint`],
    [name, 'surface', NON_TEXT, `${name} dot or border on a sheet`],
    [name, 'sunken', NON_TEXT, `${name} dot or border on a column`],
  ]),
]

describe.each([
  ['light', light],
  ['dark', dark],
] as const)('contrast, %s theme', (_theme, tokens) => {
  it.each(pairs)('%s on %s is at least %d:1 (%s)', (fg, bg, minimum) => {
    expect(tokens[fg], `--${fg} is defined`).toBeDefined()
    expect(tokens[bg], `--${bg} is defined`).toBeDefined()
    expect(contrast(tokens[fg] as string, tokens[bg] as string)).toBeGreaterThanOrEqual(minimum)
  })
})

describe('globals.css', () => {
  it('defines every hex token for both themes', () => {
    for (const name of Object.keys(light)) expect(darkOnly[name], `--${name} has a dark value`).toBeDefined()
  })
})

describe('depth', () => {
  it.each([
    ['light', light],
    ['dark', dark],
  ] as const)('runs sunken, canvas, surface, raised from far to near in the %s theme', (_theme, tokens) => {
    const lum = DEPTH.map((n) => luminance(tokens[n] as string))
    for (let i = 1; i < lum.length; i++) expect(lum[i]).toBeGreaterThanOrEqual(lum[i - 1] as number)
    // raised must be distinguishable from surface in dark, where a shadow does not show
    if (_theme === 'dark') expect(contrast(tokens.raised as string, tokens.surface as string)).toBeGreaterThan(1.15)
  })
})

// `code` (handles, slugs) is a chip tinted with 9% of the text colour: color-mix(in srgb, ink 9%, transparent)
// over whatever depth it sits on. Text on the chip must still reach 4.5:1.
function mix(top: string, bottom: string, share: number): string {
  const channel = (i: number) => {
    const a = parseInt(top.slice(1 + i * 2, 3 + i * 2), 16)
    const b = parseInt(bottom.slice(1 + i * 2, 3 + i * 2), 16)
    return Math.round(a * share + b * (1 - share)).toString(16).padStart(2, '0')
  }
  return `#${channel(0)}${channel(1)}${channel(2)}`
}

describe('code chip tint', () => {
  const found = /code \{[^}]*color-mix\(in srgb, var\(--ink\) (\d+)%, transparent\)/.exec(css)
  const CHIP_SHARE = Number(found?.[1]) / 100
  it('finds the chip tint in the stylesheet', () => {
    expect(found, 'code { background: color-mix(in srgb, var(--ink) N%, transparent) }').not.toBeNull()
  })
  // A Markdown code block (`.ao-md pre`) reuses the chip tint: the same share, so the same check covers it.
  it('uses the same tint for the Markdown code block', () => {
    const pre = /\.ao-md pre \{[^}]*color-mix\(in srgb, var\(--ink\) (\d+)%, transparent\)/.exec(css)
    expect(pre, '.ao-md pre { background: color-mix(in srgb, var(--ink) N%, transparent) }').not.toBeNull()
    expect(Number(pre?.[1]) / 100).toBe(CHIP_SHARE)
  })
  it.each([
    ['light', light],
    ['dark', dark],
  ] as const)('keeps ink and muted ink at 4.5:1 or more on the chip over every depth in the %s theme', (_theme, tokens) => {
    for (const depth of DEPTH) {
      const chip = mix(tokens.ink as string, tokens[depth] as string, CHIP_SHARE)
      expect(contrast(tokens.ink as string, chip), `ink on the chip over ${depth}`).toBeGreaterThanOrEqual(TEXT)
      expect(contrast(tokens['ink-muted'] as string, chip), `muted ink on the chip over ${depth}`).toBeGreaterThanOrEqual(TEXT)
    }
  })
})
