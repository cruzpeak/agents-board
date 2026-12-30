import { expect, test, type Locator, type Page } from '@playwright/test'
import { seedCards } from './support/cards.ts'
import { seedHistory } from './support/card-actions.ts'
import { seedDecision, withdrawOpenDecisions } from './support/decisions.ts'
import { closeItems, seedHolds, seedItem } from './support/inbox.ts'
import { removeHandoffText } from './support/stage-change.ts'
import { seedOwnerItems } from './support/live-pages.ts'
import { E2E_ORIGIN } from './support/local-stack.ts'
import { createPerson } from './support/non-owner.ts'
import { runId, signInAsOwner, signInWith } from './support/session.ts'

// Guards for the visual design (DESIGN.md): the cascade assumption it rests on, forced
// colours, the current tab marker and the tablet width. Each test makes one project with a
// per-run name, as the other browser tests do, and reads computed styles only.

async function signedIn(page: Page) {
  await page.goto('/projects')
  await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible()
  await signInAsOwner(page)
  await expect(page.getByRole('button', { name: 'Sign out' })).toBeVisible()
}

async function newProject(page: Page): Promise<string> {
  const id = runId()
  await page.goto('/projects/new')
  await page.getByLabel('Name').fill(`E2E Design ${id}`)
  await page.getByRole('button', { name: 'Create project' }).click()
  await expect(page).toHaveURL(new RegExp(`/projects/e2e-design-${id}$`))
  return `e2e-design-${id}`
}

/** Moves focus by keyboard until `target` has it, so `:focus-visible` applies as it does for a real user. */
async function tabTo(page: Page, target: Locator) {
  await page.locator('body').click({ position: { x: 1, y: 1 } })
  for (let i = 0; i < 80; i++) {
    await page.keyboard.press('Tab')
    if (await target.evaluate((element) => element === document.activeElement)) return
  }
  throw new Error('the keyboard never reached the element')
}

const outline = (target: Locator) =>
  target.evaluate((element) => {
    const style = getComputedStyle(element)
    return { width: style.outlineWidth, style: style.outlineStyle, offset: style.outlineOffset }
  })

test('our rules beat UI SDK: a link, a button and a summary show the 2px focus ring, not UI SDK\'s 4px one', async ({ page }) => {
  await signedIn(page)
  const slug = await newProject(page)
  await page.goto(`/projects/${slug}/members`)

  const link = page.getByRole('link', { name: 'Agents Board' })
  await tabTo(page, link)
  expect(await outline(link)).toEqual({ width: '2px', style: 'solid', offset: '2px' })

  // A UI SDK button (its own stylesheet gives it a 4px ring)
  const signOut = page.getByRole('button', { name: 'Sign out' })
  await tabTo(page, signOut)
  expect(await outline(signOut)).toEqual({ width: '2px', style: 'solid', offset: '2px' })

  const summary = page.locator('summary').filter({ hasText: /^Change roles/ }).first()
  await tabTo(page, summary)
  expect(await outline(summary)).toEqual({ width: '2px', style: 'solid', offset: '2px' })

  // The primary variant is UI SDK's own; its fill follows our accent token, not UI SDK's default.
  const filled = page.getByRole('button', { name: 'Add agent' })
  const [fill, accent] = await filled.evaluate((element) => {
    const probe = document.createElement('span')
    probe.style.color = 'var(--accent)'
    document.body.append(probe)
    const resolved = getComputedStyle(probe).color
    probe.remove()
    return [getComputedStyle(element).backgroundColor, resolved]
  })
  expect(fill).toBe(accent)
})

test('in forced colours a checked role chip differs from an unchecked one by computed style, and the checkbox is native', async ({ page }) => {
  await page.emulateMedia({ forcedColors: 'active' })
  await signedIn(page)
  const slug = await newProject(page)
  await page.goto(`/projects/${slug}/members`)

  const form = page.getByRole('region', { name: 'Add an agent' })
  const chip = (name: string) => form.locator('label').filter({ hasText: new RegExp(`^${name}$`) })
  const look = (target: Locator) =>
    target.evaluate((element) => {
      const style = getComputedStyle(element)
      const box = getComputedStyle(element.querySelector('input') as Element)
      return { border: `${style.borderTopWidth} ${style.borderTopStyle} ${style.borderTopColor}`, appearance: box.appearance }
    })

  const before = await look(chip('Developer'))
  await form.getByLabel('Developer', { exact: true }).check()
  const after = await look(chip('Developer'))
  const other = await look(chip('QA'))

  expect(after.appearance, 'the checkbox is drawn by the browser, which shows its own tick').not.toBe('none')
  expect(after.border).not.toBe(before.border)
  expect(after.border).not.toBe(other.border)
})

for (const forced of [false, true]) {
  test(`the current tab carries a visible marker that is not a background (${forced ? 'forced colours' : 'normal'})`, async ({ page }) => {
    if (forced) await page.emulateMedia({ forcedColors: 'active' })
    await signedIn(page)
    const slug = await newProject(page)
    await page.goto(`/projects/${slug}`)

    const tabs = page.getByRole('navigation', { name: 'Project sections' })
    const current = tabs.getByRole('link', { name: 'Overview' })
    const other = tabs.getByRole('link', { name: 'Members' })
    await expect(current).toHaveAttribute('aria-current', 'page')

    const read = (target: Locator) =>
      target.evaluate((element) => {
        const style = getComputedStyle(element)
        return {
          width: parseFloat(style.borderBottomWidth),
          color: style.borderBottomColor,
          style: style.borderBottomStyle,
          weight: parseInt(style.fontWeight, 10),
        }
      })
    const a = await read(current)
    const b = await read(other)
    expect(a.style).toBe('solid')
    expect(a.width).toBeGreaterThanOrEqual(3)
    expect(a.color).not.toBe(b.color)
    expect(a.weight).toBeGreaterThan(b.weight)
  })
}

test('there is no horizontal scroll at 768px on the projects and members pages', async ({ page }) => {
  await page.setViewportSize({ width: 768, height: 900 })
  await signedIn(page)
  const slug = await newProject(page)
  for (const path of ['/projects', `/projects/${slug}`, `/projects/${slug}/members`]) {
    await page.goto(path)
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)
    expect(overflow, path).toBeLessThanOrEqual(0)
  }
})

for (const forced of [false, true]) {
  test(`in the switcher the current item shows a bar, and only a focused item shows the focus ring (${forced ? 'forced colours' : 'normal'})`, async ({ page }) => {
    if (forced) await page.emulateMedia({ forcedColors: 'active' })
    await signedIn(page)
    const slug = await newProject(page)
    await page.goto(`/projects/${slug}`)

    await page.getByRole('button', { name: /^Project:/ }).focus()
    await page.keyboard.press('Enter')
    await expect(page.getByRole('menu')).toBeVisible()
    const current = page.locator('[data-slot="menu-item"][aria-current="page"]')
    const other = page.getByRole('menuitem', { name: 'All projects' })
    const look = (target: Locator) =>
      target.evaluate((element) => {
        const style = getComputedStyle(element)
        return {
          outline: `${style.outlineStyle} ${style.outlineWidth} ${style.outlineColor}`,
          bar: `${style.borderInlineStartStyle} ${style.borderInlineStartWidth} ${style.borderInlineStartColor}`,
          focused: element === document.activeElement,
        }
      })

    // Reaches an item by keyboard in a bounded number of key presses, whatever the number of projects (the menu
    // lists every project, so stepping with the arrows would grow with the database): typing the project's per-run
    // name finds the current item by typeahead, and End lands on the last item, "All projects". Both are real key
    // presses, so `:focus-visible` applies as it does for a user.
    const projectName = `E2E Design ${slug.replace('e2e-design-', '')}`
    const focusCurrent = async () => {
      await page.keyboard.type(projectName)
      await expect(current).toBeFocused()
    }
    const focusLast = async () => {
      await page.keyboard.press('End')
      await expect(other).toBeFocused()
    }

    // Keyboard focus on the current item: it has the ring.
    await focusCurrent()
    const currentFocused = await look(current)
    expect(currentFocused.focused).toBe(true)
    expect(currentFocused.outline).toMatch(/^solid 2px /)

    // Move focus to another item: the ring moves with it, and the current item at rest has none.
    await focusLast()
    const currentRest = await look(current)
    const otherFocused = await look(other)
    expect(currentRest.focused).toBe(false)
    expect(currentRest.outline).toMatch(/^none /)
    expect(otherFocused.outline).toMatch(/^solid 2px /)
    expect(currentRest.outline).not.toBe(currentFocused.outline)

    // The current item is marked by a bar that a non-current item does not have, with or without focus.
    expect(currentRest.bar).toMatch(/^solid 3px /)
    expect(currentFocused.bar).toBe(currentRest.bar)
    expect(otherFocused.bar).not.toBe(currentRest.bar)
  })
}

// ---------------------------------------------------------------- the board (DESIGN.md, "The board and the card")

/** A project with a card in each state the board draws differently. Returns the slug and the numbers. */
async function boardProject(page: Page) {
  const slug = await newProject(page)
  const [plain, blocked] = await seedCards(slug, [
    { title: 'Plain card' },
    { title: 'Blocked card', stage: 'in-development', blockedReason: 'Waiting.' },
    ...[1, 2, 3, 4].map((n) => ({ title: `Refining ${n}`, stage: 'refining' })),
  ])
  return { slug, plain: plain as number, blocked: blocked as number }
}

