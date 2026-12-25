// The boxes of a consent page whose client takes its scopes whole: one for each action the application asks a person to
// allow by name (ADR-0109), and all of them needed. An agent's page has boxes of its own, where a person may leave one out.

import type { PermissionEntry } from '@fabrika/auth-core'
import { escapeHtml } from './html'
import { hashToken } from './secret'
import type { Services } from './services'

export const ASKS_BY_NAME = 'The application asks you to allow these one by one'

export const NOT_ALL_NAMED =
	'The application asks you to allow some of these actions one by one. Go back, load the page again and check them, or deny the request.'

/** The actions the scopes name that the application asks a person to allow by name; a pattern names none. */
export async function namedActions(services: Services, app: string, ceiling: readonly Pick<PermissionEntry, 'action'>[]): Promise<string[]> {
	const { explicit } = await services.repositories.appSchema.getConsentRule(app)
	return explicit.filter((action) => ceiling.some((permission) => permission.action === action)).sort()
}

/** A box is named by its place in the list, so the form of a long list stays short, and `named` says which list that is. */
export async function namedBoxes(actions: readonly string[]): Promise<string> {
	if (actions.length === 0) return ''
	const boxes = actions.map((action, at) =>
		`<label class="choice"><input type="checkbox" name="named:${at}" value="yes" required> <span><code>${escapeHtml(action)}</code></span></label>`
	)
	return `<input type="hidden" name="named" value="${await listId(actions)}"><fieldset><legend>${ASKS_BY_NAME}. This client needs them all</legend>${
		boxes.join('')
	}</fieldset>`
}

/** The button that denies: beside boxes the person has to check it works without them. */
export const denyButton = (boxes: string): string => `<button name="decision" value="deny"${boxes === '' ? '' : ' formnovalidate'}>Deny</button>`

/** Whether every box was checked, and the list is still the one the page showed: the application may have asked for more. */
export async function allNamed(actions: readonly string[], field: (name: string) => string | null | undefined): Promise<boolean> {
	if (actions.length === 0) return true
	return field('named') === await listId(actions) && actions.every((_action, at) => field(`named:${at}`) === 'yes')
}

const listId = (actions: readonly string[]): Promise<string> => hashToken(actions.join(' '))
