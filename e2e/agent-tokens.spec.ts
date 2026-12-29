import { createHash } from 'node:crypto'
import { expect, test as base, type APIRequestContext, type BrowserContext, type Locator, type Page } from '@playwright/test'
import { latestTokenCreateDetails, unrevokedTokenCount } from './support/agent-tokens.ts'
import { E2E_ORIGIN } from './support/local-stack.ts'
import { createPerson } from './support/non-owner.ts'
import { pressAndWait, pressPlain } from './support/press.ts'
import { runId, signInAsOwner, signInWith } from './support/session.ts'

// Browser tests for the Tokens panel of the Members screen (specs/features/agents.md, "The owner's screen (task A4)").
//
// A real token is on screen in most of these tests, so a failure must not print or keep it:
//  - no screenshot on failure (the config would take one with the token in it, into test-results/ and the CI report);
//  - the token is read into a variable and only ever compared with `includes` or `===`, giving a boolean; it is never given to
//    `fill`, a step title or `toHaveText`/`toContainText` (a failure prints the expected and the received text);
//  - text assertions are made on the panel (which holds the list, never the token) or on a status element, not on the whole row.
const test = base.extend<{ noBrowserProblems: void; blankOnFailure: void }>({
  // Playwright writes `error-context.md` with a snapshot of the page into test-results/ (and the CI report) when a test fails,
  // and the snapshot holds the text of the page, token included. So after a failure every page is sent to a blank one first.
  // This fixture needs `context`, so it is torn down before the context is closed and the snapshot is taken.
  blankOnFailure: [
    async ({ context }, provide, testInfo) => {
      await provide()
      if (testInfo.errors.length === 0) return
      await Promise.all(context.pages().map((tab) => tab.goto('about:blank').catch(() => undefined)))
    },
    { auto: true },
  ],
  noBrowserProblems: [
    async ({ page }, provide) => {
      const problems: string[] = []
      page.on('console', (message) => {
        const text = message.text()
        if (message.type() === 'error' || (message.type() === 'warning' && /hydrat/i.test(text))) {
          problems.push(`console ${message.type()}: ${text}`)
        }
      })
      page.on('pageerror', (error) => problems.push(`page error: ${error.message}`))
      await provide()
      expect(problems, 'console errors, hydration warnings or page errors').toEqual([])
    },
    { auto: true },
  ],
})

// See the comment at the top: no screenshot on failure.
test.use({ screenshot: 'off' })

const TOKEN_SHAPE = /^aoa_[A-Za-z0-9_-]{43}$/
const sha256 = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex')
const bearer = (token: string) => ({ Authorization: `Bearer ${token}` })

async function signedIn(page: Page) {
  await page.goto('/projects')
  await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible()
  await signInAsOwner(page)
  await expect(page.getByRole('button', { name: 'Sign out' })).toBeVisible()
}

async function openMembers(page: Page, slug: string) {
  await page.goto(`/projects/${slug}/members`)
  await expect(page.getByRole('heading', { name: 'Members', level: 2 })).toBeVisible()
}

/** Creates a project and an agent through the pages, and returns where to find them. */
async function setup(page: Page, label: string) {
  const id = runId()
  await page.goto('/projects/new')
  await page.getByLabel('Name').fill(`E2E Tokens ${label} ${id}`)
  await page.getByRole('button', { name: 'Create project' }).click()
  await expect(page.getByRole('heading', { name: `E2E Tokens ${label} ${id}`, level: 1 })).toBeVisible()
  const slug = new URL(page.url()).pathname.split('/')[2] ?? ''
  await openMembers(page, slug)
  const handle = `tok${id}`
  const name = `Token Bot ${id}`
  const form = page.getByRole('region', { name: 'Add an agent' })
  await form.getByLabel('Display name').fill(name)
  await form.getByLabel('Handle').fill(handle)
  await form.getByLabel('Agent kind').fill('grok')
  await form.getByLabel('Developer', { exact: true }).check()
  await pressAndWait(page, form.getByRole('button', { name: 'Add agent' }))
  await expect(row(page, handle)).toBeVisible()
  return { id, slug, handle, name }
}

const row = (page: Page, handle: string): Locator => page.locator('li.ao-member', { hasText: `@${handle}` })
const summary = (member: Locator) => member.locator('summary').filter({ hasText: /^Tokens/ })
const panel = (member: Locator) => member.locator('details.ao-quiet-panel').filter({ has: member.page().locator('summary', { hasText: /^Tokens/ }) })
/** The reveal box and the token in it. Only ever read into a variable. */
const secret = (member: Locator) => member.locator('.ao-secret')
const createdStatus = (member: Locator) => member.getByRole('status').filter({ hasText: 'Created the token' })

async function openTokens(member: Locator) {
  if ((await panel(member).getAttribute('open')) === null) await summary(member).click()
  await expect(panel(member)).toHaveAttribute('open', '')
}

/** Types a label and presses Create token (with scripts on); returns the token shown, which is never printed. */
async function createToken(page: Page, member: Locator, label: string): Promise<string> {
  await openTokens(member)
  await panel(member).getByLabel('Label').fill(label)
  await pressAndWait(page, panel(member).getByRole('button', { name: /^Create token/ }))
  await expect(createdStatus(member)).toBeVisible()
  const token = (await secret(member).textContent()) ?? ''
  expect(TOKEN_SHAPE.test(token)).toBe(true)
  return token
}