test('on the board the region, the New card link and a Move summary show the one 2px focus ring', async ({ page }) => {
  await signedIn(page)
  const { slug, plain } = await boardProject(page)
  await page.goto(`/projects/${slug}/board`)

  const link = page.getByRole('link', { name: 'New card' })
  await tabTo(page, link)
  expect(await outline(link)).toEqual({ width: '2px', style: 'solid', offset: '2px' })

  // The region's ring is drawn inside its edge, where the page cannot clip it.
  const region = page.getByRole('region', { name: 'Board columns' })
  await tabTo(page, region)
  expect(await outline(region)).toEqual({ width: '2px', style: 'solid', offset: '-3px' })

  const summary = page.locator(`#card-${plain} summary`)
  await tabTo(page, summary)
  expect(await outline(summary)).toEqual({ width: '2px', style: 'solid', offset: '2px' })
  await page.keyboard.press('Enter')
  const select = page.locator(`#card-${plain}`).getByLabel(`Move to stage, card #${plain}`)
  await page.keyboard.press('Tab')
  await expect(select).toBeFocused()
  expect(await outline(select)).toEqual({ width: '2px', style: 'solid', offset: '1px' })
  const move = page.locator(`#card-${plain}`).getByRole('button', { name: `Move card #${plain}` })
  await page.keyboard.press('Tab')
  await expect(move).toBeFocused()
  expect(await outline(move)).toEqual({ width: '2px', style: 'solid', offset: '2px' })
})

test('an open Move control differs from a closed one by its edge, and a refused one marks its select as invalid', async ({ page }) => {
  await signedIn(page)
  const { slug, plain } = await boardProject(page)
  await page.goto(`/projects/${slug}/board`)
  const details = page.locator(`#card-${plain} details`)
  const edge = () =>
    details.evaluate((element) => {
      const style = getComputedStyle(element)
      return `${style.borderTopWidth} ${style.borderTopStyle} ${style.borderTopColor}`
    })
  const closed = await edge()
  await details.locator('summary').click()
  const open = await edge()
  expect(open).not.toBe(closed)

  // Backlog into a Refining that is over its limit: refused, with the select marked invalid (a danger border).
  await page.locator(`#card-${plain}`).getByRole('button', { name: `Move card #${plain}` }).click()
  const select = page.locator(`#card-${plain}`).getByLabel(`Move to stage, card #${plain}`)
  await expect(select).toHaveAttribute('aria-invalid', 'true')
  const invalid = await select.evaluate((element) => {
    const style = getComputedStyle(element)
    const probe = document.createElement('span')
    probe.style.color = 'var(--danger)'
    document.body.append(probe)
    const danger = getComputedStyle(probe).color
    probe.remove()
    return { border: style.borderTopColor, danger }
  })
  expect(invalid.border).toBe(invalid.danger)
})

for (const forced of [false, true]) {
  test(`over its limit, blocked and just moved a column or card is marked by an edge, not only a colour (${forced ? 'forced colours' : 'normal'})`, async ({ page }) => {
    if (forced) await page.emulateMedia({ forcedColors: 'active' })
    await signedIn(page)
    const { slug, plain, blocked } = await boardProject(page)
    await page.goto(`/projects/${slug}/board?card=${plain}`)

    const head = (stage: string) => page.locator(`[data-stage="${stage}"] .ao-column-head`)
    const edge = (target: Locator, side: 'Top' | 'InlineStart') =>
      target.evaluate((element, which) => {
        const s = getComputedStyle(element) as unknown as Record<string, string>
        return { width: parseFloat(s[`border${which}Width`] as string), style: s[`border${which}Style`] as string, color: s[`border${which}Color`] as string }
      }, side)

    // Refining holds 4 of 3: over the limit. Backlog has no limit.
    const over = await edge(head('refining'), 'Top')
    const none = await edge(head('backlog'), 'Top')
    expect(over.width).toBeGreaterThanOrEqual(3)
    // In forced colours the system colours can resolve alike, so the edge differs in style and width instead.
    if (forced) {
      expect(over.style).toBe('double')
      expect(over.width).toBeGreaterThan(none.width)
    } else {
      expect(over.color).not.toBe(none.color)
    }
    await expect(page.locator('[data-stage="refining"]').getByText('Over limit')).toBeVisible()

    // A blocked card has a start edge an unblocked one does not (a bar drawn beside its content, so it takes no
    // room from the text), and the word.
    const bar = (target: Locator) =>
      target.evaluate((element) => {
        const style = getComputedStyle(element, '::before')
        return { drawn: style.content !== 'none' && style.content !== 'normal', width: parseFloat(style.width) || 0 }
      })
    const stuck = await bar(page.locator(`#card-${blocked}`))
    const free = await bar(page.locator(`#card-${plain}`))
    expect(stuck.drawn).toBe(true)
    expect(free.drawn).toBe(false)
    expect(stuck.width).toBeGreaterThanOrEqual(forced ? 6 : 4)
    await expect(page.locator(`#card-${blocked}`).getByText('Blocked', { exact: true })).toBeVisible()
    // ...and the text of a blocked card lines up with the text of the others.
    const textLeft = (target: Locator) =>
      target.evaluate((element) => element.querySelector('.ao-card-title')!.getBoundingClientRect().left - element.getBoundingClientRect().left)
    expect(await textLeft(page.locator(`#card-${blocked}`))).toBe(await textLeft(page.locator(`#card-${plain}`)))

    // The card a move ended on has an edge another card does not: its own colour, and in forced colours,
    // where system colours can resolve alike, a thicker one.
    const target = await edge(page.locator(`#card-${plain}`), 'Top')
    const other = await edge(page.locator(`#card-${blocked}`), 'Top')
    if (forced) expect(target.width).toBeGreaterThan(other.width)
    else expect(target.color).not.toBe(other.color)
    await expect(page.locator(`#card-${plain}`)).toHaveAttribute('data-target', 'true')

    // The closed Move control keeps an edge in forced colours, where a transparent one would vanish.
    const closed = await page.locator(`#card-${blocked} details`).evaluate((element) => getComputedStyle(element).borderTopColor)
    if (forced) expect(closed).not.toBe('rgba(0, 0, 0, 0)')
    else expect(closed).toBe('rgba(0, 0, 0, 0)')
  })
}

test('there is no horizontal scroll at 768px on the board, with a card marked, and on the New card form', async ({ page }) => {
  await page.setViewportSize({ width: 768, height: 900 })
  await signedIn(page)
  const { slug, plain } = await boardProject(page)
  for (const path of [`/projects/${slug}/board`, `/projects/${slug}/board?card=${plain}`, `/projects/${slug}/cards/new`]) {
    await page.goto(path)
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)
    expect(overflow, path).toBeLessThanOrEqual(0)
  }
})

test('a closed Move control is quiet: regular weight, muted ink, and its chevron on the card text edge', async ({ page }) => {
  await signedIn(page)
  const { slug, plain } = await boardProject(page)
  await page.goto(`/projects/${slug}/board`)
  const look = await page.locator(`#card-${plain}`).evaluate((element) => {
    const summary = element.querySelector('summary') as HTMLElement
    const title = element.querySelector('.ao-card-title') as HTMLElement
    const style = getComputedStyle(summary)
    const muted = document.createElement('span')
    muted.style.color = 'var(--ink-muted)'
    document.body.append(muted)
    const mutedColour = getComputedStyle(muted).color
    muted.remove()
    return {
      weight: parseInt(style.fontWeight, 10),
      colour: style.color,
      muted: mutedColour,
      // The chevron is the summary's ::before; its left edge against the title's.
      chevron: summary.getBoundingClientRect().left + parseFloat(getComputedStyle(summary, '::before').marginLeft) - title.getBoundingClientRect().left,
    }
  })
  expect(look.weight).toBe(400)
  expect(look.colour).toBe(look.muted)
  expect(Math.abs(look.chevron)).toBeLessThanOrEqual(2)
})

