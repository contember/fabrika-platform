// What a consent answers about the actions the application asks a person to allow by name (ADR-0109), and what the grant then
// holds. A client that takes its scopes whole gets a box for each such action they name, and needs all of them; an agent's
// page has boxes of its own, where a person may leave one out.

import { type ConsentRule, parseJsonStringArray, type PermissionEntry } from '@fabrika/auth-core'
import type { AuthorityRepositories } from './db'
import { escapeHtml } from './html'
import type { AppActionRow } from './repositories/app-schema'
import type { OAuthGrantRow, StoredConsent } from './repositories/oauth'
import { hashToken } from './secret'

export const ASKS_BY_NAME = 'The application asks you to allow these one by one'

export const NOT_ALL_NAMED =
	'The application asks you to allow some of these actions one by one. Go back, load the page again and check them, or deny the request.'

export const ASKED_ACTIONS_CHANGED =
	'The application changed which actions it asks you to allow by name while this page was open. Open the link from your terminal again.'

/** The actions that ask to be named, as one grant answers them: those it names, and those it is given without. */
export interface AskedActions {
	readonly named: readonly AppActionRow[]
	readonly withheld: readonly AppActionRow[]
}

/** The answer of a grant that no such action concerns: one that lists its actions, or an identity client's. */
export const NOTHING_ASKED: AskedActions = { named: [], withheld: [] }

/** Of the actions the application declares, what a client under `ceiling` is asked to be allowed; a pattern names none. */
export function askedActions(declared: readonly AppActionRow[], ceiling: readonly Pick<PermissionEntry, 'action'>[]): AskedActions {
	const asking = declared.filter((row) => row.consent === 'explicit')
	const names = new Set(ceiling.map((permission) => permission.action))
	return { named: asking.filter((row) => names.has(row.action)), withheld: asking.filter((row) => !names.has(row.action)) }
}

/** What the grant keeps of the answer. */
export function storedConsent({ named, withheld }: AskedActions): StoredConsent {
	const stored = (rows: readonly AppActionRow[]) => rows.length === 0 ? null : JSON.stringify(rows.map((row) => row.action))
	return { named_actions: stored(named), withheld_actions: stored(withheld) }
}

/** `rule` for one grant: an action it was given without asks as well, and one it names asks no more. */
export function consentRuleFor(rule: ConsentRule, named: readonly string[], withheld: readonly string[]): ConsentRule {
	return { catalog: rule.catalog, explicit: [...new Set([...rule.explicit, ...withheld])].filter((action) => !named.includes(action)) }
}

/**
 * The consent rule of a grant's next token: what the application asks now, and what the person answered when they gave it.
 * The scopes of the grant say neither, because the installation's configuration decides which actions they name today.
 */
export async function grantConsentRule(
	services: { readonly repositories: Pick<AuthorityRepositories, 'appSchema'> },
	grant: Pick<OAuthGrantRow, 'app' | 'named_actions' | 'withheld_actions'>,
): Promise<ConsentRule> {
	const rule = await services.repositories.appSchema.getConsentRule(grant.app)
	return consentRuleFor(rule, parseJsonStringArray(grant.named_actions ?? '[]'), parseJsonStringArray(grant.withheld_actions ?? '[]'))
}

/** The boxes of a client that takes its scopes whole. A box is named by its place, so the form of a long list stays short. */
export function namedBoxes({ named }: AskedActions): string {
	if (named.length === 0) return ''
	const boxes = named.map((row, at) =>
		`<label class="choice"><input type="checkbox" name="named:${at}" value="yes" required> <span>${
			actionWords(row.action, row.description)
		}</span></label>`
	)
	return `<fieldset><legend>${ASKS_BY_NAME}. This client needs them all</legend>${boxes.join('')}</fieldset>`
}

/** An action with the words the application declares for it. */
export function actionWords(action: string, description: string | null): string {
	return `<code>${escapeHtml(action)}</code>${description === null ? '' : ` ${escapeHtml(description)}`}`
}

/** The button that denies: beside boxes the person has to check it works without them. */
export const denyButton = (boxes: string): string => `<button name="decision" value="deny"${boxes === '' ? '' : ' formnovalidate'}>Deny</button>`

/** The form field that says which answer the page showed, for `sameAsked`. */
export const ASKED_FIELD = 'asked'

export async function askedField(asked: AskedActions): Promise<string> {
	return `<input type="hidden" name="${ASKED_FIELD}" value="${await askedId(asked)}">`
}

/** Whether the application still asks what the page showed: it may have marked an action, or taken a mark away, since. */
export async function sameAsked(asked: AskedActions, posted: string | null | undefined): Promise<boolean> {
	return (posted ?? '') === await askedId(asked)
}

/** Whether the page still says what the application asks, and every box of it was checked. */
export async function allNamed(asked: AskedActions, field: (name: string) => string | null | undefined): Promise<boolean> {
	return await sameAsked(asked, field(ASKED_FIELD)) && asked.named.every((_row, at) => field(`named:${at}`) === 'yes')
}

/** Empty for an application that asks for no name, so its form needs no field. */
export async function askedId({ named, withheld }: AskedActions): Promise<string> {
	if (named.length === 0 && withheld.length === 0) return ''
	return hashToken(JSON.stringify([named, withheld].map((rows) => rows.map((row) => row.action))))
}
