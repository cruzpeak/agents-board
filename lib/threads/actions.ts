'use server'

import { revalidatePath } from 'next/cache'
import { notFound, redirect, unstable_rethrow } from 'next/navigation'
import { describeDbError, secretsFromUrl } from '@/lib/db/connection'
import { peekDatabaseUrl } from '@/lib/env'
import { FAILED_MESSAGE } from '@/lib/members/messages'
import { revalidateShell } from '@/lib/shell'
import { submitAnswer, submitComment, submitDecision, submitPick, submitQuestion, submitRemoveText, submitWithdraw, submitWithdrawDecision } from './commands'
import { decisionFieldErrors, decisionRows, ROWS, rowFields } from './decision-rows'
import type { Posted, ThreadResult } from './data'
import {
  decisionsUrl,
  emptyComposerState,
  emptyDecisionState,
  threadDoneUrl,
  type ComposerState,
  type ComposerValues,
  type DecisionState,
  type DecisionValues,
  type EntryFormState,
  type PickState,
  type ThreadDone,
} from './form-state'
import type { ThreadFieldErrors } from './input'
import { BAD_ADDRESSEE_MESSAGE, threadRefusalMessage } from './messages'

// Each action calls exactly one command from commands.ts, which checks the sign-in and the write rule; every rule is in the data
// layer or `input.ts`. What is here is presentation: the writing box has one select for the addressee (`user:<id>` or `role:<id>`)
// and one choice between a comment and a question, which the API will send as separate calls. The numbers of the entries an
// Answer, Withdraw or Remove form is about are bound by a Server Component, never read from the form.
//
// The writing box answers in place (like add-criterion): a success clears it and says "Posted as m14.". The three others leave the
// page: a success redirects to the card with `?done=&entry=`, and the page states what it reads about that entry.

const RELOAD_MESSAGE = 'Reload the page and try again.'

const text = (v: FormDataEntryValue | null) => (typeof v === 'string' ? v : '')

/** Runs a command. An unexpected failure is logged as one redacted line and becomes a form message. */
async function attempt<T>(label: string, run: () => Promise<ThreadResult<T>>): Promise<ThreadResult<T> | 'failed'> {
  try {
    return await run()
  } catch (error) {
    unstable_rethrow(error)
    console.error(`${label} failed: ${describeDbError(error, secretsFromUrl(peekDatabaseUrl()))}`)
    return 'failed'
  }
}

function revalidateCard() {
  revalidatePath('/projects/[slug]/cards/[number]', 'page')
  revalidatePath('/projects/[slug]/board', 'page')
  // An answer, a withdrawal or a removed text closes items of the owner's inbox: the header counts them.
  revalidateShell()
}

/** "Posted as m14." and, when the message tagged anybody, " Tagged @ana, @qa.". */
function postedSentence(entry: number, tagged: { users: string[]; roles: string[] }): string {
  const tags = [...tagged.users, ...tagged.roles].map((t) => `@${t}`)
  return `Posted as m${entry}.${tags.length > 0 ? ` Tagged ${tags.join(', ')}.` : ''}`
}

