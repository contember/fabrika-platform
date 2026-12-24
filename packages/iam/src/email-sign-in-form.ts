import { type AppPresentation, localeQuery } from './app-presentation'
import type { PageText } from './catalog'
import { escapeHtml } from './html'

/** Where every form that asks for a sign-in mail posts (ADR-0102). */
export const EMAIL_START_PATH = '/auth/email/start'

/** Asks IAM's sign-in page for the address field although the browser knows a person. */
export const OTHER_ADDRESS_PARAM = 'another_address'

/**
 * Where a sign-in by mail lands, as its pages carry it. Every use reads `app` and `returnUrl` against the return-origin
 * registry again, so a form is never a permission.
 */
export interface EmailSignInDestination {
	/** The URL the sign-in lands on. */
	readonly landing: string
	readonly app: string | null
	/** An address the application registered the origin of, one on IAM's own origin, or null for the landing. */
	readonly returnUrl: string | null
	/** The one origin off IAM the sign-in's 302 goes to, which the page's `form-action` admits; null for none. */
	readonly origin: string | null
}

/** Whose mailbox a request asks for: typed, the person this browser already signed in, or the one an old link or an invitation was for. */
export type RequestedAddress =
	| { readonly kind: 'typed'; readonly email: string }
	| { readonly kind: 'known' }
	| { readonly kind: 'link'; readonly token: string }
	| { readonly kind: 'invitation'; readonly token: string }

/** The hidden fields that ask for the same mail again; a null `address` leaves it to the form's own field. */
export function requestFields(
	destination: Pick<EmailSignInDestination, 'app' | 'returnUrl'>,
	address: RequestedAddress | null,
	notMyComputer: boolean,
): string {
	const fields: [string, string][] = [['redirect', destination.returnUrl ?? '']]
	if (destination.app !== null) fields.push(['app', destination.app])
	if (address?.kind === 'typed') fields.push(['email', address.email])
	if (address?.kind === 'known') fields.push(['known', '1'])
	if (address?.kind === 'link') fields.push(['token', address.token])
	if (address?.kind === 'invitation') fields.push(['invitation', address.token])
	if (notMyComputer) fields.push(['ephemeral', '1'])
	return fields.map(([name, value]) => `<input type="hidden" name="${name}" value="${escapeHtml(value)}">`).join('')
}

/** The form that asks for a sign-in mail, on every page that offers one. */
export function emailRequestForm(input: {
	readonly text: PageText['emailSignIn']
	readonly presentation: AppPresentation
	readonly fields: string
	readonly label: string
	/** Asks for the address under this label. */
	readonly emailLabel?: string
	/** Asks whether the computer is the person's own, checked or not; left out where `fields` or the browser's memory answers. */
	readonly notMyComputer?: boolean
	/** The address this browser signed in before, masked. */
	readonly masked?: string
	readonly id?: string
}): string {
	const { text } = input
	const address = input.emailLabel === undefined
		? ''
		: `<label>${
			escapeHtml(input.emailLabel)
		}<input name="email" type="email" autocomplete="username" inputmode="email" maxlength="254" required></label>`
	const known = input.masked === undefined ? '' : `<p><strong>${escapeHtml(input.masked)}</strong></p>`
	return `<form${input.id === undefined ? '' : ` id="${input.id}"`} method="post" action="${
		escapeHtml(`${EMAIL_START_PATH}${localeQuery(input.presentation)}`)
	}">
			${input.fields}${known}${address}${input.notMyComputer === undefined ? '' : notMyComputerBox(text, input.notMyComputer)}
			<button type="submit">${escapeHtml(input.label)}</button>
		</form>`
}

/** "This is not my computer", as a form's own field. */
export function notMyComputerBox(text: PageText['emailSignIn'], checked = false): string {
	return `<label class="choice"><input type="checkbox" name="ephemeral" value="1"${checked ? ' checked' : ''}>${
		escapeHtml(text.notMyComputer)
	}</label>`
}

/** `p•••@example.com`: enough for the person to know their own address, on a screen others may see. */
export function maskedAddress(email: string): string {
	const at = email.lastIndexOf('@')
	return `${Array.from(email.slice(0, at))[0] ?? ''}•••${email.slice(at)}`
}