test('the dots between the number, the type and the priority are visual only', async ({ page }) => {
  await signedIn(page)
  const { slug, plain } = await boardProject(page)
  await page.goto(`/projects/${slug}/board`)
  const content = await page.locator(`#card-${plain} .ao-card-meta > span + span`).first().evaluate((element) => getComputedStyle(element, '::before').content)
  // `"·" / ""`: the dot is drawn and its text alternative is empty.
  expect(content).toMatch(/["']\s*\/\s*["']/)
})

for (const forced of [false, true]) {
  test(`the chevron of a closed Move control ${forced ? 'has room inside its edge in forced colours, where the edge is always drawn' : 'sits on the card text edge, where the edge is not drawn'}`, async ({ page }) => {
    if (forced) await page.emulateMedia({ forcedColors: 'active' })
    await signedIn(page)
    const { slug, plain } = await boardProject(page)
    await page.goto(`/projects/${slug}/board`)
    const look = await page.locator(`#card-${plain} details`).evaluate((element) => {
      const summary = element.querySelector('summary') as HTMLElement
      const edge = parseFloat(getComputedStyle(element).borderLeftWidth)
      const chevron = summary.getBoundingClientRect().left + parseFloat(getComputedStyle(summary).paddingLeft) + parseFloat(getComputedStyle(summary, '::before').marginLeft)
      return { gap: chevron - (element.getBoundingClientRect().left + edge), borderColour: getComputedStyle(element).borderLeftColor }
    })
    if (forced) {
      expect(look.borderColour).not.toBe('rgba(0, 0, 0, 0)')
      expect(look.gap).toBeGreaterThanOrEqual(4)
    } else {
      expect(look.gap).toBeLessThanOrEqual(1)
    }
  })
}

// ---------------------------------------------------------------- the card page

async function cardProject(page: Page) {
  const slug = await newProject(page)
  await seedCards(slug, [
    {
      title: 'Design check',
      stage: 'ready',
      approved: true,
      priority: 'high',
      blockedReason: 'Waiting for a key.\nSecond line.',
      texts: { problem: 'A problem.\nOn two lines.' },
      criteria: ['One', 'Two'],
    },
    { title: 'Archived check', stage: 'refining', archived: true },
  ])
  return slug
}

test('on the card page the Edit link, an Edit summary and a textarea show the one 2px focus ring, and a refused confirmation is marked invalid', async ({ page }) => {
  await signedIn(page)
  const slug = await cardProject(page)
  await page.goto(`/projects/${slug}/cards/1`)

  const edit = page.getByRole('link', { name: 'Edit card #1' })
  await tabTo(page, edit)
  expect(await outline(edit)).toEqual({ width: '2px', style: 'solid', offset: '2px' })
  const summary = page.locator('#criterion-1 summary').filter({ hasText: 'Edit AC1' })
  await tabTo(page, summary)
  expect(await outline(summary)).toEqual({ width: '2px', style: 'solid', offset: '2px' })
  await page.keyboard.press('Enter')
  const area = page.locator('#criterion-1').getByLabel('Text of AC1')
  await tabTo(page, area)
  const ring = await area.evaluate((element) => {
    const style = getComputedStyle(element)
    return { width: style.outlineWidth, style: style.outlineStyle }
  })
  expect(ring).toEqual({ width: '2px', style: 'solid' })

  // An approved card: saving without the confirmation marks the checkbox invalid with the danger edge, not the accent ring.
  await page.goto(`/projects/${slug}/cards/1/edit`)
  await page.getByLabel('Title', { exact: true }).fill('Changed for the design check')
  await page.getByRole('button', { name: 'Save changes' }).click()
  const box = page.getByLabel('Send the card back to Refining and remove its approval')
  await expect(box).toHaveAttribute('aria-invalid', 'true')
  await expect(box).toBeFocused()
  const edge = await box.evaluate((element) => {
    const probe = document.createElement('span')
    probe.style.color = 'var(--danger)'
    document.body.append(probe)
    const danger = getComputedStyle(probe).color
    probe.remove()
    return { border: getComputedStyle(element).borderTopColor, danger }
  })
  expect(edge.border).toBe(edge.danger)
})

test('in forced colours the checklist, the blocked notice, the archived badge and the confirmation read without fills', async ({ page }) => {
  await page.emulateMedia({ forcedColors: 'active' })
  await signedIn(page)
  const slug = await cardProject(page)
  await page.goto(`/projects/${slug}/cards/1`)

  // The Done and Missing words are plain text colour (their meaning is the word, not a colour), and the icons are drawn in system colours.
  const list = page.getByRole('region', { name: 'Definition of Ready' })
  const done = list.locator('li[data-done] .ao-checklist-state').first()
  const missing = list.locator('li:not([data-done]) .ao-checklist-state').first()
  await expect(done).toHaveText('Done')
  await expect(missing).toHaveText('Missing')
  expect(await done.evaluate((e) => getComputedStyle(e).color)).toBe(await missing.evaluate((e) => getComputedStyle(e).color))
  const icon = (target: Locator) => target.locator('xpath=..').locator('.ao-checklist-label').evaluate((e) => getComputedStyle(e, '::before').backgroundColor)
  expect(await icon(done)).not.toBe(await icon(missing))

  // The blocked notice keeps a solid 2px edge; the word is there too.
  const blocked = page.locator('.ao-callout-warn').filter({ hasText: 'Blocked' })
  await expect(blocked).toBeVisible()
  expect(await blocked.evaluate((e) => ({ width: getComputedStyle(e).borderTopWidth, style: getComputedStyle(e).borderTopStyle }))).toEqual({
    width: '2px',
    style: 'solid',
  })

  // An archived card's badge is dashed, which a fill could not say.
  await page.goto(`/projects/${slug}/cards/2`)
  const badge = page.locator('.ao-badge-archived')
  await expect(badge).toHaveText('Archived')
  expect(await badge.evaluate((e) => getComputedStyle(e).borderTopStyle)).toBe('dashed')

  // The edit form of the approved card: the flags are native checkboxes and the warning has a solid edge.
  await page.goto(`/projects/${slug}/cards/1/edit`)
  const flag = page.getByLabel('Touches the UI')
  expect(await flag.evaluate((e) => getComputedStyle(e).appearance)).toBe('auto')
  const warning = page.locator('.ao-callout-warn')
  expect(await warning.evaluate((e) => getComputedStyle(e).borderTopWidth)).toBe('2px')
})

test('in forced colours a handoff box keeps a visible edge and a removed line keeps its dashed edge', async ({ page }) => {
  await page.emulateMedia({ forcedColors: 'active' })
  await signedIn(page)
  const slug = await newProject(page)
  await seedCards(slug, [{ title: 'Thread edges', stage: 'refining', priority: 'high', texts: { problem: 'A problem.' }, criteria: ['One'] }])
  await seedHistory(slug, 1, [
    { kind: 'create', from: null, to: 'backlog' },
    { kind: 'move', from: 'backlog', to: 'refining', note: 'Pulled in.', verified: 'The page opens.' },
    { kind: 'move', from: 'refining', to: 'backlog', note: 'This text is removed.' },
  ])
  await removeHandoffText(slug, 1, 3)
  await page.goto(`/projects/${slug}/cards/1`)
  const edge = (target: Locator) =>
    target.evaluate((e) => {
      const style = getComputedStyle(e)
      return { width: style.borderTopWidth, style: style.borderTopStyle, color: style.borderTopColor }
    })
  const box = await edge(page.locator('.ao-handoff').first())
  expect(box.style).toBe('solid')
  expect(box.width).toBe('1px')
  expect(box.color).not.toBe('rgba(0, 0, 0, 0)')
  const removed = await edge(page.locator('.ao-entry-removed'))
  expect(removed.style).toBe('dashed')
  expect(removed.width).toBe('1px')
  expect(removed.color).not.toBe('rgba(0, 0, 0, 0)')
  await expect(page.locator('.ao-entry-removed')).toContainText('Text removed by')
})

for (const forced of [false, true]) {
  test(`an entry that is the address target shows the accent bar${forced ? ', and Highlight in forced colours' : ''}`, async ({ page }) => {
    if (forced) await page.emulateMedia({ forcedColors: 'active' })
    await signedIn(page)
    const slug = await newProject(page)
    await seedCards(slug, [{ title: 'Thread target', stage: 'refining', priority: 'high', texts: { problem: 'A problem.' }, criteria: ['One'] }])
    await seedHistory(slug, 1, [
      { kind: 'create', from: null, to: 'backlog' },
      { kind: 'move', from: 'backlog', to: 'refining', note: 'Pulled in.' },
    ])
    await page.goto(`/projects/${slug}/cards/1#m2`)
    const bar = await page.locator('#m2').evaluate((e) => {
      const style = getComputedStyle(e, '::before')
      const probe = document.createElement('span')
      probe.style.background = 'Highlight'
      document.body.append(probe)
      const highlight = getComputedStyle(probe).backgroundColor
      probe.remove()
      return { width: style.width, fill: style.backgroundColor, highlight }
    })
    expect(bar.width).toBe('3px')
    // Only the bar marks it: a real navigation to #m2 must not focus the entry, so the global focus outline is not drawn around it.
    const ring = await page.locator('#m2').evaluate((e) => ({ style: getComputedStyle(e).outlineStyle, width: getComputedStyle(e).outlineWidth, focused: e === document.activeElement }))
    expect(ring.focused).toBe(false)
    expect(ring.style === 'none' || ring.width === '0px').toBe(true)
    expect(bar.fill).not.toBe('rgba(0, 0, 0, 0)')
    if (forced) expect(bar.fill).toBe(bar.highlight)
    // Another entry shows no bar.
    expect(await page.locator('#m1').evaluate((e) => getComputedStyle(e, '::before').content)).toBe('none')
  })
}

test('there is no horizontal scroll at 768px on the card page, its edit form and an archived card', async ({ page }) => {
  await page.setViewportSize({ width: 768, height: 900 })
  await signedIn(page)
  const slug = await cardProject(page)
  for (const path of [`/projects/${slug}/cards/1`, `/projects/${slug}/cards/1/edit`, `/projects/${slug}/cards/2`, `/projects/${slug}/cards/2/edit`]) {
    await page.goto(path)
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)
    expect(overflow, path).toBeLessThanOrEqual(0)
  }
})

test('the card page text keeps to the reading width and wraps long strings, and the stage badge is bordered', async ({ page }) => {
  await signedIn(page)
  const slug = await cardProject(page)
  await page.goto(`/projects/${slug}/cards/1`)
  const prose = await page
    .locator('.ao-md')
    .first()
    .evaluate((e) => ({ max: getComputedStyle(e).maxWidth, wrap: getComputedStyle(e).overflowWrap }))
  expect(prose).toEqual({ max: '672px', wrap: 'anywhere' })
  expect(await page.locator('.ao-cardpage .ao-badge-stage').evaluate((e) => getComputedStyle(e).borderTopWidth)).toBe('1px')
})

for (const forced of [false, true]) {
  test(`a closed criterion tool is quiet text with a chevron${forced ? ', and its edge is always drawn in forced colours' : ', with no edge and no fill'}`, async ({ page }) => {
    if (forced) await page.emulateMedia({ forcedColors: 'active' })
    await signedIn(page)
    const slug = await cardProject(page)
    await page.goto(`/projects/${slug}/cards/1`)
    const look = await page.locator('#criterion-1 details').first().evaluate((element) => {
      const summary = element.querySelector('summary') as HTMLElement
      const style = getComputedStyle(element)
      return {
        weight: parseInt(getComputedStyle(summary).fontWeight, 10),
        height: summary.getBoundingClientRect().height,
        edge: style.borderTopColor,
        fill: style.backgroundColor,
      }
    })
    expect(look.weight).toBe(400)
    expect(look.height).toBeGreaterThanOrEqual(24)
    if (forced) expect(look.edge).not.toBe('rgba(0, 0, 0, 0)')
    else {
      expect(look.edge).toBe('rgba(0, 0, 0, 0)')
      expect(look.fill).toBe('rgba(0, 0, 0, 0)')
    }
    // Open, it is the bordered panel again.
    await page.locator('#criterion-1 summary').first().click()
    expect((await page.locator('#criterion-1 details').first().evaluate((e) => getComputedStyle(e).borderTopColor))).not.toBe('rgba(0, 0, 0, 0)')
  })
}

// The actions panel, the links and the thread of the card page (DESIGN.md, "The card actions and the thread").
async function actionsProject(page: Page) {
  const slug = await newProject(page)
  await seedCards(slug, [{ title: 'Actions check', stage: 'awaiting-approval', priority: 'high', texts: { problem: 'A problem.' }, criteria: ['One'] }])
  await seedHistory(slug, 1, [
    { kind: 'create', from: null, to: 'backlog' },
    { kind: 'move', from: 'backlog', to: 'refining', note: 'Pulled in.\nWith a second line.' },
    { kind: 'move', from: 'refining', to: 'awaiting-approval' },
  ])
  return slug
}

for (const forced of [false, true]) {
  test(`in the actions panel a closed disclosure is quiet and an open one is a bordered panel, and the confirming button is the only destructive one (${forced ? 'forced colours' : 'normal'})`, async ({ page }) => {
    if (forced) await page.emulateMedia({ forcedColors: 'active' })
    await signedIn(page)
    const slug = await actionsProject(page)
    await page.goto(`/projects/${slug}/cards/1`)
    const panel = page.getByRole('region', { name: 'Actions', exact: true })
    const block = panel.locator('details').filter({ has: page.locator('summary', { hasText: 'Block' }) })
    const closed = await block.evaluate((e) => ({ edge: getComputedStyle(e).borderTopColor, fill: getComputedStyle(e).backgroundColor }))
    if (forced) expect(closed.edge).not.toBe('rgba(0, 0, 0, 0)')
    else expect(closed).toEqual({ edge: 'rgba(0, 0, 0, 0)', fill: 'rgba(0, 0, 0, 0)' })
    await block.locator('summary').click()
    await page.waitForTimeout(180)
    expect(await block.evaluate((e) => getComputedStyle(e).borderTopColor)).not.toBe('rgba(0, 0, 0, 0)')
    // The Block button is solid, Approve is solid, and the only destructive control is the archive confirmation.
    await expect(block.getByRole('button', { name: 'Block card' })).toHaveAttribute('data-variant', 'solid')
    await expect(panel.locator('[data-variant="destructive"]')).toHaveCount(1)
    await expect(panel.locator('[data-variant="destructive"]')).toHaveText('Yes, archive card #1')
    await expect(panel.getByRole('button', { name: 'Approve', exact: true })).toHaveAttribute('data-variant', 'solid')
  })

  test(`a person in the thread is a round glyph and an agent a rounded square (${forced ? 'forced colours' : 'normal'})`, async ({ page }) => {
    if (forced) await page.emulateMedia({ forcedColors: 'active' })
    await signedIn(page)
    const slug = await actionsProject(page)
    await page.goto(`/projects/${slug}/cards/1`)
    // An agent row is made in the page: no test agent exists, and the shape is a matter of the stylesheet.
    const shapes = await page.evaluate(() => {
      const make = (kind: string) => {
        const span = document.createElement('span')
        span.className = 'ao-actor'
        span.dataset.kind = kind
        document.body.append(span)
        const style = getComputedStyle(span)
        const result = { radius: style.borderTopLeftRadius, width: style.width, height: style.height, fill: style.backgroundColor }
        span.remove()
        return result
      }
      return { human: make('human'), agent: make('agent') }
    })
    expect(shapes.human.width).toBe(shapes.human.height)
    expect(shapes.human.radius).toBe('50%')
    expect(shapes.agent.radius).toBe('3px')
    if (forced) expect(shapes.human.fill).toBe(shapes.agent.fill)
    else expect(shapes.human.fill).not.toBe(shapes.agent.fill)
    await expect(page.locator('.ao-thread .ao-actor[data-kind="human"]')).toHaveCount(3)
  })
}

test('there is no horizontal scroll at 768px on the card page with the actions open, the links form open and a thread', async ({ page }) => {
  await page.setViewportSize({ width: 768, height: 900 })
  await signedIn(page)
  const slug = await actionsProject(page)
  await page.goto(`/projects/${slug}/cards/1`)
  for (const summary of ['Move', 'Send back', 'Block', 'Archive', 'Edit links']) await page.locator('summary', { hasText: summary }).first().click()
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)
  expect(overflow).toBeLessThanOrEqual(0)
})