async function done(member: Locator) {
  await member.getByRole('link', { name: /^Done/ }).click()
  await expect(secret(member)).toHaveCount(0)
}

/** `GET /api/v1/me` with the token in the header and nothing else: the `request` fixture has none of the owner's cookies. */
async function meWith(request: APIRequestContext, token: string) {
  const response = await request.get('/api/v1/me', { headers: bearer(token), failOnStatusCode: false })
  return { status: response.status(), json: response.status() === 200 ? await response.json() : null }
}

const overflow = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)
const inputValues = (page: Page) => page.$$eval('input, textarea, select', (els) => els.map((e) => (e as HTMLInputElement).value))
const storageText = (page: Page) => page.evaluate(() => JSON.stringify([{ ...localStorage }, { ...sessionStorage }]))

/** A second page of the same signed-in browser, as another tab. */
async function otherTab(context: BrowserContext, slug: string) {
  const tab = await context.newPage()
  await openMembers(tab, slug)
  return tab
}

async function noScript(browser: import('@playwright/test').Browser, page: Page) {
  const context = await browser.newContext({ javaScriptEnabled: false, storageState: await page.context().storageState(), baseURL: E2E_ORIGIN })
  // A page that never finishes (a broken action identity makes the server render retry forever) must fail in seconds.
  context.setDefaultTimeout(10_000)
  context.setDefaultNavigationTimeout(10_000)
  return context
}

// ---------------------------------------------------------------- 1 to 4: the one-time reveal

test('create a token, see it once with a copy button, and use it', async ({ request, page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: E2E_ORIGIN })
  await signedIn(page)
  const { handle, name } = await setup(page, 'Create')
  const bot = row(page, handle)
  // A person's row has no Tokens panel.
  await expect(page.locator('li.ao-member').filter({ hasText: 'Person' }).locator('summary').filter({ hasText: /^Tokens/ })).toHaveCount(0)

  const token = await createToken(page, bot, 'bot box')
  const prefix = token.slice(0, 12)
  const status = createdStatus(bot)
  await expect(status).toContainText(`Created the token ${prefix}… (bot box). Copy it now: it is shown only this once.`)
  await expect(status).toBeFocused()
  await expect(bot.locator('.ao-token-reveal').getByText(`Token for ${name}`, { exact: true })).toBeVisible()
  // The list and the count.
  await expect(panel(bot)).toContainText('1 of 2 active.')
  await expect(panel(bot).locator('.ao-tokens li')).toHaveCount(1)
  await expect(panel(bot).locator('.ao-tokens li').first()).toContainText(`${prefix}…`)
  await expect(panel(bot).locator('.ao-tokens li').first()).toContainText('bot box')
  await expect(panel(bot).locator('.ao-tokens li').first()).toContainText('Never used')
  // While the token is shown the create form is not rendered.
  await expect(panel(bot).getByLabel('Label')).toHaveCount(0)
  await expect(panel(bot)).toContainText('Copy the new token below, then choose Done to create another.')

  // Create, use: the token signs an agent in, and /me names the same prefix.
  const me = await meWith(request, token)
  expect(me.status).toBe(200)
  expect(me.json.token.prefix).toBe(prefix)
  expect(me.json.agent.handle).toBe(handle)

  // Copy puts exactly the token on the clipboard, and says so in the reveal box.
  await bot.getByRole('button', { name: /^Copy token/ }).click()
  await expect(bot.locator('.ao-token-reveal').getByRole('status')).toHaveText('Copied.')
  const clipboard = await page.evaluate(() => navigator.clipboard.readText())
  expect(clipboard === token).toBe(true)
})

test('the token is gone after a reload, after Done and after leaving the page and coming back', async ({ page }) => {
  await signedIn(page)
  const { slug, handle } = await setup(page, 'Gone')
  const bot = row(page, handle)
  const token = await createToken(page, bot, 'one shot')
  const prefix = token.slice(0, 12)

  await page.reload()
  await expect(page.getByRole('heading', { name: 'Members', level: 2 })).toBeVisible()
  expect((await page.content()).includes(token)).toBe(false)
  expect((await inputValues(page)).some((value) => value.includes(token))).toBe(false)
  expect((await storageText(page)).includes(token)).toBe(false)
  await expect(secret(row(page, handle))).toHaveCount(0)
  await summary(row(page, handle)).click()
  await expect(panel(row(page, handle))).toContainText(`${prefix}…`)

  // Done.
  const second = await createToken(page, row(page, handle), 'two shots')
  await done(row(page, handle))
  await expect(summary(row(page, handle))).toBeFocused()
  expect((await page.content()).includes(second)).toBe(false)
  await expect(panel(row(page, handle))).toHaveAttribute('open', '')

  // Away and back by the page's own links (no reload).
  await page.getByRole('navigation', { name: 'Project sections' }).getByRole('link', { name: 'Overview' }).click()
  await expect(page).toHaveURL(new RegExp(`/projects/${slug}$`))
  await page.getByRole('navigation', { name: 'Project sections' }).getByRole('link', { name: 'Members' }).click()
  await expect(page).toHaveURL(new RegExp(`/projects/${slug}/members$`))
  await expect(secret(row(page, handle))).toHaveCount(0)
  expect((await page.content()).includes(second)).toBe(false)
})

