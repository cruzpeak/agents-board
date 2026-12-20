'use server'

import { revalidatePath } from 'next/cache'
import { notFound, redirect, unstable_rethrow } from 'next/navigation'
import { describeDbError, secretsFromUrl } from '@/lib/db/connection'
import { peekDatabaseUrl } from '@/lib/env'
import { FAILED_MESSAGE } from '@/lib/members/messages'
import { revalidateShell } from '@/lib/shell'
import {
  submitAddCriterion,
  submitApproveCard,
  submitArchiveCard,
  submitBlockCard,
  submitCreateCard,
  submitEditCard,
  submitEditCriterion,
  submitMoveCard,
  submitRemoveCriterion,
  submitSendBackCard,
  submitSetCardLinks,
  submitUnarchiveCard,
  submitUnblockCard,
} from './commands'
import type { Result } from './data'
import {
  boardUrl,
  cardUrl,
  type CriterionState,
  type DoneKind,
  type EditCardState,
  type EditCardValues,
  type HandoffValues,
  HANDOFF_FIELDS,
  type LinksState,
  type MoveState,
  type NewCardState,
  type NewCardValues,
  type PanelState,
} from './form-state'
import { parseBaseVersion, type FieldErrors } from './input'
import { loadCard } from './loaders'
import { NO_REFINING_MESSAGE, PANEL_NO_STAGE_MESSAGES, refusalMessage } from './messages'
import { isApprovedStage } from './workflow'

// Each action calls exactly one command from commands.ts, which checks the sign-in and the write
// rule. Everything from the form or a bound argument is passed on as it arrived: the commands
// check its type and shape. A success redirects to the board with the card as the target (the
// same with scripts on or off); a refusal comes back as state and is shown where it was caused.

const STALE_PAGE_MESSAGE = 'Reload the board and try again.'

const GONE_STAGE_MESSAGE = 'That stage is no longer on this board. Reload the page and choose a stage again.'

const text =(v: FormDataEntryValue | null) => (typeof v === 'string' ? v : '')

/** The board page, and the signed-in shell: a move, an approval or an archive can close or hide an item of the owner's inbox, which the header counts. */
function revalidateBoard() {
  revalidatePath('/projects/[slug]/board', 'page')
  revalidateShell()
}

/** Runs a command. An unexpected failure is logged as one redacted line and becomes a form message. */
async function attempt<T>(label: string, run: () => Promise<Result<T>>): Promise<Result<T> | 'failed'> {
  try {
    return await run()
  } catch (error) {
    unstable_rethrow(error)
    console.error(`${label} failed: ${describeDbError(error, secretsFromUrl(peekDatabaseUrl()))}`)
    return 'failed'
  }
}

export async function createCardAction(slug: string, _previous: NewCardState, formData: FormData): Promise<NewCardState> {
  const values: NewCardValues = { title: text(formData.get('title')), type: text(formData.get('type')), priority: text(formData.get('priority')) }
  const result = await attempt('create card', () =>
    submitCreateCard(slug, { title: formData.get('title'), type: formData.get('type'), priority: formData.get('priority') }),
  )
  if (result === 'failed') return { values, fields: {}, form: FAILED_MESSAGE }
  if (!result.ok) {
    if (result.reason === 'not-found') notFound()
    return {
      values,
      fields: result.reason === 'invalid' ? result.fields : {},
      form: refusalMessage(result),
    }
  }
  revalidateBoard()
  redirect(boardUrl(slug, { card: result.value.number }))
}

/**
 * A hand move from the board or from the card page. `place` is the only difference: where a success goes and what a
 * refusal says to reload. It is a fixed value chosen by the exported action below, never read from the form, so the
 * form cannot name an address.
 */