export async function postToThreadAction(slug: string, number: number, _previous: ComposerState, formData: FormData): Promise<ComposerState> {
  const kind: ComposerValues['kind'] = formData.get('kind') === 'question' ? 'question' : 'comment'
  const values: ComposerValues = { kind, body: text(formData.get('body')), to: text(formData.get('to')), blocking: formData.get('blocking') !== null }
  const body = formData.get('body')

  let result: ThreadResult<Posted> | 'failed'
  if (kind === 'comment') {
    // A comment has no addressee and no flag: whatever the form sent for them is ignored.
    result = await attempt('post comment', () => submitComment(slug, number, { body }))
  } else {
    const to = values.to
    const at = to.indexOf(':')
    const target = at === -1 ? { head: '', id: '' } : { head: to.slice(0, at), id: to.slice(at + 1) }
    result = await attempt('ask question', () =>
      submitQuestion(slug, number, {
        body,
        blocking: formData.get('blocking'),
        ...(target.head === 'user' ? { toUserId: target.id } : target.head === 'role' ? { toRoleId: target.id } : {}),
      }),
    )
  }

  if (result === 'failed') return { values, fields: {}, form: FAILED_MESSAGE }
  if (!result.ok) {
    if (result.reason === 'not-found') notFound()
    if (result.reason === 'invalid') {
      const fields = Object.fromEntries(Object.entries(result.fields).filter(([name]) => name === 'body' || name === 'to' || name === 'blocking'))
      return Object.keys(fields).length > 0 ? { values, fields } : { values, fields: {}, form: FAILED_MESSAGE }
    }
    if (result.reason === 'bad-addressee') return { values, fields: { to: BAD_ADDRESSEE_MESSAGE } }
    return { values, fields: {}, form: threadRefusalMessage(result) ?? FAILED_MESSAGE }
  }
  revalidateCard()
  return { values: emptyComposerState.values, fields: {}, saved: postedSentence(result.value.entry, result.value.tagged), posted: result.value.entry }
}

/** Shared by the three forms that leave the page: the state to show for a refusal (a missing card is the not-found page). */
function entryRefusal(values: EntryFormState['values'], result: ThreadResult<unknown> | 'failed'): EntryFormState {
  if (result === 'failed') return { values, fields: {}, form: FAILED_MESSAGE }
  if (result.ok) return { values, fields: {} }
  if (result.reason === 'not-found') notFound()
  if (result.reason === 'invalid') {
    // A number that cannot be read is not something the person chose: the page sent it.
    if (result.fields.question || result.fields.entry || result.fields.decision) return { values, fields: {}, form: RELOAD_MESSAGE }
    if (result.fields.body) return { values, fields: { body: result.fields.body } }
    return { values, fields: {}, form: FAILED_MESSAGE }
  }
  return { values, fields: {}, form: threadRefusalMessage(result) ?? FAILED_MESSAGE }
}

function leave(slug: string, number: number, done: ThreadDone, entry: number): never {
  revalidateCard()
  redirect(threadDoneUrl(slug, number, done, entry))
}

export async function answerQuestionAction(slug: string, number: number, question: number, _previous: EntryFormState, formData: FormData): Promise<EntryFormState> {
  const values = { body: text(formData.get('body')) }
  const result = await attempt('answer question', () => submitAnswer(slug, number, { question, body: formData.get('body') }))
  if (result !== 'failed' && result.ok) leave(slug, number, 'answered', question)
  return entryRefusal(values, result)
}

export async function withdrawQuestionAction(slug: string, number: number, question: number, _previous: EntryFormState, _formData: FormData): Promise<EntryFormState> {
  const result = await attempt('withdraw question', () => submitWithdraw(slug, number, question))
  if (result !== 'failed' && result.ok) leave(slug, number, 'withdrawn', question)
  return entryRefusal({ body: '' }, result)
}

export async function removeEntryTextAction(slug: string, number: number, entry: number, _previous: EntryFormState, _formData: FormData): Promise<EntryFormState> {
  const result = await attempt('remove entry text', () => submitRemoveText(slug, number, entry))
  if (result !== 'failed' && result.ok) leave(slug, number, 'removed', entry)
  return entryRefusal({ body: '' }, result)
}

// ---------------------------------------------------------------- Decisions
//
// Every Decision action revalidates the whole signed-in layout (`revalidatePath('/', 'layout')`), so the header's count of
// Decisions to pick is read again on the next render of any page. The number of the Decision a pick or a withdrawal is about
// is bound by a Server Component; a pick reads only `option` from the form.

function revalidateDecisions() {
  revalidateShell()
}

