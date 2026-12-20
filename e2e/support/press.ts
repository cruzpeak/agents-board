import { expect, type Locator, type Page } from '@playwright/test'

/**
 * Presses a submit button with scripts on and returns only once THAT press's own server action has answered and the page applied the
 * answer: the response of the POST that carries the `Next-Action` header, then the button enabled again (it is disabled while the
 * action runs). `click()` alone waits for the button to be enabled, not for the action to finish, so an assertion made right after it
 * can be satisfied by an answer that was already on the page. After a success that redirects or replaces the form, the button is gone:
 * that is fine, and it ends the wait at once (waiting for a gone button to be enabled used to run out the whole 5-second assertion
 * timeout, on every such press).
 */
export async function pressAndWait(page: Page, button: Locator) {
  const answered = page.waitForResponse((response) => response.request().method() === 'POST' && 'next-action' in response.request().headers())
  await button.click()
  await answered
  // No disabled button left: either enabled again or gone. Like before, a button still disabled after the timeout is not an error here.
  await expect(button.and(page.locator(':disabled, [aria-disabled="true"]')))
    .toHaveCount(0)
    .catch(() => undefined)
}

/** The same without scripts: the post is a navigation, so wait for the page it answers with. */
export async function pressPlain(page: Page, button: Locator) {
  await Promise.all([page.waitForNavigation({ waitUntil: 'load' }), button.click()])
}