test('the token is in no URL, cookie or form field', async ({ page, context }) => {
  await signedIn(page)
  const { handle } = await setup(page, 'Nowhere')
  const bot = row(page, handle)
  const urls: string[] = []
  page.on('request', (request) => urls.push(request.url()))

  const token = await createToken(page, bot, 'quiet')
  // While it is shown: no field holds it.
  expect((await inputValues(page)).some((value) => value.includes(token))).toBe(false)
  // And it is not in an attribute of any element (a title, an aria-label, a data attribute, a value).
  const inAttribute = await page.evaluate((needle) => [...document.querySelectorAll('*')].some((element) => [...element.attributes].some((a) => a.value.includes(needle))), token)
  expect(inAttribute).toBe(false)
  // Exactly one element holds it as text.
  const holders = await page.evaluate((needle) => [...document.querySelectorAll('body *')].filter((e) => [...e.childNodes].some((n) => n.nodeType === 3 && (n.textContent ?? '').includes(needle))).map((e) => e.tagName.toLowerCase() + '.' + e.className), token)
  expect(holders).toEqual(['code.ao-secret'])

  await done(bot)
  expect(urls.some((url) => url.includes(token) || url.includes(encodeURIComponent(token)))).toBe(false)
  expect(page.url().includes(token)).toBe(false)
  expect(JSON.stringify(await context.cookies()).includes(token)).toBe(false)
  expect((await storageText(page)).includes(token)).toBe(false)
})

test('the token is never sent back to the server by the next create', async ({ page }) => {
  await signedIn(page)
  const { slug, handle } = await setup(page, 'Back')
  const bot = row(page, handle)
  const first = await createToken(page, bot, 'first')
  await done(bot)

  const bodies: Buffer[] = []
  page.on('request', (request) => {
    if (request.method() === 'POST') {
      const body = request.postDataBuffer()
      if (body) bodies.push(body)
    }
  })
  const second = await createToken(page, bot, 'second')
  expect(bodies.length).toBeGreaterThan(0)
  expect(bodies.some((body) => body.includes(first))).toBe(false)
  expect(bodies.some((body) => body.includes(second))).toBe(false)
  await done(bot)

  // Two tokens: both listed, and the form is replaced by the limit sentence.
  await expect(panel(bot).locator('.ao-tokens li')).toHaveCount(2)
  await expect(panel(bot)).toContainText('2 of 2 active.')
  await expect(panel(bot)).toContainText('This agent has two active tokens, the most allowed. Revoke one to create another.')
  await expect(panel(bot).getByLabel('Label')).toHaveCount(0)
  expect(await unrevokedTokenCount(slug, handle)).toBe(2)
})

// ---------------------------------------------------------------- 5: headers

test('the create answer with scripts, the create answer without them and the page itself are all no-store', async ({ page, browser }, testInfo) => {
  await signedIn(page)
  const { slug, handle } = await setup(page, 'Headers')
  const bot = row(page, handle)

  const get = await page.goto(`/projects/${slug}/members`)
  expect(get?.headers()['cache-control'] ?? '').toContain('no-store')
  testInfo.annotations.push({ type: 'GET of the page', description: get?.headers()['cache-control'] ?? '' })

  await openTokens(row(page, handle))
  await panel(row(page, handle)).getByLabel('Label').fill('headers')
  const answered = page.waitForResponse((response) => response.request().method() === 'POST' && 'next-action' in response.request().headers())
  await panel(bot).getByRole('button', { name: /^Create token/ }).click()
  const action = await answered
  expect(action.headers()['cache-control'] ?? '').toContain('no-store')
  testInfo.annotations.push({ type: 'action POST response (JavaScript)', description: action.headers()['cache-control'] ?? '' })
  await expect(createdStatus(bot)).toBeVisible()
  await done(bot)
  // Keep a place free for the no-script create below.
  const context = await noScript(browser, page)
  try {
    const plain = await context.newPage()
    await plain.goto(`/projects/${slug}/members`)
    const member = row(plain, handle)
    await summary(member).click()
    await panel(member).getByLabel('Label').fill('plain')
    const [post] = await Promise.all([
      plain.waitForResponse((response) => response.request().method() === 'POST'),
      panel(member).getByRole('button', { name: /^Create token/ }).click(),
    ])
    expect(post.headers()['cache-control'] ?? '').toContain('no-store')
    testInfo.annotations.push({ type: 'POST answer (no JavaScript)', description: post.headers()['cache-control'] ?? '' })
    await expect(secret(row(plain, handle))).toHaveCount(1)
  } finally {
    await context.close()
  }
})

// ---------------------------------------------------------------- 6 to 8: refusals from a stale page

test('a create from a stale tab at the limit is refused with its sentence, the page refreshes to the limit, and nothing is made', async ({ page, context }) => {
  await signedIn(page)
  const { slug, handle } = await setup(page, 'Limit')
  await createToken(page, row(page, handle), 'one')
  await page.reload()
  await openTokens(row(page, handle))
  await expect(panel(row(page, handle)).getByLabel('Label')).toBeVisible()

  // In another tab a second token is made, so this tab's form is stale.
  const other = await otherTab(context, slug)
  await createToken(other, row(other, handle), 'two')
  expect(await unrevokedTokenCount(slug, handle)).toBe(2)

  const bot = row(page, handle)
  await panel(bot).getByLabel('Label').fill('three')
  await pressAndWait(page, panel(bot).getByRole('button', { name: /^Create token/ }))
  const alert = bot.getByRole('alert')
  await expect(alert).toHaveText('This agent already has two active tokens, the most allowed. Revoke one to create another.')
  await expect(alert).toBeFocused()
  // The refusal refreshed the page: the count and list are now right and the sentence replaces the stale form.
  await expect(panel(bot)).toContainText('2 of 2 active.')
  await expect(panel(bot).locator('.ao-tokens li')).toHaveCount(2)
  await expect(panel(bot)).toContainText('This agent has two active tokens, the most allowed. Revoke one to create another.')
  await expect(panel(bot).getByLabel('Label')).toHaveCount(0)
  await expect(secret(bot)).toHaveCount(0)
  expect(await unrevokedTokenCount(slug, handle)).toBe(2)
})

