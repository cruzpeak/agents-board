'use client'

import { Button } from '@ui-sdk/react/button'
import { Field, FieldDescription, FieldError, FieldLabel } from '@ui-sdk/react/field'
import { Input } from '@ui-sdk/react/input'
import { useCallback, useEffect, useId, useRef, useState, useSyncExternalStore, type FormEvent, type MouseEvent } from 'react'
import { createTokenAction, revokeTokenAction } from '@/lib/agent-tokens/actions'
import { emptyCreateState, emptyRevokeState, type CreateTokenState, type RevokeTokenState } from '@/lib/agent-tokens/form-state'
import { LABEL_MAX } from '@/lib/agent-tokens/limits'
import { DISABLED_SENTENCE, LIMIT_SENTENCE, SHOWING_SENTENCE } from '@/lib/agent-tokens/messages'
import type { TokenRowInfo } from '@/lib/agent-tokens/view'
import { ForMember, Messages, Panel } from './member-forms'
import { useFormFeedback } from './use-feedback'

// The Tokens panel on an agent's row of the Members screen (owner only; the page reads no token for anyone else).
// The one-time token is carried only by the answer of the create action, into this component's state, one `code` element
// and the clipboard on request. Rules for where it must never go: specs/features/agents.md, "The owner's screen (task A4)".

type CreateAction = (previous: CreateTokenState, formData: FormData) => Promise<CreateTokenState>
type RevokeAction = (previous: RevokeTokenState, formData: FormData) => Promise<RevokeTokenState>

const invalid = (message?: string) => (message ? true : undefined)

// True once the page has hydrated, false in the server render: what only works with JavaScript (Copy) renders after it.
const subscribe = () => () => {}
const useHydrated = () =>
  useSyncExternalStore(
    subscribe,
    () => true,
    () => false,
  )

type Props = {
  slug: string
  memberId: string
  name: string
  /** The agent is disabled: no new token, but the list and Revoke stay. */
  disabled: boolean
  /** The tokens that are not revoked, and nothing else about them. */
  tokens: TokenRowInfo[]
  max: number
}

/**
 * The wrapper binds the two actions here, in a parent of the components that call `useActionState` (an action bound in
 * those would be a new function on every render, and a post without JavaScript would then never finish: specs/features/members.md).
 * It also owns the round: Done (and leaving the page) bumps it, which mounts the body again with no state, so no token.
 */
export function AgentTokens({ slug, memberId, name, disabled, tokens, max }: Props) {
  const [round, setRound] = useState(0)
  const reset = useCallback(() => setRound((r) => r + 1), [])
  return (
    <AgentTokensBody
      key={round}
      slug={slug}
      create={createTokenAction.bind(null, slug, memberId)}
      revoke={revokeTokenAction.bind(null, slug)}
      name={name}
      disabled={disabled}
      tokens={tokens}
      max={max}
      reopen={round > 0}
      onReset={reset}
    />
  )
}