export async function askDecisionAction(slug: string, number: number, _previous: DecisionState, formData: FormData): Promise<DecisionState> {
  const values: DecisionValues = {
    ...emptyDecisionState.values,
    context: text(formData.get('context')),
    blocking: formData.get('blocking') !== null,
    recommended: text(formData.get('recommended')),
  }
  for (const n of ROWS) {
    const [label, tradeOff] = rowFields(n)
    values[label] = text(formData.get(label))
    values[tradeOff] = text(formData.get(tradeOff))
  }
  const { kept, options, recommended } = decisionRows(values)
  const result = await attempt('ask decision', () =>
    submitDecision(slug, number, { context: formData.get('context'), blocking: formData.get('blocking'), options, recommended }),
  )
  if (result === 'failed') return { values, fields: {}, form: FAILED_MESSAGE }
  if (!result.ok) {
    if (result.reason === 'not-found') notFound()
    if (result.reason === 'invalid') {
      const fields: ThreadFieldErrors = decisionFieldErrors(kept, result.fields)
      return Object.keys(fields).length > 0 ? { values, fields } : { values, fields: {}, form: FAILED_MESSAGE }
    }
    return { values, fields: {}, form: threadRefusalMessage(result) ?? FAILED_MESSAGE }
  }
  revalidateDecisions()
  return { values: emptyDecisionState.values, fields: {}, saved: `Asked as m${result.value.entry}.`, posted: result.value.entry }
}

/** The state to show for a refused pick: on the card a missing card is the not-found page, on the inbox a sentence. */
function pickRefusal(values: PickState['values'], result: ThreadResult<unknown> | 'failed', where: 'card' | 'inbox'): PickState {
  if (result === 'failed') return { values, fields: {}, form: FAILED_MESSAGE }
  if (result.ok) return { values, fields: {} }
  if (result.reason === 'not-found') {
    if (where === 'card') notFound()
    return { values, fields: {}, form: RELOAD_MESSAGE }
  }
  if (result.reason === 'invalid') {
    if (result.fields.option) return { values, fields: { option: result.fields.option } }
    // The Decision's number is bound by the page: a number that cannot be read is not something the person chose.
    return { values, fields: {}, form: result.fields.decision ? RELOAD_MESSAGE : FAILED_MESSAGE }
  }
  return { values, fields: {}, form: threadRefusalMessage(result) ?? FAILED_MESSAGE }
}

/** Picks an option from the card: only `option` is read from the form, the Decision's number is bound. */
export async function pickOptionAction(slug: string, number: number, decision: number, _previous: PickState, formData: FormData): Promise<PickState> {
  const values = { option: text(formData.get('option')) }
  const result = await attempt('pick option', () => submitPick(slug, number, { decision, option: formData.get('option') }))
  if (result !== 'failed' && result.ok) {
    revalidateDecisions()
    redirect(threadDoneUrl(slug, number, 'picked', decision))
  }
  return pickRefusal(values, result, 'card')
}

export async function withdrawDecisionAction(slug: string, number: number, decision: number, _previous: EntryFormState, _formData: FormData): Promise<EntryFormState> {
  const result = await attempt('withdraw decision', () => submitWithdrawDecision(slug, number, decision))
  if (result !== 'failed' && result.ok) {
    revalidateDecisions()
    redirect(threadDoneUrl(slug, number, 'withdrawn', decision))
  }
  return entryRefusal({ body: '' }, result)
}

/** Picks an option from the Decisions page: the same command, then back to the page with the project, card and entry named. */
export async function pickFromInboxAction(slug: string, number: number, decision: number, _previous: PickState, formData: FormData): Promise<PickState> {
  const values = { option: text(formData.get('option')) }
  const result = await attempt('pick option', () => submitPick(slug, number, { decision, option: formData.get('option') }))
  if (result !== 'failed' && result.ok) {
    revalidateDecisions()
    redirect(decisionsUrl(slug, number, decision))
  }
  return pickRefusal(values, result, 'inbox')
}