test('revoke asks first, names the token, takes effect on the next request, and a stale second revoke says it was already done', async ({ request, page, context }) => {
  await signedIn(page)
  const { slug, handle, name } = await setup(page, 'Revoke')
  const bot = row(page, handle)
  const token = await createToken(page, bot, 'to revoke')
  const prefix = token.slice(0, 12)
  expect((await meWith(request, token)).status).toBe(200)
  await done(bot)

  const stale = await otherTab(context, slug)
  await openTokens(row(stale, handle))
  await row(stale, handle).locator('summary').filter({ hasText: /^Revoke/ }).click()

  const item = panel(bot).locator('.ao-tokens li').first()
  // Nothing happens until the confirmation is opened and confirmed.
  await expect(item.getByRole('button', { name: /^Confirm revoke/ })).toBeHidden()
  await item.locator('summary').filter({ hasText: /^Revoke/ }).click()
  await expect(item.getByText(`Revoke ${prefix}… (to revoke)? The agent using it is refused from its next request. This cannot be undone.`)).toBeVisible()
  await expect(item.getByRole('button', { name: `Confirm revoke ${prefix}… (to revoke) for ${name}` })).toBeVisible()
  await pressAndWait(page, item.getByRole('button', { name: /^Confirm revoke/ }))

  const status = bot.getByRole('status').filter({ hasText: 'Token revoked.' })
  await expect(status).toHaveText("Token revoked. It stops working on the agent's next request.")
  await expect(status).toBeFocused()
  await expect(panel(bot).locator('.ao-tokens li')).toHaveCount(0)
  await expect(panel(bot)).toContainText('0 of 2 active.')
  await expect(panel(bot)).toContainText('No active tokens.')
  await expect(panel(bot).getByLabel('Label')).toBeVisible()
  expect((await meWith(request, token)).status).toBe(401)
  expect(await unrevokedTokenCount(slug, handle)).toBe(0)

  // The stale tab still lists it: revoking again changes nothing and says so.
  const old = row(stale, handle)
  await pressAndWait(stale, old.getByRole('button', { name: /^Confirm revoke/ }))
  await expect(old.getByRole('status').filter({ hasText: 'That token was already revoked.' })).toBeVisible()
})

test('disabling an agent revokes its tokens (decision 56): the panel says so, stale tabs are refused, and enabling brings nothing back', async ({ request, page, context }) => {
  await signedIn(page)
  const { slug, handle, name } = await setup(page, 'Disabled')
  const bot = row(page, handle)
  const token = await createToken(page, bot, 'before')
  expect((await meWith(request, token)).status).toBe(200)
  await done(bot)
  expect(await unrevokedTokenCount(slug, handle)).toBe(1)
  // Two stale tabs opened before the disable: one still lists the token, the other still offers the create form.
  const staleRevoke = await otherTab(context, slug)
  await openTokens(row(staleRevoke, handle))
  await row(staleRevoke, handle).locator('summary').filter({ hasText: /^Revoke/ }).click()
  const staleCreate = await otherTab(context, slug)
  await openTokens(row(staleCreate, handle))
  await expect(panel(row(staleCreate, handle)).getByLabel('Label')).toBeVisible()

  // The disable asks first and says what it does to the tokens.
  await bot.locator('summary').filter({ hasText: /^Disable/ }).click()
  await expect(
    bot.getByText(`Disable ${name}? This applies in every project the agent belongs to: its tokens are revoked everywhere, and enabling it again does not bring them back. It cannot be added to a project while it is disabled.`),
  ).toBeVisible()
  await pressAndWait(page, bot.getByRole('button', { name: /^Confirm disable/ }))
  await expect(bot.getByRole('status').filter({ hasText: 'Disabled.' })).toBeVisible()
  await expect(panel(bot)).toContainText('This agent is disabled, so it cannot get a new token. Disabling revoked its tokens, and enabling it does not bring them back. Enable it, then create a new one.')
  await expect(panel(bot)).toContainText('0 of 2 active.')
  await expect(panel(bot).getByLabel('Label')).toHaveCount(0)
  await expect(panel(bot).locator('.ao-tokens li')).toHaveCount(0)
  expect(await unrevokedTokenCount(slug, handle)).toBe(0)
  expect((await meWith(request, token)).status).toBe(401)

  // The stale tab that lists the token: revoking it again changes nothing and says so.
  const oldRevoke = row(staleRevoke, handle)
  await pressAndWait(staleRevoke, oldRevoke.getByRole('button', { name: /^Confirm revoke/ }))
  await expect(oldRevoke.getByRole('status').filter({ hasText: 'That token was already revoked.' })).toBeVisible()

  // The stale tab that offers the form: the refusal is the data layer's, and nothing is made.
  const oldCreate = row(staleCreate, handle)
  await panel(oldCreate).getByLabel('Label').fill('after')
  await pressAndWait(staleCreate, panel(oldCreate).getByRole('button', { name: /^Create token/ }))
  await expect(oldCreate.getByRole('alert')).toHaveText('This agent is disabled, so it cannot get a new token. Enable it first.')
  await expect(secret(oldCreate)).toHaveCount(0)
  expect(await unrevokedTokenCount(slug, handle)).toBe(0)

  // Enable: the form comes back, the count is still zero and the old token is still refused; a new token works.
  await pressAndWait(page, bot.getByRole('button', { name: /^Enable/ }))
  await expect(bot.getByRole('status').filter({ hasText: 'Enabled.' })).toBeVisible()
  await openTokens(bot)
  await expect(panel(bot).getByLabel('Label')).toBeVisible()
  await expect(panel(bot)).toContainText('0 of 2 active.')
  expect((await meWith(request, token)).status).toBe(401)
  expect(await unrevokedTokenCount(slug, handle)).toBe(0)
  const fresh = await createToken(page, bot, 'after enable')
  expect((await meWith(request, fresh)).status).toBe(200)
  expect(await unrevokedTokenCount(slug, handle)).toBe(1)
})