async function moveCardFrom(slug: string, number: number, formData: FormData, place: 'board' | 'page'): Promise<MoveState> {
  const to = text(formData.get('to'))
  // Only the card page has handoff fields. The board's control posts none and its move is sent as it always was.
  const values: HandoffValues | undefined =
    place === 'page'
      ? {
          note: text(formData.get('note')),
          verified: text(formData.get('verified')),
          notVerified: text(formData.get('notVerified')),
          changesMade: text(formData.get('changesMade')),
          nextStep: text(formData.get('nextStep')),
        }
      : undefined
  const refused = (more: Pick<MoveState, 'form' | 'fields'>): MoveState => ({ to, ...(values ? { values } : {}), ...more })
  const input =
    place === 'page'
      ? {
          from: formData.get('from'),
          to: formData.get('to'),
          note: formData.get('note'),
          verified: formData.get('verified'),
          notVerified: formData.get('notVerified'),
          changesMade: formData.get('changesMade'),
          nextStep: formData.get('nextStep'),
        }
      : { from: formData.get('from'), to: formData.get('to') }
  const result = await attempt('move card', () => submitMoveCard(slug, number, input))
  if (result === 'failed') return refused({ form: FAILED_MESSAGE })
  if (!result.ok) {
    if (result.reason === 'not-found') notFound()
    // The card was archived after the page was drawn, so it and its control are not on the board any more: a
    // refusal shown in its control would vanish (with scripts off the control is not even rendered). The board
    // says so at board level instead. The card page is still there (an archived card can be read), so it says so in the control.
    if (result.reason === 'archived') {
      if (place === 'page') return refused({ form: refusalMessage(result, 'page') })
      revalidateBoard()
      redirect(boardUrl(slug, { gone: number }))
    }
    // `no-stage` has a sentence about creating a card; here it means the chosen stage went away meanwhile.
    if (result.reason === 'no-stage') return refused({ form: GONE_STAGE_MESSAGE })
    if (result.reason === 'invalid') {
      // An invalid `from` is not something the person chose (the page sent it): say so, not "Choose a stage".
      if (result.fields.from) return refused({ form: place === 'page' ? 'Reload the page and try again.' : STALE_PAGE_MESSAGE })
      // A handoff text over its limit (or with characters that are refused) is shown at its field, with no sentence of its own.
      const fields = Object.fromEntries(HANDOFF_FIELDS.flatMap((f) => (result.fields[f] ? [[f, result.fields[f]]] : []))) as FieldErrors
      if (place === 'page' && !result.fields.to && Object.keys(fields).length > 0) return refused({ fields })
    }
    return refused({ form: refusalMessage(result, place) ?? 'Choose a stage to move the card to.' })
  }
  revalidateBoard()
  if (place === 'page') {
    revalidatePath('/projects/[slug]/cards/[number]', 'page')
    redirect(cardUrl(slug, number, { done: { kind: 'stage', version: result.value.version } }))
  }
  redirect(boardUrl(slug, { card: result.value.number }))
}

export async function moveCardAction(slug: string, number: number, _previous: MoveState, formData: FormData): Promise<MoveState> {
  return moveCardFrom(slug, number, formData, 'board')
}

/** The same move from the card page: a success comes back to the card, which then says where it is (`doneNote`). */
export async function moveCardOnPageAction(slug: string, number: number, _previous: MoveState, formData: FormData): Promise<MoveState> {
  return moveCardFrom(slug, number, formData, 'page')
}

// ---------------------------------------------------------------- editing a card and its criteria


/**
 * The version a refused post carried, or undefined when it cannot be read as one. A refused state that shows the posted
 * values again carries it, and the form posts it again instead of the card's current version: those values were typed
 * against that version, so a second Save after a `stale` refusal must be refused again, not overwrite the newer change
 * (a server render after a post without JavaScript draws the form from the current card).
 */
const posted = (formData: FormData, field = 'version'): number | undefined => {
  const parsed = parseBaseVersion(formData.get(field))
  return parsed.ok ? parsed.data : undefined
}

const NOTHING_CHANGED_MESSAGE = 'Nothing changed, so nothing was saved.'

const flag = (v: FormDataEntryValue | null) => v !== null && v !== ''