/** Adds an agent through the page's own form, so a members row with two controls exists. */
async function addAgentRow(page: Page, slug: string, name: string, handle: string, roles: string[]) {
  await page.goto(`/projects/${slug}/members`)
  const form = page.getByRole('region', { name: 'Add an agent' })
  await form.getByLabel('Display name').fill(name)
  await form.getByLabel('Handle').fill(handle)
  await form.getByLabel('Agent kind').fill('grok')
  for (const role of roles) await form.getByLabel(role, { exact: true }).check()
  await form.getByRole('button', { name: 'Add agent' }).click()
  await expect(page.getByRole('status')).toHaveText(`Added @${handle}.`)
}

for (const forced of [false, true]) {
  test(`the member mark that holds initials keeps its shape, a real edge and legible letters (${forced ? 'forced colours' : 'normal'})`, async ({ page }) => {
    if (forced) await page.emulateMedia({ forcedColors: 'active' })
    await signedIn(page)
    const slug = await newProject(page)
    await page.goto(`/projects/${slug}/members`)
    // The owner is a real person mark; an agent mark is made in the page, as for the history glyph above.
    const owner = page.locator('li.ao-member .ao-actor-lg').first()
    await expect(owner).toHaveAttribute('aria-hidden', 'true')
    expect(await owner.textContent()).toMatch(/^\S{1,2}$/u)
    const marks = await page.evaluate(() => {
      const make = (kind: string, text: string) => {
        const span = document.createElement('span')
        span.className = 'ao-actor ao-actor-lg'
        span.dataset.kind = kind
        span.textContent = text
        document.body.append(span)
        const s = getComputedStyle(span)
        const range = document.createRange()
        range.selectNodeContents(span)
        const result = {
          radius: s.borderTopLeftRadius,
          width: s.width,
          height: s.height,
          edgeWidth: s.borderTopWidth,
          edgeStyle: s.borderTopStyle,
          edge: s.borderTopColor,
          fill: s.backgroundColor,
          ink: s.color,
          text: range.getBoundingClientRect().width,
          inner: span.clientWidth,
        }
        span.remove()
        return result
      }
      return { human: make('human', 'AG'), agent: make('agent', 'RO'), wide: ['MM', 'WW', '王小'].map((t) => make('human', t)) }
    })
    for (const mark of [marks.human, marks.agent]) {
      expect(mark.width).toBe('36px')
      expect(mark.height).toBe('36px')
      expect(mark.edgeStyle).toBe('solid')
      expect(parseFloat(mark.edgeWidth)).toBeGreaterThanOrEqual(2)
      expect(mark.edge).not.toBe('rgba(0, 0, 0, 0)')
      expect(mark.ink).not.toBe(mark.fill)
    }
    expect(marks.human.radius).toBe('50%')
    expect(marks.agent.radius).toBe('8px')
    if (forced) expect(marks.human.edge).toBe(marks.agent.edge)
    else expect(marks.human.edge).not.toBe(marks.agent.edge)
    // Two wide letters stay clear of the round edge.
    for (const mark of marks.wide) expect(mark.inner - mark.text).toBeGreaterThanOrEqual(4)
  })
}

for (const mode of ['light', 'dark', 'forced'] as const) {
  test(`a disabled member's mark is a dashed well with muted letters, for an agent and a person alike (${mode})`, async ({ page }) => {
    if (mode === 'forced') await page.emulateMedia({ forcedColors: 'active' })
    else await page.emulateMedia({ colorScheme: mode })
    await signedIn(page)
    const slug = await newProject(page)
    await page.goto(`/projects/${slug}/members`)
    // No disabled member exists to look at, so one is made in the page; the rule is a matter of the stylesheet.
    const look = await page.evaluate((forced) => {
      const probe = (css: string) => {
        const el = document.createElement('span')
        el.style.cssText = css
        document.body.append(el)
        const s = getComputedStyle(el)
        const result = { border: s.borderTopColor, color: s.color }
        el.remove()
        return result
      }
      const expected = forced ? probe('border: 2px solid GrayText; color: GrayText') : probe('border: 2px solid var(--line-strong); color: var(--ink-muted)')
      const li = document.createElement('li')
      li.className = 'ao-member'
      li.dataset.disabled = 'true'
      const read = (kind: string) => {
        const span = document.createElement('span')
        span.className = 'ao-actor ao-actor-lg'
        span.dataset.kind = kind
        span.textContent = 'OB'
        li.append(span)
        return span
      }
      const list = document.createElement('ul')
      list.append(li)
      document.body.append(list)
      const marks = ['agent', 'human'].map((kind) => {
        const s = getComputedStyle(read(kind))
        return { edge: s.borderTopColor, style: s.borderTopStyle, fill: s.backgroundColor, ink: s.color }
      })
      list.remove()
      return { expected, marks }
    }, mode === 'forced')
    for (const mark of look.marks) {
      expect(mark.edge).toBe(look.expected.border)
      expect(mark.ink).toBe(look.expected.color)
      expect(mark.style).toBe('dashed')
      if (mode !== 'forced') expect(mark.fill).toBe('rgba(0, 0, 0, 0)')
    }
  })
}