test('disabling an agent in one project revokes its token in another project, and enabling it again does not bring it back', async ({ request, page }) => {
  await signedIn(page)
  const { slug: slugA, handle, name } = await setup(page, 'CrossA')
  const idB = runId()
  const nameB = `E2E Tokens CrossB ${idB}`
  await page.goto('/projects/new')
  await page.getByLabel('Name').fill(nameB)
  await page.getByRole('button', { name: 'Create project' }).click()
  await expect(page.getByRole('heading', { name: nameB, level: 1 })).toBeVisible()
  const slugB = new URL(page.url()).pathname.split('/')[2] ?? ''
  await openMembers(page, slugB)
  const existing = page.getByRole('region', { name: 'Add an existing agent' })
  await existing.getByLabel('Agent').selectOption({ label: `${name} (@${handle})` })
  await existing.getByLabel('QA', { exact: true }).check()
  await existing.getByRole('button', { name: 'Add to project' }).click()
  await expect(existing.getByRole('status')).toHaveText('Added to this project.')

  // A token in project B; the page's own helpers keep it out of every assertion text and screenshot.
  const inB = row(page, handle)
  const token = await createToken(page, inB, 'in B')
  expect((await meWith(request, token)).status).toBe(200)
  await done(inB)
  await expect(panel(inB)).toContainText('1 of 2 active.')
  expect(await unrevokedTokenCount(slugB, handle)).toBe(1)

  // Disable it from project A's Members tab.
  await openMembers(page, slugA)
  const inA = row(page, handle)
  await inA.locator('summary').filter({ hasText: /^Disable/ }).click()
  await pressAndWait(page, inA.getByRole('button', { name: /^Confirm disable/ }))
  await expect(inA.getByRole('status').filter({ hasText: 'Disabled.' })).toBeVisible()
  expect((await meWith(request, token)).status).toBe(401)
  expect(await unrevokedTokenCount(slugB, handle)).toBe(0)

  // Project B's Tokens panel holds none, and enabling again brings nothing back.
  await openMembers(page, slugB)
  await openTokens(row(page, handle))
  await expect(panel(row(page, handle))).toContainText('0 of 2 active.')
  await expect(panel(row(page, handle)).locator('.ao-tokens li')).toHaveCount(0)
  await pressAndWait(page, row(page, handle).getByRole('button', { name: /^Enable/ }))
  await expect(row(page, handle).getByRole('status').filter({ hasText: 'Enabled.' })).toBeVisible()
  expect((await meWith(request, token)).status).toBe(401)
  expect(await unrevokedTokenCount(slugB, handle)).toBe(0)
})

test('a blank label is refused on the field, and a long one is cut by the input', async ({ page }) => {
  await signedIn(page)
  const { slug, handle } = await setup(page, 'Field')
  const bot = row(page, handle)
  await openTokens(bot)
  const label = panel(bot).getByLabel('Label')
  await expect(label).toHaveAttribute('maxlength', '100')
  // Take `required` off so the server's rule is what answers.
  await label.evaluate((input) => input.removeAttribute('required'))
  await label.fill('   ')
  await pressAndWait(page, panel(bot).getByRole('button', { name: /^Create token/ }))
  await expect(label).toHaveAttribute('aria-invalid', 'true')
  await expect(label).toHaveAccessibleDescription(/Give the token a label/)
  await expect(label).toBeFocused()
  await expect(secret(bot)).toHaveCount(0)
  expect(await unrevokedTokenCount(slug, handle)).toBe(0)
  // Editing the field dismisses the message (looked for in the form: UI SDK's announcer repeats it elsewhere).
  await label.pressSequentially('x')
  await expect(panel(bot).getByText('Give the token a label')).toHaveCount(0)
})

// ---------------------------------------------------------------- 9: without JavaScript