/**
 * The sentence for a refused content write (an edit, or a criterion add, edit or remove), and the fields it is shown on.
 * `needs-confirmation` is shown at the checkbox; `stale` and `archived` at the form; an invalid base version is the page's
 * fault, not the person's, so it says to reload.
 */
function contentRefusal(result: Exclude<Awaited<ReturnType<typeof submitEditCard>>, { ok: true }>): { fields: FieldErrors; form?: string; stale?: boolean } {
  switch (result.reason) {
    case 'invalid':
      if (result.fields.baseVersion) return { fields: {}, form: 'Reload the page and try again.' }
      return { fields: result.fields }
    case 'needs-confirmation':
      return { fields: { confirmReturn: refusalMessage(result) } }
    case 'no-stage':
      return { fields: {}, form: NO_REFINING_MESSAGE }
    case 'stale':
      return { fields: {}, form: refusalMessage(result), stale: true }
    default:
      return { fields: {}, form: refusalMessage(result) }
  }
}

export async function editCardAction(slug: string, number: number, _previous: EditCardState, formData: FormData): Promise<EditCardState> {
  const values: EditCardValues = {
    title: text(formData.get('title')),
    type: text(formData.get('type')),
    priority: text(formData.get('priority')),
    problem: text(formData.get('problem')),
    technicalApproach: text(formData.get('technicalApproach')),
    testPlan: text(formData.get('testPlan')),
    qaPlan: text(formData.get('qaPlan')),
    releaseNotes: text(formData.get('releaseNotes')),
    designNotes: text(formData.get('designNotes')),
    touchesUi: flag(formData.get('touchesUi')),
    securityRelevant: flag(formData.get('securityRelevant')),
    confirmReturn: flag(formData.get('confirmReturn')),
  }
  const result = await attempt('edit card', () =>
    submitEditCard(slug, number, formData.get('version'), {
      title: formData.get('title'),
      type: formData.get('type'),
      priority: formData.get('priority'),
      problem: formData.get('problem'),
      technicalApproach: formData.get('technicalApproach'),
      testPlan: formData.get('testPlan'),
      qaPlan: formData.get('qaPlan'),
      releaseNotes: formData.get('releaseNotes'),
      designNotes: formData.get('designNotes'),
      touchesUi: formData.get('touchesUi'),
      securityRelevant: formData.get('securityRelevant'),
      confirmReturn: formData.get('confirmReturn'),
    }),
  )
  if (result === 'failed') return { values, fields: {}, form: FAILED_MESSAGE, version: posted(formData) }
  if (!result.ok) {
    if (result.reason === 'not-found') notFound()
    return { values, ...contentRefusal(result), version: posted(formData) }
  }
  // Nothing was written (no version bump): say so in place, with what was typed, instead of a redirect that reads like a save.
  if (!result.value.changed) return { values, fields: {}, saved: NOTHING_CHANGED_MESSAGE }
  revalidatePath('/projects/[slug]/cards/[number]', 'page')
  revalidateBoard()
  redirect(cardUrl(slug, number, { saved: result.value.version }))
}

// A criterion can be removed in another tab; the data layer answers `not-found` for that as it does for a card that is not there.
const criterionGone = async (slug: string, number: number, n: number) => {
  // `not-found` may mean the card or the project is gone, not only the criterion: then it is the not-found page.
  if (!(await loadCard(slug, number)).ok) notFound()
  return `Could not find AC${n} on this card. Reload the page to see the current list.`
}

/**
 * What else the write did when the freeze rule sent the card back. The approval is mentioned only when the card was in an
 * approved stage before the write: the form posts that stage (`stage`), and a stale one is refused before anything is written.
 */
const returnedSentence = (formData: FormData) =>
  isApprovedStage(text(formData.get('stage')))
    ? ' The card went back to Refining and its approval was removed.'
    : ' The card went back to Refining because the checklist was no longer complete.'

function criterionValues(formData: FormData) {
  return { text: text(formData.get('text')), confirmReturn: flag(formData.get('confirmReturn')) }
}