for (const forced of [false, true]) {
  test(`on the members page a closed Change roles is quiet text with a chevron${forced ? ', and its edge is always drawn in forced colours' : ', with no edge and no fill'}`, async ({ page }) => {
    if (forced) await page.emulateMedia({ forcedColors: 'active' })
    await signedIn(page)
    const slug = await newProject(page)
    await page.goto(`/projects/${slug}/members`)
    const panel = page.locator('li.ao-member details.ao-quiet-panel').first()
    const look = await panel.evaluate((element) => {
      const style = getComputedStyle(element)
      const summaryElement = element.querySelector('summary') as Element
      const summary = getComputedStyle(summaryElement)
      const chevron = getComputedStyle(summaryElement, '::before')
      return {
        edge: style.borderTopColor,
        fill: style.backgroundColor,
        weight: summary.fontWeight,
        height: summaryElement.getBoundingClientRect().height,
        chevron: chevron.content,
      }
    })
    expect(look.weight).toBe('400')
    expect(look.height).toBeGreaterThanOrEqual(24)
    expect(look.chevron).toBe('""')
    if (forced) expect(look.edge).not.toBe('rgba(0, 0, 0, 0)')
    else {
      expect(look.edge).toBe('rgba(0, 0, 0, 0)')
      expect(look.fill).toBe('rgba(0, 0, 0, 0)')
    }
    // Opened, it is the bordered panel and takes the whole row.
    await panel.locator('summary').click()
    const open = await panel.evaluate((element) => ({ edge: getComputedStyle(element).borderTopColor, width: element.getBoundingClientRect().width, row: (element.parentElement as Element).getBoundingClientRect().width }))
    expect(open.edge).not.toBe('rgba(0, 0, 0, 0)')
    expect(open.width).toBeGreaterThanOrEqual(open.row - 28)
  })
}

test('at 1280px every members row has the same columns, and opening a panel moves nothing else in its row', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 })
  await signedIn(page)
  const slug = await newProject(page)
  await addAgentRow(page, slug, 'Robo Grok', `robo${runId()}`, ['Developer', 'QA'])
  const rolesLeft = (row: Locator) => row.locator('.ao-member-roles').evaluate((element) => Math.round(element.getBoundingClientRect().left))
  const rows = page.locator('li.ao-member')
  await expect(rows).toHaveCount(2)
  const person = rows.filter({ hasText: 'Person' })
  const agent = rows.filter({ hasText: 'Agent (grok)' })
  const x = await rolesLeft(person)
  expect(await rolesLeft(agent)).toBe(x)
  const sibling = await rolesLeft(person)
  // Opening a panel in the agent's row moves neither the roles nor the other row.
  const heightBefore = await person.evaluate((element) => element.getBoundingClientRect().height)
  await agent.locator('summary', { hasText: 'Change roles' }).click()
  await expect(agent.locator('details[open]')).toHaveCount(1)
  expect(await rolesLeft(agent)).toBe(x)
  expect(await rolesLeft(person)).toBe(sibling)
  expect(await person.evaluate((element) => element.getBoundingClientRect().height)).toBe(heightBefore)
  // The open panel spans the whole row.
  const spans = await agent.evaluate((li) => {
    const panel = li.querySelector('details[open]') as Element
    const row = li.getBoundingClientRect()
    const box = panel.getBoundingClientRect()
    return { left: box.left - row.left, right: row.right - box.right }
  })
  expect(spans.left).toBeLessThanOrEqual(14)
  expect(spans.right).toBeLessThanOrEqual(14)
})

test('the members list has no sideways scroll at 390px, with an agent that has a long name, and with a panel open', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 800 })
  await signedIn(page)
  const slug = await newProject(page)
  await addAgentRow(page, slug, 'Maximiliano Alejandro de la Santisima Trinidad Fernandez-Villaverde y Montenegro-Castellanos', `long${runId()}`, ['Developer', 'QA'])
  const overflow = () => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)
  expect(await overflow()).toBeLessThanOrEqual(0)
  const agent = page.locator('li.ao-member', { hasText: 'Agent (grok)' })
  await expect(agent.locator('details.ao-quiet-panel')).toHaveCount(3)
  await agent.locator('summary', { hasText: 'Change roles' }).click()
  expect(await overflow()).toBeLessThanOrEqual(0)
  await agent.locator('summary', { hasText: 'Tokens' }).click()
  expect(await overflow()).toBeLessThanOrEqual(0)
  await agent.locator('summary', { hasText: 'Disable' }).click()
  expect(await overflow()).toBeLessThanOrEqual(0)
})

// ---------------------------------------------------------------- The Tokens panel on the members page

// A token is on screen in these tests. This file takes a screenshot of a failure (its config cannot be changed in a group), so
// the token's text is replaced by a filler of the same length as soon as it is on screen, and the page is blanked after a
// failure (Playwright's error context holds the page's text).
test.describe('the Tokens panel', () => {
  test.afterEach(async ({ page }, testInfo) => {
    if (testInfo.errors.length > 0) await page.goto('about:blank').catch(() => undefined)
  })

  /** A project with one agent whose Tokens panel is open and holds one token, the reveal box shown. */
  async function withToken(page: Page) {
    await signedIn(page)
    const slug = await newProject(page)
    await addAgentRow(page, slug, 'Robo Grok', `robo${runId()}`, ['Developer', 'QA'])
    const agent = page.locator('li.ao-member', { hasText: 'Agent (grok)' })
    const tokens = agent.locator('details.ao-quiet-panel').filter({ has: page.locator('summary', { hasText: /^Tokens/ }) })
    return { slug, agent, tokens }
  }

  async function createOne(page: Page, agent: Locator, tokens: Locator) {
    await tokens.locator('summary').click()
    await tokens.getByLabel('Label').fill('design check')
    const answered = page.waitForResponse((response) => response.request().method() === 'POST' && 'next-action' in response.request().headers())
    await tokens.getByRole('button', { name: /^Create token/ }).click()
    await answered
    // Swap the token's text in the same in-page wait that finds the element, so no failure can screenshot it.
    await page.waitForFunction(() => {
      const element = document.querySelector('.ao-secret')
      if (!element) return false
      element.textContent = 'a'.repeat(47)
      return true
    })
    await expect(agent.locator('.ao-secret')).toBeVisible()
  }

  for (const forced of [false, true]) {
    test(`a closed Tokens is quiet text with a chevron like Change roles${forced ? ', and its edge is always drawn in forced colours' : ', with no edge and no fill'}; opened it is the bordered panel on the whole row`, async ({ page }) => {
      if (forced) await page.emulateMedia({ forcedColors: 'active' })
      await page.setViewportSize({ width: 1280, height: 900 })
      const { tokens } = await withToken(page)
      const look = await tokens.evaluate((element) => {
        const style = getComputedStyle(element)
        const summaryElement = element.querySelector('summary') as Element
        return {
          edge: style.borderTopColor,
          fill: style.backgroundColor,
          weight: getComputedStyle(summaryElement).fontWeight,
          chevron: getComputedStyle(summaryElement, '::before').content,
        }
      })
      expect(look.weight).toBe('400')
      expect(look.chevron).toBe('""')
      if (forced) expect(look.edge).not.toBe('rgba(0, 0, 0, 0)')
      else {
        expect(look.edge).toBe('rgba(0, 0, 0, 0)')
        expect(look.fill).toBe('rgba(0, 0, 0, 0)')
      }
      await tokens.locator('summary').click()
      const open = await tokens.evaluate((element) => ({ edge: getComputedStyle(element).borderTopColor, width: element.getBoundingClientRect().width, row: (element.parentElement as Element).getBoundingClientRect().width }))
      expect(open.edge).not.toBe('rgba(0, 0, 0, 0)')
      expect(open.width).toBeGreaterThanOrEqual(open.row - 28)
    })
  }

  test('at 1280px the three controls have their own columns, the same on the person row and the agent row, and opening Tokens keeps every row on the same columns', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 900 })
    const { agent, tokens } = await withToken(page)
    const person = page.locator('li.ao-member', { hasText: 'Person' })
    const left = (target: Locator) => target.evaluate((element) => Math.round(element.getBoundingClientRect().left))
    const changeRoles = (row: Locator) => row.locator('summary', { hasText: /^Change roles/ })
    expect(await left(changeRoles(agent))).toBe(await left(changeRoles(person)))
    const x = [await left(changeRoles(agent)), await left(agent.locator('summary', { hasText: /^Tokens/ })), await left(agent.locator('summary', { hasText: /^Disable/ }))]
    expect(x[1]).toBeGreaterThan(x[0]!)
    expect(x[2]).toBeGreaterThan(x[1]!)
    const roles = (row: Locator) => row.locator('.ao-member-roles').evaluate((element) => Math.round(element.getBoundingClientRect().left))
    expect(await roles(agent)).toBe(await roles(person))
    // Opened, the panel leaves its column, so the columns only an agent uses may shrink (as when Disable opens); the rows share
    // them, so the roles still start at the same x on both, and the panel spans the row.
    await tokens.locator('summary').click()
    expect(await roles(agent)).toBe(await roles(person))
    expect(await left(changeRoles(agent))).toBe(await left(changeRoles(person)))
    const spans = await tokens.evaluate((element) => ({ width: element.getBoundingClientRect().width, row: (element.parentElement as Element).getBoundingClientRect().width }))
    expect(spans.width).toBeGreaterThanOrEqual(spans.row - 28)
  })

  for (const forced of [false, true]) {
    test(`the reveal box and the token have a real edge${forced ? ' in forced colours (CanvasText, and the chip keeps its border)' : ' (line-strong)'}, and Confirm revoke has its destructive edge`, async ({ page }) => {
      if (forced) await page.emulateMedia({ forcedColors: 'active' })
      await page.setViewportSize({ width: 1280, height: 900 })
      const { agent, tokens } = await withToken(page)
      await createOne(page, agent, tokens)
      const box = await agent.locator('.ao-token-reveal').evaluate((element) => {
        const style = getComputedStyle(element)
        return { width: style.borderTopWidth, style: style.borderTopStyle, color: style.borderTopColor }
      })
      expect(box.width).toBe('1px')
      expect(box.style).toBe('solid')
      expect(box.color).not.toBe('rgba(0, 0, 0, 0)')
      const chip = await agent.locator('.ao-secret').evaluate((element) => ({ width: getComputedStyle(element).borderTopWidth, style: getComputedStyle(element).borderTopStyle }))
      if (forced) expect(chip).toEqual({ width: '1px', style: 'solid' })
      // The edge is the strong one: not the faint list line.
      const faint = await agent.evaluate((element) => {
        const probe = document.createElement('div')
        probe.style.borderTop = '1px solid var(--line)'
        element.appendChild(probe)
        const color = getComputedStyle(probe).borderTopColor
        probe.remove()
        return color
      })
      if (!forced) expect(box.color).not.toBe(faint)

      // Confirm revoke: a destructive button, with its double border in forced colours.
      await tokens.locator('.ao-tokens li').first().locator('summary', { hasText: /^Revoke/ }).click()
      const confirm = await tokens.getByRole('button', { name: /^Confirm revoke/ }).evaluate((element) => ({ style: getComputedStyle(element).borderTopStyle, width: getComputedStyle(element).borderTopWidth }))
      if (forced) expect(confirm).toEqual({ style: 'double', width: '2px' })
      else expect(confirm.width).not.toBe('0px')
    })
  }

  test('at 768px with Tokens open, the reveal shown and a revoke confirmation open the page does not scroll sideways', async ({ page }) => {
    await page.setViewportSize({ width: 768, height: 900 })
    const { agent, tokens } = await withToken(page)
    await createOne(page, agent, tokens)
    await tokens.locator('.ao-tokens li').first().locator('summary', { hasText: /^Revoke/ }).click()
    await agent.locator('summary', { hasText: /^Change roles/ }).click()
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0)
  })
})