test('without JavaScript: create shows the token in the answer page, in no field; Done is a link; a field error, revoke and a resend', async ({ request, page, browser }) => {
  await signedIn(page)
  const { slug, handle } = await setup(page, 'NoJs')
  const context = await noScript(browser, page)
  try {
    const plain = await context.newPage()
    await plain.goto(`/projects/${slug}/members`)
    let member = row(plain, handle)
    await summary(member).click()
    await panel(member).getByLabel('Label').fill('no script')
    await pressPlain(plain, panel(member).getByRole('button', { name: /^Create token/ }))

    member = row(plain, handle)
    await expect(createdStatus(member)).toBeVisible()
    await expect(secret(member)).toHaveCount(1)
    const token = (await secret(member).textContent()) ?? ''
    expect(TOKEN_SHAPE.test(token)).toBe(true)
    const html = await plain.content()
    // In the page as the text of one element. Next also embeds the answer's state in an inline script, so that a page that
    // hydrates later keeps what the action answered (React's `formState`): that is the only other place, and it is not a field.
    const holders = await plain.evaluate((needle) => [...document.querySelectorAll('body *')].filter((e) => [...e.childNodes].some((n) => n.nodeType === 3 && (n.textContent ?? '').includes(needle))).map((e) => e.tagName.toLowerCase()), token)
    expect(holders.filter((tag) => tag !== 'script')).toEqual(['code'])
    expect(html.split(token).length - 1).toBe(holders.length)
    expect((await inputValues(plain)).some((value) => value.includes(token))).toBe(false)
    const inAttribute = await plain.evaluate((needle) => [...document.querySelectorAll('*')].some((e) => [...e.attributes].some((a) => a.value.includes(needle))), token)
    expect(inAttribute).toBe(false)
    // No Copy button without scripts (it would be dead), and no create form while the token is shown.
    await expect(member.getByRole('button', { name: /Copy token/ })).toHaveCount(0)
    await expect(panel(member).getByLabel('Label')).toHaveCount(0)
    const doneLink = member.getByRole('link', { name: /^Done/ })
    await expect(doneLink).toHaveAttribute('href', `/projects/${slug}/members`)
    // It works.
    expect((await meWith(request, token)).status).toBe(200)

    // Done is a plain GET: the page that comes back has no token.
    await Promise.all([plain.waitForNavigation({ waitUntil: 'load' }), doneLink.click()])
    expect((await plain.content()).includes(token)).toBe(false)
    await expect(secret(row(plain, handle))).toHaveCount(0)

    // A field error comes back on the field, with the panel open.
    member = row(plain, handle)
    await summary(member).click()
    await panel(member).getByLabel('Label').evaluate((input) => input.removeAttribute('required'))
    await pressPlain(plain, panel(member).getByRole('button', { name: /^Create token/ }))
    member = row(plain, handle)
    await expect(panel(member)).toHaveAttribute('open', '')
    await expect(panel(member).getByLabel('Label')).toHaveAttribute('aria-invalid', 'true')
    await expect(panel(member)).toContainText('Give the token a label')

    // Revoke through the details and its Confirm button.
    const item = panel(member).locator('.ao-tokens li').first()
    await item.locator('summary').filter({ hasText: /^Revoke/ }).click()
    await pressPlain(plain, item.getByRole('button', { name: /^Confirm revoke/ }))
    member = row(plain, handle)
    await expect(member.getByRole('status').filter({ hasText: 'Token revoked.' })).toBeVisible()
    await expect(panel(member).locator('.ao-tokens li')).toHaveCount(0)
    expect((await meWith(request, token)).status).toBe(401)
    expect(await unrevokedTokenCount(slug, handle)).toBe(0)

    // The resend (default, Q2). The answer to a create is the result of a POST, so a browser reload sends it again: another token
    // while there is room, and the limit's sentence once there is none. Neither is an error page, and neither shows the old token.
    member = row(plain, handle)
    await openTokens(member)
    await panel(member).getByLabel('Label').fill('resend')
    await pressPlain(plain, panel(member).getByRole('button', { name: /^Create token/ }))
    const original = (await secret(row(plain, handle)).textContent()) ?? ''
    expect(TOKEN_SHAPE.test(original)).toBe(true)
    expect(await unrevokedTokenCount(slug, handle)).toBe(1)

    const response = await plain.reload({ waitUntil: 'load' })
    expect(response?.status()).toBe(200)
    expect(await unrevokedTokenCount(slug, handle)).toBe(2)
    const again = (await secret(row(plain, handle)).textContent()) ?? ''
    expect(TOKEN_SHAPE.test(again)).toBe(true)
    expect(again === original).toBe(false)

    const third = await plain.reload({ waitUntil: 'load' })
    expect(third?.status()).toBe(200)
    expect(await unrevokedTokenCount(slug, handle)).toBe(2)
    await expect(secret(row(plain, handle))).toHaveCount(0)
    await expect(row(plain, handle).getByRole('alert')).toHaveText('This agent already has two active tokens, the most allowed. Revoke one to create another.')
    await expect(plain.getByText('This page could not be found.')).toHaveCount(0)
  } finally {
    await context.close()
  }
})

// ---------------------------------------------------------------- 10: audit

test('the audit row of a create made on the screen holds the prefix and never the token or its hash', async ({ page }) => {
  await signedIn(page)
  const { slug, handle } = await setup(page, 'Audit')
  const token = await createToken(page, row(page, handle), 'audited')
  const details = await latestTokenCreateDetails(slug)
  expect(details.includes(token.slice(0, 12))).toBe(true)
  expect(details.includes(token)).toBe(false)
  expect(details.includes(token.slice(4))).toBe(false)
  expect(details.includes(sha256(token))).toBe(false)
  expect(details.includes('audited')).toBe(true)
})

// ---------------------------------------------------------------- 11: not the owner