export async function addCriterionAction(slug: string, number: number, _previous: CriterionState, formData: FormData): Promise<CriterionState> {
  const values = criterionValues(formData)
  const result = await attempt('add criterion', () =>
    submitAddCriterion(slug, number, formData.get('version'), { text: formData.get('text'), confirmReturn: formData.get('confirmReturn') }),
  )
  if (result === 'failed') return { values, fields: {}, form: FAILED_MESSAGE, version: posted(formData) }
  if (!result.ok) {
    if (result.reason === 'not-found') notFound()
    return { values, ...contentRefusal(result), version: posted(formData) }
  }
  revalidatePath('/projects/[slug]/cards/[number]', 'page')
  revalidateBoard()
  const { criterionNumber, returned } = result.value
  return { values: { text: '', confirmReturn: false }, fields: {}, saved: `AC${criterionNumber} added.${returned ? returnedSentence(formData) : ''}` }
}

export async function editCriterionAction(
  slug: string,
  number: number,
  criterionNumber: number,
  _previous: CriterionState,
  formData: FormData,
): Promise<CriterionState> {
  const values = criterionValues(formData)
  const result = await attempt('edit criterion', () =>
    submitEditCriterion(slug, number, formData.get('version'), criterionNumber, { text: formData.get('text'), confirmReturn: formData.get('confirmReturn') }),
  )
  if (result === 'failed') return { values, fields: {}, form: FAILED_MESSAGE, version: posted(formData) }
  if (!result.ok) {
    if (result.reason === 'not-found') return { values, fields: {}, form: await criterionGone(slug, number, criterionNumber), version: posted(formData) }
    return { values, ...contentRefusal(result), version: posted(formData) }
  }
  revalidatePath('/projects/[slug]/cards/[number]', 'page')
  revalidateBoard()
  const { returned, changed } = result.value
  return {
    values: { text: values.text, confirmReturn: false },
    fields: {},
    saved: changed ? `AC${criterionNumber} saved.${returned ? returnedSentence(formData) : ''}` : `AC${criterionNumber} was not changed.`,
  }
}

/**
 * Removing a criterion takes its row off the page, and the row's form with it: a sentence in the form's state would
 * have nowhere to show (and with scripts off the state of a form that is gone is dropped). So a success redirects to the
 * card with `removed=<number>`, and the page states only what the data shows (`removedNote`).
 */
export async function removeCriterionAction(
  slug: string,
  number: number,
  criterionNumber: number,
  _previous: CriterionState,
  formData: FormData,
): Promise<CriterionState> {
  const values = criterionValues(formData)
  const result = await attempt('remove criterion', () =>
    submitRemoveCriterion(slug, number, formData.get('version'), criterionNumber, { confirmReturn: formData.get('confirmReturn') }),
  )
  if (result === 'failed') return { values, fields: {}, form: FAILED_MESSAGE, version: posted(formData) }
  if (!result.ok) {
    if (result.reason === 'not-found') return { values, fields: {}, form: await criterionGone(slug, number, criterionNumber), version: posted(formData) }
    return { values, ...contentRefusal(result), version: posted(formData) }
  }
  revalidatePath('/projects/[slug]/cards/[number]', 'page')
  revalidateBoard()
  redirect(cardUrl(slug, number, { removed: criterionNumber }))
}

// ---------------------------------------------------------------- the actions panel of the card page

const RELOAD_MESSAGE = 'Reload the page and try again.'

/**
 * The refusal of an action of the panel, as the form's state. `invalid` is shown on its field (a reason); an invalid base
 * version is the page's fault, not the person's, so it says to reload. `not-found` is the caller's (the not-found page).
 */
type PanelKind = keyof typeof PANEL_NO_STAGE_MESSAGES

function panelRefusal(result: Exclude<Awaited<ReturnType<typeof submitApproveCard>>, { ok: true }>, kind: PanelKind): Pick<PanelState, 'fields' | 'form' | 'stale'> {
  switch (result.reason) {
    case 'invalid':
      return result.fields.baseVersion ? { fields: {}, form: RELOAD_MESSAGE } : { fields: result.fields }
    case 'no-stage':
      return { fields: {}, form: PANEL_NO_STAGE_MESSAGES[kind] }
    case 'stale':
      return { fields: {}, form: refusalMessage(result, 'page'), stale: true }
    default:
      return { fields: {}, form: refusalMessage(result, 'page') }
  }
}