// ---------------------------------------------------------------- Markdown in the card texts

for (const forced of [false, true]) {
  test(`Markdown on the card page: a quote and table cells have an edge, a link is underlined and coloured like ours, the table shows the one focus ring${forced ? ', and the code block has a real border in forced colours' : ''}`, async ({ page }) => {
    if (forced) await page.emulateMedia({ forcedColors: 'active' })
    await signedIn(page)
    const slug = await newProject(page)
    await seedCards(slug, [
      {
        title: 'Markdown design',
        texts: { problem: '> quoted\n\n```\ncode block\n```\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n[a link](https://example.test/x)\n\n## Later heading\n\ntext', technicalApproach: 'Plain' },
      },
    ])
    await page.goto(`/projects/${slug}/cards/1`)
    const md = page.locator('.ao-md').first()
    const width = (target: Locator, property: 'borderInlineStartWidth' | 'borderTopWidth') => target.evaluate((e, p) => getComputedStyle(e)[p], property)
    expect(await width(md.locator('blockquote'), 'borderInlineStartWidth')).toBe('3px')
    expect(await width(md.locator('td').first(), 'borderTopWidth')).toBe('1px')
    expect(await width(md.locator('th').first(), 'borderTopWidth')).toBe('1px')
    // Only the block has a border; the code inside it (the inline chip's border in forced colours) has none.
    expect(await width(md.locator('pre code'), 'borderTopWidth')).toBe('0px')
    if (forced) expect(await width(md.locator('pre'), 'borderTopWidth')).toBe('1px')
    // A heading after other content has room above it (1rem), more than the 0.5rem between blocks.
    expect(await md.locator('h5').evaluate((e) => getComputedStyle(e).marginTop)).toBe('16px')
    expect(await md.locator('blockquote').evaluate((e) => getComputedStyle(e).marginTop)).toBe('0px')
    const link = md.getByRole('link', { name: /a link/ })
    expect(await link.evaluate((e) => getComputedStyle(e).textDecorationLine)).toBe('underline')
    const reference = await link.evaluate((e) => {
      const probe = document.createElement('a')
      probe.className = 'ao-link'
      probe.href = '#'
      e.parentElement!.appendChild(probe)
      const color = getComputedStyle(probe).color
      probe.remove()
      return color
    })
    expect(await link.evaluate((e) => getComputedStyle(e).color)).toBe(reference)
    const region = md.locator('.ao-md-table')
    await tabTo(page, region)
    expect(await outline(region)).toEqual({ width: '2px', style: 'solid', offset: '2px' })
  })
}

test('a numbered list starting at 123456789 keeps its marker inside the card at 390px', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 900 })
  await signedIn(page)
  const slug = await newProject(page)
  await seedCards(slug, [{ title: 'Big numbers', texts: { problem: '123456789. first huge\n123456790. second huge\n\n3. three\n4. four' } }])
  await page.goto(`/projects/${slug}/cards/1`)
  const lists = page.locator('.ao-md ol')
  // The marker is not in the DOM, so check what puts it inside: the list has no inline-start padding, its items sit inside
  // the text column, and the page does not scroll sideways.
  const column = await page.locator('.ao-md').first().boundingBox()
  for (const list of await lists.all()) {
    expect(await list.evaluate((e) => ({ position: getComputedStyle(e).listStylePosition, padding: getComputedStyle(e).paddingInlineStart }))).toEqual({ position: 'inside', padding: '0px' })
    const box = await list.locator('li').first().boundingBox()
    expect(box!.x).toBeGreaterThanOrEqual(column!.x - 0.5)
  }
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0)
})

// ---------------------------------------------------------------- writing in the thread (DESIGN.md, "Writing in the thread")

/** A card with a thread made through the writing box: a blocking question to the Approver (m1) and a comment (m2). */
async function writtenThread(page: Page) {
  const slug = await newProject(page)
  await seedCards(slug, [{ title: 'Thread writing', stage: 'refining', priority: 'high', texts: { problem: 'A problem.' }, criteria: ['One'] }])
  await page.goto(`/projects/${slug}/cards/1`)
  const box = page.locator('form[data-form="thread-composer"]')
  const submit = async () => {
    const answered = page.waitForResponse((r) => r.request().method() === 'POST' && 'next-action' in r.request().headers())
    await box.getByRole('button', { name: 'Post', exact: true }).click()
    await answered
  }
  await box.getByLabel('Question', { exact: true }).check()
  await box.getByLabel('Question for').selectOption({ label: 'Approver' })
  await box.getByLabel(/^Blocking:/).check()
  await box.getByLabel(/^Message/).fill('Is this **blocking**?')
  await submit()
  await expect(page.locator('#m1')).toBeVisible()
  await box.getByLabel('Comment', { exact: true }).check()
  await box.getByLabel(/^Message/).fill('A comment with a tag @qa.')
  await submit()
  await expect(page.locator('#m2')).toBeVisible()
  return slug
}

for (const forced of [false, true]) {
  test(`Blocking and Open badges keep a border and a word, in ${forced ? 'forced colours' : 'normal colours'}`, async ({ page }) => {
    if (forced) await page.emulateMedia({ forcedColors: 'active' })
    await signedIn(page)
    await writtenThread(page)
    const badges = page.locator('#m1 .ao-entry-state .ao-badge')
    await expect(badges).toHaveText(['Open', 'Blocking'])
    for (const badge of await badges.all()) {
      const edge = await badge.evaluate((e) => {
        const style = getComputedStyle(e)
        return { width: parseFloat(style.borderTopWidth), style: style.borderTopStyle, color: style.borderTopColor }
      })
      expect(edge.style).toBe('solid')
      expect(edge.width).toBeGreaterThanOrEqual(forced ? 2 : 1)
      expect(edge.color).not.toBe('rgba(0, 0, 0, 0)')
    }
    // The warning triangle is a decoration drawn by the stylesheet; the word is in the text.
    expect(await badges.nth(1).evaluate((e) => getComputedStyle(e, '::before').content)).not.toBe('none')
    expect(await badges.nth(0).evaluate((e) => getComputedStyle(e, '::before').content)).toBe('none')
  })

  test(`closed thread tools are quiet and the remove confirmation is the destructive look (${forced ? 'forced colours' : 'normal colours'})`, async ({ page }) => {
    if (forced) await page.emulateMedia({ forcedColors: 'active' })
    await signedIn(page)
    await writtenThread(page)
    const tools = page.locator('#m2 .ao-entry-tools details')
    const closed = await tools.evaluate((e) => ({ edge: getComputedStyle(e).borderTopColor, fill: getComputedStyle(e).backgroundColor }))
    if (forced) expect(closed.edge).not.toBe('rgba(0, 0, 0, 0)')
    else expect(closed).toEqual({ edge: 'rgba(0, 0, 0, 0)', fill: 'rgba(0, 0, 0, 0)' })
    await tools.locator('summary').click()
    await page.waitForTimeout(180)
    expect(await tools.evaluate((e) => getComputedStyle(e).borderTopColor)).not.toBe('rgba(0, 0, 0, 0)')
    const confirm = tools.getByRole('button', { name: 'Yes, remove the text of m2' })
    await expect(confirm).toHaveAttribute('data-variant', 'destructive')
    const edge = await confirm.evaluate((e) => ({ style: getComputedStyle(e).borderTopStyle, width: getComputedStyle(e).borderTopWidth }))
    if (forced) expect(edge).toEqual({ style: 'double', width: '2px' })
    // Withdraw's confirmation is not destructive: the question stays in the thread.
    await page.locator('#m1 summary', { hasText: /^Withdraw/ }).click()
    await expect(page.getByRole('button', { name: 'Yes, withdraw m1' })).not.toHaveAttribute('data-variant', 'destructive')
    // The only destructive controls of the thread are the confirmations of Remove text.
    const destructive = page.getByRole('region', { name: 'Thread', exact: true }).locator('[data-variant="destructive"]')
    await expect(destructive).toHaveText(['Yes, remove the text of m1', 'Yes, remove the text of m2'])
  })
}