test('a member who is not the owner has no Tokens panel and nothing about tokens in the page', async ({ page, browser }) => {
  await signedIn(page)
  const { slug, handle } = await setup(page, 'Reader')
  const token = await createToken(page, row(page, handle), `private label ${runId()}`)
  const prefix = token.slice(0, 12)
  const labelText = (await panel(row(page, handle)).locator('.ao-token-label').first().textContent()) ?? ''
  expect(labelText.startsWith('private label')).toBe(true)

  const member = await createPerson(slug)
  const context = await browser.newContext({ baseURL: E2E_ORIGIN })
  try {
    const reader = await context.newPage()
    await reader.goto('/sign-in')
    await signInWith(reader, member.email, member.password)
    await expect(reader.getByRole('button', { name: 'Sign out' })).toBeVisible()
    await reader.goto(`/projects/${slug}/members`)
    await expect(reader.getByRole('heading', { name: 'Members', level: 2 })).toBeVisible()
    await expect(row(reader, handle)).toBeVisible()
    await expect(reader.locator('summary')).toHaveCount(0)
    await expect(reader.getByText('Tokens', { exact: true })).toHaveCount(0)
    const html = await reader.content()
    expect(html.includes('aoa_')).toBe(false)
    expect(html.includes(prefix)).toBe(false)
    expect(html.includes(token)).toBe(false)
    expect(html.includes(labelText)).toBe(false)
    expect(html.includes('Revoke')).toBe(false)
  } finally {
    await context.close()
    await member.remove()
  }
})

// ---------------------------------------------------------------- 12: keyboard

test('the whole create, Done and revoke path works by keyboard alone, and focus lands where it should', async ({ page }) => {
  await signedIn(page)
  const { handle } = await setup(page, 'Keys')
  const bot = row(page, handle)
  const key = page.keyboard

  await summary(bot).focus()
  await key.press('Enter')
  await expect(panel(bot)).toHaveAttribute('open', '')
  await key.press('Tab')
  await expect(panel(bot).getByLabel('Label')).toBeFocused()
  await key.type('by keys')
  await key.press('Tab')
  await expect(panel(bot).getByRole('button', { name: /^Create token/ })).toBeFocused()
  const answered = page.waitForResponse((response) => response.request().method() === 'POST' && 'next-action' in response.request().headers())
  await key.press('Enter')
  await answered
  await expect(createdStatus(bot)).toBeFocused()
  await key.press('Tab')
  await expect(bot.getByRole('button', { name: /^Copy token/ })).toBeFocused()
  await key.press('Tab')
  await expect(bot.getByRole('link', { name: /^Done/ })).toBeFocused()
  await key.press('Enter')
  await expect(secret(bot)).toHaveCount(0)
  await expect(summary(bot)).toBeFocused()

  // Into the open panel: the first stop is the token's Revoke.
  await key.press('Tab')
  const revoke = panel(bot).locator('summary').filter({ hasText: /^Revoke/ })
  await expect(revoke).toBeFocused()
  await key.press('Enter')
  await key.press('Tab')
  const confirm = panel(bot).getByRole('button', { name: /^Confirm revoke/ })
  await expect(confirm).toBeFocused()
  const revoked = page.waitForResponse((response) => response.request().method() === 'POST' && 'next-action' in response.request().headers())
  await key.press('Enter')
  await revoked
  await expect(bot.getByRole('status').filter({ hasText: 'Token revoked.' })).toBeFocused()
})

// ---------------------------------------------------------------- 13: widths

for (const width of [390, 768, 1280]) {
  test(`at ${width}px a 100-character label and the shown token never widen the page`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 })
    await signedIn(page)
    const { handle } = await setup(page, `W${width}`)
    const bot = row(page, handle)
    await createToken(page, bot, 'L'.repeat(100))
    expect(await overflow(page)).toBeLessThanOrEqual(0)
    const box = await bot.locator('.ao-token-reveal').boundingBox()
    const code = await secret(bot).boundingBox()
    expect(box && code && code.x >= box.x - 0.5 && code.x + code.width <= box.x + box.width + 0.5).toBe(true)
    // The token wraps (it is wider than a line of the box at the narrow widths).
    if (width === 390) expect(code && code.height).toBeGreaterThan(30)
    await bot.locator('summary').filter({ hasText: /^Change roles/ }).click()
    await bot.locator('summary').filter({ hasText: /^Disable/ }).click()
    expect(await overflow(page)).toBeLessThanOrEqual(0)
    await panel(bot).locator('summary').filter({ hasText: /^Revoke/ }).click()
    expect(await overflow(page)).toBeLessThanOrEqual(0)
  })
}

// ---------------------------------------------------------------- 14: announcer

test('the announcer never holds the token', async ({ page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: E2E_ORIGIN })
  await signedIn(page)
  const { handle } = await setup(page, 'Announcer')
  const bot = row(page, handle)
  const announced = async () => (await page.locator('[data-ui-sdk-announcer]').allTextContents()).join(' ')
  const token = await createToken(page, bot, 'quiet')
  expect((await announced()).includes(token)).toBe(false)
  await bot.getByRole('button', { name: /^Copy token/ }).click()
  await expect(bot.locator('.ao-token-reveal').getByRole('status')).toHaveText('Copied.')
  expect((await announced()).includes(token)).toBe(false)
  expect((await announced()).includes(token.slice(4))).toBe(false)
})

// ---------------------------------------------------------------- 15: back-forward cache