/** Runs one action of the panel and turns the answer into the form's state, or redirects to the card with what was done. */
async function panelAction(
  label: string,
  nostage: PanelKind,
  reason: string,
  kind: DoneKind,
  slug: string,
  number: number,
  run: () => ReturnType<typeof submitApproveCard>,
): Promise<PanelState> {
  const values = { reason }
  const result = await attempt(label, run)
  if (result === 'failed') return { values, fields: {}, form: FAILED_MESSAGE }
  if (!result.ok) {
    if (result.reason === 'not-found') notFound()
    return { values, ...panelRefusal(result, nostage) }
  }
  revalidatePath('/projects/[slug]/cards/[number]', 'page')
  revalidateBoard()
  redirect(cardUrl(slug, number, { done: { kind, version: result.value.version } }))
}

export async function approveCardAction(slug: string, number: number, _previous: PanelState, formData: FormData): Promise<PanelState> {
  return panelAction('approve card', 'approve', '', 'stage', slug, number, () => submitApproveCard(slug, number, formData.get('baseVersion')))
}

export async function sendBackCardAction(slug: string, number: number, _previous: PanelState, formData: FormData): Promise<PanelState> {
  return panelAction('send card back', 'send_back', text(formData.get('reason')), 'stage', slug, number, () =>
    submitSendBackCard(slug, number, formData.get('baseVersion'), { reason: formData.get('reason') }),
  )
}

export async function blockCardAction(slug: string, number: number, _previous: PanelState, formData: FormData): Promise<PanelState> {
  return panelAction('block card', 'other', text(formData.get('reason')), 'blocked', slug, number, () =>
    submitBlockCard(slug, number, { reason: formData.get('reason') }),
  )
}

export async function unblockCardAction(slug: string, number: number, _previous: PanelState, _formData: FormData): Promise<PanelState> {
  return panelAction('unblock card', 'other', '', 'unblocked', slug, number, () => submitUnblockCard(slug, number))
}

export async function archiveCardAction(slug: string, number: number, _previous: PanelState, _formData: FormData): Promise<PanelState> {
  return panelAction('archive card', 'other', '', 'archived', slug, number, () => submitArchiveCard(slug, number))
}

export async function unarchiveCardAction(slug: string, number: number, _previous: PanelState, _formData: FormData): Promise<PanelState> {
  return panelAction('restore card', 'restore', '', 'restored', slug, number, () => submitUnarchiveCard(slug, number))
}

/** The links form stays on the page (its disclosure and values stay), so a success is its own sentence, like a criterion's. */
export async function setLinksAction(slug: string, number: number, _previous: LinksState, formData: FormData): Promise<LinksState> {
  const values = {
    branch: text(formData.get('branch')),
    prUrl: text(formData.get('prUrl')),
    stagingUrl: text(formData.get('stagingUrl')),
    commitSha: text(formData.get('commitSha')),
  }
  const result = await attempt('set links', () =>
    submitSetCardLinks(slug, number, formData.get('baseVersion'), {
      branch: formData.get('branch'),
      prUrl: formData.get('prUrl'),
      stagingUrl: formData.get('stagingUrl'),
      commitSha: formData.get('commitSha'),
    }),
  )
  if (result === 'failed') return { values, fields: {}, form: FAILED_MESSAGE, version: posted(formData, 'baseVersion') }
  if (!result.ok) {
    if (result.reason === 'not-found') notFound()
    return { values, ...panelRefusal(result, 'other'), version: posted(formData, 'baseVersion') }
  }
  revalidatePath('/projects/[slug]/cards/[number]', 'page')
  revalidateBoard()
  return { values, fields: {}, saved: result.value.changed ? 'Links saved.' : 'Nothing changed, so nothing was saved.' }
}