test('the writing box\'s fields show the one 2px focus ring', async ({ page }) => {
  await signedIn(page)
  await writtenThread(page)
  const box = page.locator('form[data-form="thread-composer"]')
  await box.getByLabel('Question', { exact: true }).check()
  // Each field is reached by the keyboard from the one before it, so `:focus-visible` applies as it does for a person.
  const order = [
    page.locator('#m2 summary', { hasText: /^Remove text/ }),
    box.getByLabel('Question', { exact: true }), // the checked radio is the one tab stop of the group
    box.getByLabel(/^Message/),
    box.getByLabel('Question for'),
    box.getByLabel(/^Blocking:/),
    box.getByRole('button', { name: 'Post', exact: true }),
  ]
  await order[0]!.focus()
  for (const field of order.slice(1)) {
    await page.keyboard.press('Tab')
    await expect(field).toBeFocused()
    const ring = await outline(field)
    expect(ring.style).toBe('solid')
    expect(ring.width).toBe('2px')
  }
  await tabTo(page, page.locator('#m1 summary', { hasText: /^Answer/ }))
  expect((await outline(page.locator('#m1 summary', { hasText: /^Answer/ }))).width).toBe('2px')
})

test('there is no horizontal scroll at 768px with the writing box and an answer open', async ({ page }) => {
  await page.setViewportSize({ width: 768, height: 900 })
  await signedIn(page)
  const slug = await writtenThread(page)
  await page.goto(`/projects/${slug}/cards/1`)
  await page.locator('#m1 summary', { hasText: /^Answer/ }).click()
  await page.locator('#m1').getByLabel(/^Answer to m1/).fill('x'.repeat(400))
  await page.locator('form[data-form="thread-composer"]').getByLabel('Question', { exact: true }).check()
  await page.locator('#m2 summary', { hasText: /^Remove text/ }).click()
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0)
})

for (const forced of [false, true]) {
  test(`the Blocking badge and the waiting line on a board card keep an edge and a word, and the line is one cut row (${forced ? 'forced colours' : 'normal colours'})`, async ({ page }) => {
    if (forced) await page.emulateMedia({ forcedColors: 'active' })
    await signedIn(page)
    const slug = await writtenThread(page)
    await page.goto(`/projects/${slug}/board`)
    const card = page.locator('#card-1')
    const badge = card.locator('.ao-badge-limit')
    await expect(badge).toHaveText('Blocking: m1')
    const edge = await badge.evaluate((e) => {
      const style = getComputedStyle(e)
      return { width: parseFloat(style.borderTopWidth), style: style.borderTopStyle, color: style.borderTopColor, glyph: getComputedStyle(e, '::before').content }
    })
    expect(edge.style).toBe('solid')
    expect(edge.width).toBeGreaterThanOrEqual(forced ? 2 : 1)
    expect(edge.color).not.toBe('rgba(0, 0, 0, 0)')
    // The warning triangle is a decoration; the word is in the text.
    expect(edge.glyph).not.toBe('none')

    const line = card.locator('.ao-card-waiting')
    await expect(line).toHaveText('1 open question, waiting on Approver')
    const look = await line.evaluate((e) => {
      const style = getComputedStyle(e)
      const probe = document.createElement('span')
      probe.style.color = 'var(--ink-muted)'
      document.body.append(probe)
      const muted = getComputedStyle(probe).color
      probe.remove()
      return { whiteSpace: style.whiteSpace, overflow: style.overflow, ellipsis: style.textOverflow, color: style.color, muted, fontSize: parseFloat(style.fontSize) }
    })
    expect(look.whiteSpace).toBe('nowrap')
    expect(look.overflow).toBe('hidden')
    expect(look.ellipsis).toBe('ellipsis')
    expect(look.fontSize).toBeLessThanOrEqual(12)
    // In forced colours the system picks the ink; otherwise it is the muted one.
    if (!forced) expect(look.color).toBe(look.muted)
    // One row: a long name is cut, never wrapped.
    expect(await line.evaluate((e) => e.getBoundingClientRect().height)).toBeLessThan(24)
  })
}

test("the status column of a reader is a keyboard stop with its focus ring drawn inside its edge; a writer's is not a stop", async ({ page, browser }) => {
  await page.setViewportSize({ width: 1280, height: 800 })
  await signedIn(page)
  const slug = await cardProject(page)
  await page.goto(`/projects/${slug}/cards/1`)
  await expect(page.getByRole('complementary', { name: 'Status and checklist' })).not.toHaveAttribute('tabindex', /.*/)
  const reader = await createPerson(slug)
  const context = await browser.newContext({ baseURL: E2E_ORIGIN, viewport: { width: 1280, height: 800 } })
  try {
    const read = await context.newPage()
    await read.goto('/projects')
    await signInWith(read, reader.email, reader.password)
    await expect(read.getByRole('button', { name: 'Sign out' })).toBeVisible()
    await read.goto(`/projects/${slug}/cards/1`)
    const aside = read.getByRole('complementary', { name: 'Status and checklist' })
    await expect(aside).toHaveAttribute('tabindex', '0')
    expect(await aside.evaluate((e) => getComputedStyle(e).position)).toBe('sticky')
    await tabTo(read, aside)
    const ring = await aside.evaluate((e) => {
      const style = getComputedStyle(e)
      return { width: style.outlineWidth, style: style.outlineStyle, offset: style.outlineOffset }
    })
    expect(ring).toEqual({ width: '2px', style: 'solid', offset: '-3px' })
  } finally {
    await context.close()
    await reader.remove()
  }
})

test('in forced colours the Picked and Recommended badges keep a border and a word, and the picked option keeps its edge', async ({ page }) => {
  await page.emulateMedia({ forcedColors: 'active' })
  await signedIn(page)
  const slug = await newProject(page)
  await seedCards(slug, [{ title: 'Decision look', stage: 'refining', priority: 'high', texts: { problem: 'A problem.' }, criteria: ['One'] }])
  await seedDecision(slug, 1, { context: 'Which way?', options: [['Queue', 'Slower'], ['Direct', 'Coupled']], recommended: 1, closed: { picked: 2 } })
  await page.goto(`/projects/${slug}/cards/1`)
  const options = page.locator('.ao-decision-options')
  const recommended = options.locator('.ao-badge-stage')
  const picked = options.locator('.ao-badge-success')
  await expect(recommended).toHaveText('Recommended')
  await expect(picked).toHaveText('Picked')
  const edge = (target: Locator) =>
    target.evaluate((e) => {
      const style = getComputedStyle(e)
      return { width: style.borderTopWidth, style: style.borderTopStyle, color: style.borderTopColor }
    })
  for (const badge of [recommended, picked]) {
    const e = await edge(badge)
    expect(e.style).toBe('solid')
    expect(e.width).toBe('2px')
    expect(e.color).not.toBe('rgba(0, 0, 0, 0)')
  }
  // The tick is drawn in a system colour, not as nothing, and only the picked row has an edge (a transparent one would be forced visible on every row).
  expect(await picked.evaluate((e) => getComputedStyle(e, '::before').backgroundColor)).not.toBe('rgba(0, 0, 0, 0)')
  const rowEdge = (n: number) => options.locator('li').nth(n).evaluate((e) => ({ width: getComputedStyle(e).borderInlineStartWidth, style: getComputedStyle(e).borderInlineStartStyle }))
  expect(await rowEdge(1)).toEqual({ width: '3px', style: 'solid' })
  expect((await rowEdge(0)).width).toBe('0px')
})

test("the header's Decisions link shows the one 2px focus ring", async ({ page }) => {
  await signedIn(page)
  const slug = await newProject(page)
  await seedCards(slug, [{ title: 'Count look', stage: 'refining', priority: 'high', texts: { problem: 'A problem.' }, criteria: ['One'] }])
  await seedDecision(slug, 1, { context: 'Which way?', options: [['Queue', 'Slower'], ['Direct', 'Coupled']], recommended: 1 })
  try {
    await page.goto('/projects')
    const link = page.getByRole('banner').getByRole('link', { name: /^Decisions/ })
    await expect(link.locator('.ao-badge')).toBeVisible()
    await tabTo(page, link)
    expect(await outline(link)).toEqual({ width: '2px', style: 'solid', offset: '2px' })
  } finally {
    await withdrawOpenDecisions([slug])
  }
})

// ---------------------------------------------------------------- the owner's inbox (task A9)