function AgentTokensBody({
  slug,
  create,
  revoke,
  name,
  disabled,
  tokens,
  max,
  reopen,
  onReset,
}: Omit<Props, 'memberId'> & { create: CreateAction; revoke: RevokeAction; reopen: boolean; onReset: () => void }) {
  const [c, createFormRef, createMessageRef] = useFormFeedback(create, emptyCreateState)
  const [r, revokeFormRef, revokeMessageRef] = useFormFeedback(revoke, emptyRevokeState)
  const summaryRef = useRef<HTMLElement>(null)
  const { created } = c.state
  const active = tokens.length

  // One create at a time. A script that submits twice in a row (`requestSubmit()` twice) makes React queue a second dispatch,
  // and the queue hands it the first answer, token included, as `previous`: the second POST would carry the token back. The
  // `pending` flag is too late for that (the second submit event fires before React renders), so a ref marks the submit in
  // flight until the answer arrives.
  const creating = useRef(false)
  useEffect(() => {
    creating.current = false
  }, [c.state])
  function submitCreate(event: FormEvent<HTMLFormElement>) {
    if (creating.current || c.pending || created) {
      event.preventDefault()
      return
    }
    creating.current = true
    c.onSubmit()
  }

  // After Done the row's Tokens summary has focus again (the Done link is gone).
  useEffect(() => {
    if (reopen) summaryRef.current?.focus()
  }, [reopen])

  const sentence = created ? SHOWING_SENTENCE : disabled ? DISABLED_SENTENCE : active >= max ? LIMIT_SENTENCE : null

  return (
    <>
      <Panel summary="Tokens" name={name} states={[c.state, r.state]} openOnSuccess defaultOpen={reopen} summaryRef={summaryRef}>
        <div className="ao-disclosure-body flex flex-col gap-3">
          <p className="text-sm">
            {active} of {max} active.
          </p>
          {active === 0 ? (
            <p className="text-sm text-ink-muted">No active tokens.</p>
          ) : (
            <form ref={revokeFormRef} action={r.formAction} onSubmit={r.onSubmit}>
              <ul className="ao-tokens">
                {tokens.map((t) => (
                  <li key={t.tokenId}>
                    <div className="ao-token-main">
                      <span dir="auto" className="ao-token-label wrap-anywhere">
                        {t.label}
                      </span>
                      <code className="wrap-anywhere">{t.prefix}…</code>
                      {t.expired ? <span className="ao-badge ao-badge-warn">Expired</span> : null}
                    </div>
                    <p className="ao-token-when">
                      <span>Created {t.created}</span>
                      <span>{t.lastUsed ? `Last used ${t.lastUsed}` : 'Never used'}</span>
                    </p>
                    <details className="ao-disclosure ao-quiet-panel min-w-0">
                      <summary>
                        Revoke
                        <TokenName token={t} name={name} />
                      </summary>
                      <div className="ao-disclosure-body flex flex-col gap-3">
                        <p dir="auto" className="wrap-anywhere">
                          Revoke {t.prefix}… ({t.label})? The agent using it is refused from its next request. This cannot be undone.
                        </p>
                        <div>
                          <Button type="submit" name="tokenId" value={t.tokenId} data-variant="destructive" disabled={r.pending}>
                            Confirm revoke
                            <TokenName token={t} name={name} />
                          </Button>
                        </div>
                      </div>
                    </details>
                  </li>
                ))}
              </ul>
            </form>
          )}
          <p className="text-meta text-ink-muted">
            An agent sends its token as Authorization: Bearer. Last used is updated at most once a minute.
          </p>
          {sentence ? (
            <p className="text-sm">{sentence}</p>
          ) : (
            // Not rendered while a token is shown: this form's state would hold the token, and the next submit of a form
            // bound to that state posts it back to the server (and, without JavaScript, writes it into a hidden field).
            <form ref={createFormRef} action={c.formAction} onInput={c.onInput} onSubmit={submitCreate} className="flex flex-col gap-3">
              <Field name="label" invalid={invalid(c.shown('label'))}>
                <FieldLabel>Label</FieldLabel>
                <Input
                  required
                  dir="auto"
                  readOnly={c.pending}
                  maxLength={LABEL_MAX}
                  autoComplete="off"
                  defaultValue={c.state.values.label}
                />
                <FieldDescription>Where the token will be kept, for example bot box or routine. Shown in this list and the audit log.</FieldDescription>
                {c.shown('label') ? <FieldError match>{c.shown('label')}</FieldError> : null}
              </Field>
              <div>
                <Button type="submit" data-variant="solid" disabled={c.pending}>
                  Create token
                  <ForMember name={name} />
                </Button>
              </div>
            </form>
          )}
        </div>
      </Panel>
      {/* Outside the panel, so an answer is never only inside a closed one. */}
      <Messages form={c.form} saved={c.saved} formRef={createMessageRef} savedRef={createMessageRef} />
      <Messages form={r.form} saved={r.saved} formRef={revokeMessageRef} savedRef={revokeMessageRef} />
      {created ? <Reveal slug={slug} name={name} token={created.token} onReset={onReset} /> : null}
    </>
  )
}

/** What a Revoke control is about, for assistive technology: the token, then the member. */
function TokenName({ token, name }: { token: TokenRowInfo; name: string }) {
  return (
    <>
      <span className="sr-only" dir="auto">
        {' '}
        {token.prefix}… ({token.label})
      </span>
      <ForMember name={name} />
    </>
  )
}

/**
 * The token, once. It is in the text of one `code` element and nowhere else: not in a live region, a label, a title, a data
 * attribute or an input. Copy reads it from the state, never from the page. Done is a plain link, so without JavaScript it
 * is a GET of the page, which never holds a token; with JavaScript it mounts the body again, which drops the state.
 */
function Reveal({ slug, name, token, onReset }: { slug: string; name: string; token: string; onReset: () => void }) {
  const hydrated = useHydrated()
  const codeRef = useRef<HTMLElement>(null)
  const [copied, setCopied] = useState<string | null>(null)
  const headingId = useId()

  // A page the browser keeps in its back-forward cache would show the token again on Back: clear it as the page goes.
  useEffect(() => {
    const clear = () => {
      if (codeRef.current) codeRef.current.textContent = ''
      onReset()
    }
    window.addEventListener('pagehide', clear)
    return () => window.removeEventListener('pagehide', clear)
  }, [onReset])

  async function copy() {
    try {
      await navigator.clipboard.writeText(token)
      setCopied('Copied.')
    } catch {
      setCopied('Could not copy. Select the token and copy it.')
    }
  }

  function done(event: MouseEvent<HTMLAnchorElement>) {
    // Let the browser do what it does with a modified click (a new tab shows the page without the token).
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
    event.preventDefault()
    onReset()
  }

  return (
    <div className="ao-token-reveal" role="group" aria-labelledby={headingId}>
      <p id={headingId} dir="auto" className="text-sm font-semibold wrap-anywhere">
        Token for {name}
      </p>
      <code ref={codeRef} className="ao-secret" translate="no">
        {token}
      </code>
      <div className="ao-token-actions">
        {hydrated ? (
          <Button
            type="button"
            onClick={() => {
              void copy()
            }}
          >
            Copy token
            <ForMember name={name} />
          </Button>
        ) : null}
        <Button render={<a href={`/projects/${slug}/members`} onClick={done} />}>
          Done
          <span className="sr-only" dir="auto">
            {' '}
            – hide the token for {name}
          </span>
        </Button>
        {/* Always there once hydrated, so a screen reader hears the text added to it. */}
        {hydrated ? (
          <p role="status" className="text-sm">
            {copied}
          </p>
        ) : null}
      </div>
    </div>
  )
}