test('leaving the page and coming Back does not show the token again', async ({ page }, testInfo) => {
  await signedIn(page)
  const { slug, handle } = await setup(page, 'Bfcache')
  const token = await createToken(page, row(page, handle), 'cached')
  await page.evaluate(() => {
    ;(window as unknown as { __left: boolean }).__left = true
  })
  // A plain navigation (not a client-side one), so the page is hidden and either kept for Back or thrown away.
  await page.goto('/projects')
  await expect(page.getByRole('heading', { name: 'Projects', level: 1 })).toBeVisible()
  await page.goBack()
  await expect(page).toHaveURL(new RegExp(`/projects/${slug}/members$`))
  await expect(page.getByRole('heading', { name: 'Members', level: 2 })).toBeVisible()
  // Headless Chromium usually does not use the back-forward cache (the page is then loaded again, and the marker is gone). Either
  // way the token must not be in the page; when the cache was used, `pagehide` cleared it.
  const restored = await page.evaluate(() => Boolean((window as unknown as { __left?: boolean }).__left))
  testInfo.annotations.push({ type: 'back-forward cache used', description: String(restored) })
  expect((await page.content()).includes(token)).toBe(false)
  await expect(secret(row(page, handle))).toHaveCount(0)
})

// ---------------------------------------------------------------- one create at a time, and forged calls

test('submitting the create form twice from a script makes one token and sends the token nowhere', async ({ page }) => {
  await signedIn(page)
  const { slug, handle } = await setup(page, 'Twice')
  const bot = row(page, handle)
  const bodies: Buffer[] = []
  page.on('request', (request) => {
    const body = request.method() === 'POST' ? request.postDataBuffer() : null
    if (body) bodies.push(body)
  })
  await openTokens(bot)
  await panel(bot).getByLabel('Label').fill('twice')
  // Two submits in the same task: React queues a second dispatch that would be handed the first answer as `previous`.
  await panel(bot).locator('form').last().evaluate((form) => {
    ;(form as HTMLFormElement).requestSubmit()
    ;(form as HTMLFormElement).requestSubmit()
  })
  await expect(createdStatus(bot)).toBeVisible()
  const token = (await secret(bot).textContent()) ?? ''
  expect(TOKEN_SHAPE.test(token)).toBe(true)
  // Give a queued second POST time to go out, then look.
  await page.waitForLoadState('networkidle')
  await page.waitForTimeout(1000)
  expect(bodies.some((body) => body.includes(token))).toBe(false)
  expect(await unrevokedTokenCount(slug, handle)).toBe(1)
})

test('the create action replayed by hand, signed out or as a member who is not the owner, makes nothing and answers with no token', async ({ page, browser, playwright }, testInfo) => {
  await signedIn(page)
  const { slug, handle } = await setup(page, 'Forged')
  const bot = row(page, handle)
  // Capture the owner's own create call (kept in memory only: never logged or attached).
  let captured: { headers: Record<string, string>; body: Buffer } | null = null
  page.on('request', (request) => {
    const headers = request.headers()
    if (request.method() === 'POST' && 'next-action' in headers && !captured) {
      captured = { headers, body: request.postDataBuffer() ?? Buffer.alloc(0) }
    }
  })
  await openTokens(bot)
  await panel(bot).getByLabel('Label').fill('forged')
  await pressAndWait(page, panel(bot).getByRole('button', { name: /^Create token/ }))
  await expect(createdStatus(bot)).toBeVisible()
  expect(await unrevokedTokenCount(slug, handle)).toBe(1)
  const call = captured as { headers: Record<string, string>; body: Buffer } | null
  expect(call).not.toBeNull()
  const send = { 'next-action': call!.headers['next-action']!, 'content-type': call!.headers['content-type']!, accept: call!.headers['accept'] ?? 'text/x-component' }
  const url = `${E2E_ORIGIN}/projects/${slug}/members`

  // (a) Signed out: no cookie at all.
  const anonymous = await playwright.request.newContext()
  try {
    const response = await anonymous.post(url, { headers: send, data: call!.body, maxRedirects: 0, failOnStatusCode: false })
    testInfo.annotations.push({ type: 'forged create, signed out', description: `status ${response.status()}` })
    expect((await response.text()).includes('aoa_')).toBe(false)
    expect(response.status()).toBe(307)
  } finally {
    await anonymous.dispose()
  }
  expect(await unrevokedTokenCount(slug, handle)).toBe(1)

  // (b) A member of the project who is not the owner.
  const member = await createPerson(slug)
  const context = await browser.newContext({ baseURL: E2E_ORIGIN })
  try {
    const tab = await context.newPage()
    await tab.goto('/sign-in')
    await signInWith(tab, member.email, member.password)
    await expect(tab.getByRole('button', { name: 'Sign out' })).toBeVisible()
    const response = await context.request.post(url, { headers: send, data: call!.body, maxRedirects: 0, failOnStatusCode: false })
    const text = await response.text()
    testInfo.annotations.push({ type: 'forged create, non-owner member', description: `status ${response.status()}; owner-only sentence: ${text.includes('Only the owner can do this.')}` })
    expect(text.includes('aoa_')).toBe(false)
    expect(response.status()).toBe(200)
    expect(text.includes('Only the owner can do this.')).toBe(true)
  } finally {
    await context.close()
    await member.remove()
  }
  expect(await unrevokedTokenCount(slug, handle)).toBe(1)
})