test("the header's Inbox link shows the one 2px focus ring, and is the current page on /inbox", async ({ page }) => {
  await signedIn(page)
  const slug = await newProject(page)
  await seedCards(slug, [{ title: 'Inbox look', stage: 'refining' }])
  const made = await seedItem(slug, 1, { cause: 'tag' })
  try {
    await page.goto('/projects')
    const link = page.getByRole('banner').getByRole('link', { name: /^Inbox/ })
    await expect(link.locator('.ao-badge')).toBeVisible()
    await tabTo(page, link)
    expect(await outline(link)).toEqual({ width: '2px', style: 'solid', offset: '2px' })
    await page.goto('/inbox')
    await expect(link).toHaveAttribute('aria-current', 'page')
    expect(await link.evaluate((e) => getComputedStyle(e).fontWeight)).toBe('650')
  } finally {
    await closeItems([made.id])
  }
})

for (const forced of [false, true]) {
  test(`an inbox item keeps its edge, its Blocking badge a border and a word, and Dismiss is quiet closed and a bordered panel open (${forced ? 'forced colours' : 'normal colours'})`, async ({ page }) => {
    if (forced) await page.emulateMedia({ forcedColors: 'active' })
    await signedIn(page)
    const slug = await newProject(page)
    await seedCards(slug, [{ title: 'Inbox one', stage: 'refining' }, { title: 'Inbox two', stage: 'refining' }])
    const question = await seedItem(slug, 1, { cause: 'question', blocking: true, authorName: 'Grok Bot' })
    const tag = await seedItem(slug, 2, { cause: 'tag', authorName: 'Grok Bot' })
    try {
      await page.goto('/inbox')
      const item = page.locator(`li[data-item="${slug}/1/${question.entry}"]`)
      await expect(item).toBeVisible()
      const edge = await item.evaluate((e) => {
        const style = getComputedStyle(e)
        const probe = document.createElement('span')
        probe.style.color = 'ButtonText'
        document.body.append(probe)
        const buttonText = getComputedStyle(probe).color
        probe.remove()
        return { width: parseFloat(style.borderTopWidth), style: style.borderTopStyle, color: style.borderTopColor, buttonText }
      })
      expect(edge.style).toBe('solid')
      expect(edge.width).toBeGreaterThanOrEqual(1)
      expect(edge.color).not.toBe('rgba(0, 0, 0, 0)')
      if (forced) expect(edge.color).toBe(edge.buttonText)

      const badge = item.locator('.ao-badge')
      await expect(badge).toHaveText('Blocking')
      const badgeEdge = await badge.evaluate((e) => {
        const style = getComputedStyle(e)
        return { width: parseFloat(style.borderTopWidth), style: style.borderTopStyle }
      })
      expect(badgeEdge.style).toBe('solid')
      expect(badgeEdge.width).toBeGreaterThanOrEqual(forced ? 2 : 1)
      expect(await badge.evaluate((e) => getComputedStyle(e, '::before').content)).not.toBe('none')

      // An agent is a rounded square, a shape that survives forced colours.
      const glyph = await item.locator('.ao-actor[data-kind="agent"]').evaluate((e) => {
        const style = getComputedStyle(e)
        return { radius: style.borderTopLeftRadius, width: style.width, height: style.height }
      })
      expect(glyph.radius).toBe('3px')
      expect(glyph.width).toBe(glyph.height)

      // Dismiss: closed it is quiet text with a chevron (its edge drawn only in forced colours); open it is a bordered panel.
      const panel = item.locator('details.ao-quiet-panel')
      const closed = await panel.evaluate((e) => {
        const style = getComputedStyle(e)
        return { width: parseFloat(style.borderTopWidth), color: style.borderTopColor }
      })
      if (forced) expect(closed.width).toBeGreaterThanOrEqual(1)
      else expect(closed.color).toBe('rgba(0, 0, 0, 0)')
      await panel.locator('summary').click()
      await expect(panel).toHaveJSProperty('open', true)
      const open = await panel.evaluate((e) => {
        const style = getComputedStyle(e)
        return { width: parseFloat(style.borderTopWidth), style: style.borderTopStyle, color: style.borderTopColor }
      })
      expect(open.style).toBe('solid')
      expect(open.width).toBeGreaterThanOrEqual(1)
      expect(open.color).not.toBe('rgba(0, 0, 0, 0)')
      // The confirming button is the ordinary one: nothing is lost by a dismissal, so it is not the destructive look.
      expect(await panel.getByRole('button').evaluate((e) => e.getAttribute('data-variant'))).toBeNull()

      // The tag's Dismiss is one plain button, with the focus ring of every button.
      const one = page.locator(`li[data-item="${slug}/2/${tag.entry}"]`).getByRole('button')
      await tabTo(page, one)
      expect((await outline(one)).width).toBe('2px')
    } finally {
      await closeItems([question.id, tag.id])
    }
  })
}

// Task A9b: the line the board, the Decisions page and the inbox show about themselves ("Show new activity", the older-page line) is the
// card page's `ao-live` line: muted ink, the one 2px focus ring on its button, no sideways scroll at 390, 768 and 1280.
for (const mode of ['light', 'dark', 'forced'] as const) {
  test(`on the board "Show new activity" is a muted line with a button that shows the one 2px focus ring, at 390, 768 and 1280 without sideways scroll (${mode})`, async ({ page }) => {
    test.slow()
    if (mode === 'forced') await page.emulateMedia({ forcedColors: 'active' })
    else await page.emulateMedia({ colorScheme: mode })
    await signedIn(page)
    const slug = await newProject(page)
    await seedCards(slug, [{ title: 'Live look', stage: 'backlog' }])
    await page.goto(`/projects/${slug}/board`)
    // Focus in the Move control's select makes the page busy, so the next change waits behind the button.
    await page.locator('[data-card="1"] summary').click()
    await page.locator('[data-card="1"]').getByLabel(/^Move to/).focus()
    await seedCards(slug, [{ title: 'Arrived', stage: 'backlog' }])
    const button = page.getByRole('button', { name: 'Show new activity' })
    await expect(button).toBeVisible({ timeout: 25_000 })
    const line = page.locator('p.ao-live').filter({ has: button })
    const look = await line.evaluate((e) => {
      const probe = document.createElement('span')
      probe.style.color = 'var(--ink-muted)'
      document.body.append(probe)
      const muted = getComputedStyle(probe).color
      probe.remove()
      return { color: getComputedStyle(e).color, muted, fontSize: parseFloat(getComputedStyle(e).fontSize) }
    })
    if (mode !== 'forced') expect(look.color).toBe(look.muted)
    expect(look.fontSize).toBeLessThanOrEqual(14)
    await tabTo(page, button)
    expect(await outline(button)).toEqual({ width: '2px', style: 'solid', offset: '2px' })
    for (const width of [390, 768, 1280]) {
      await page.setViewportSize({ width, height: 900 })
      expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), `sideways scroll at ${width}`).toBeLessThanOrEqual(0)
    }
  })
}

test('the older inbox page says it does not update by itself in the muted line, with no sideways scroll at 390', async ({ page }) => {
  await signedIn(page)
  const slug = await newProject(page)
  await seedCards(slug, [{ title: 'Older look', stage: 'refining' }])
  const ids = await seedOwnerItems(slug, 1, 55)
  try {
    await page.setViewportSize({ width: 390, height: 900 })
    await page.goto('/inbox')
    await page.getByRole('link', { name: 'Show older items' }).click()
    const line = page.locator('p.ao-live')
    await expect(line).toHaveText('This page does not update by itself. Show the newest items to see new ones.')
    const same = await line.evaluate((e) => {
      const probe = document.createElement('span')
      probe.style.color = 'var(--ink-muted)'
      document.body.append(probe)
      const muted = getComputedStyle(probe).color
      probe.remove()
      return getComputedStyle(e).color === muted
    })
    expect(same).toBe(true)
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0)
  } finally {
    await closeItems(ids)
  }
})

test("in forced colours the holds list keeps the warning callout's edge, and the page does not scroll sideways at 768px", async ({ page }) => {
  await page.emulateMedia({ forcedColors: 'active' })
  await signedIn(page)
  const slug = await newProject(page)
  await seedCards(slug, [{ title: 'Held card', stage: 'refining' }])
  await seedHolds(slug, 1, 25)
  await page.setViewportSize({ width: 768, height: 900 })
  await page.goto(`/projects/${slug}/cards/1`)
  const callout = page.getByRole('region', { name: 'Waiting on', exact: true }).locator('.ao-callout-warn')
  await expect(callout.locator('li[data-hold]')).toHaveCount(20)
  const edge = await callout.evaluate((e) => {
    const style = getComputedStyle(e)
    return { width: parseFloat(style.borderTopWidth), style: style.borderTopStyle }
  })
  expect(edge).toEqual({ width: 2, style: 'solid' })
  // The marks in a hold's line are inline boxes 0.875rem square (a person round, an agent a rounded square), on the line, with no text
  // of their own, so no line can break between a mark and the name after it. A person is made in the page: no test person asks a hold.
  const marks = await page.evaluate(() => {
    const li = document.querySelector('.ao-holds li')!
    const make = (kind: string) => {
      const span = document.createElement('span')
      span.className = 'ao-actor'
      span.dataset.kind = kind
      li.append(span)
      const rect = span.getBoundingClientRect()
      const style = getComputedStyle(span)
      return { radius: style.borderTopLeftRadius, display: style.display, width: Math.round(rect.width), height: Math.round(rect.height) }
    }
    return { human: make('human'), agent: make('agent') }
  })
  expect(marks.human).toMatchObject({ radius: '50%', display: 'inline', width: 14, height: 14 })
  expect(marks.agent).toMatchObject({ radius: '3px', display: 'inline', width: 14, height: 14 })
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0)
})
