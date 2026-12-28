import { groupedCode } from '@fabrika/auth-core'
import { type AppPresentation, appQuery, localeQuery } from './app-presentation'
import { catalogFor } from './catalog'
import { emailRequestForm, type EmailSignInDestination, notMyComputerBox, type RequestedAddress, requestFields } from './email-sign-in-form'
import { escapeHtml } from './html'
import { htmlPage } from './password-pages'

/** Where the code a person typed is posted, and the two steps of a link: what it is, then using it (ADR-0102). */
export const EMAIL_CODE_PATH = '/auth/email/code'
export const EMAIL_OPEN_PATH = '/auth/email/open'
export const EMAIL_INSPECT_PATH = '/auth/email/inspect'

/** How long the button that asks for another mail waits: most mails arrive sooner. */
const RESEND_AFTER_SECONDS = 30

/**
 * The answer to every request for a sign-in mail, and the form for its code. It is built from what the browser sent and
 * nothing IAM knows, so it says nothing about the address.
 */
export function emailSentPage(input: {
	readonly presentation: AppPresentation
	readonly destination: EmailSignInDestination
	readonly address: RequestedAddress
	readonly notMyComputer: boolean
	/** A code did not sign the person in. Why stays in `auth_log`: a count that is over would say that somebody else asked too. */
	readonly refusedCode?: boolean
}): Response {
	const { presentation, refusedCode = false } = input
	const text = catalogFor(presentation.locale).pages.emailSignIn
	const fields = requestFields(input.destination, input.address, input.notMyComputer)
	return htmlPage({
		locale: presentation.locale,
		brand: presentation.brand,
		title: text.sentTitle,
		content: `<h1>${escapeHtml(text.sentTitle)}</h1>${refusedCode ? alert(text.refusedCode) : ''}<p>${escapeHtml(text.sentText)}</p>
		<form method="post" action="${escapeHtml(`${EMAIL_CODE_PATH}${localeQuery(presentation)}`)}">
			${fields}
			<label>${
			escapeHtml(text.codeLabel)
		}<input name="code" type="text" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9\\s]*" maxlength="24" spellcheck="false" required autofocus></label>
			<button type="submit">${escapeHtml(text.codeSubmit)}</button>
		</form>
		<hr>${emailRequestForm({ text, presentation, fields, label: text.resend, id: 'resend' })}`,
		status: refusedCode ? 401 : 200,
		formActionOrigin: input.destination.origin ?? undefined,
		script:
			`var resend=document.querySelector('#resend button');if(resend){resend.disabled=true;setTimeout(function(){resend.disabled=false;},${RESEND_AFTER_SECONDS}000);}`,
	})
}

/**
 * The page a mailed link opens. It holds nothing yet: the token is behind the `#`, so the shared script copies it into the
 * form and this page's own posts it to be read, which spends nothing. Without scripts there is nothing to post, so the
 * button shows itself by one.
 */
export function emailOpenPage(presentation: AppPresentation): Response {
	const pages = catalogFor(presentation.locale).pages
	const text = pages.emailSignIn
	const title = pages.signIn.title(presentation.displayName)
	return htmlPage({
		locale: presentation.locale,
		brand: presentation.brand,
		title,
		content: `<h1>${escapeHtml(title)}</h1><p>${escapeHtml(text.openText)}</p><noscript><p>${escapeHtml(text.openNoScript)}</p></noscript>
		<form method="post" action="${escapeHtml(`${EMAIL_INSPECT_PATH}${appQuery(presentation)}`)}">
			<input id="action-token" type="hidden" name="token" value="">
			<button type="submit" hidden>${escapeHtml(text.openSubmit)}</button>
		</form>`,
		script: `actionToken.form.querySelector('button').hidden=false;if(actionToken.value)actionToken.form.submit();`,
	})
}

/** What a link would do, before it does: whom it signs in and, away from the browser that asked, who asked and the code. */
export function emailConfirmPage(input: {
	readonly presentation: AppPresentation
	readonly destination: EmailSignInDestination
	readonly token: string
	readonly address: string
	/** Who asked for the mail: this browser, another one, whose code the page shows, or nobody, for a link an administrator sent. */
	readonly asked: 'here' | 'nobody' | { readonly from: string | null; readonly minutesAgo: number; readonly code: string }
	/** The login this browser holds, which the new one ends; null when it holds none. */
	readonly ends: { readonly samePerson: boolean; readonly label: string } | null
}): Response {
	const { presentation, ends } = input
	const elsewhere = typeof input.asked === 'string' ? null : input.asked
	const pages = catalogFor(presentation.locale).pages
	const text = pages.emailSignIn
	const title = pages.signIn.title(presentation.displayName)
	const asked = elsewhere === null ? '' : `<p>${escapeHtml(text.requested(elsewhere.from, elsewhere.minutesAgo))}</p>`
	const ending = ends === null ? '' : `<p>${escapeHtml(ends.samePerson ? text.endsOwnLogin : text.endsLoginOf(ends.label))}</p>`
	const other = elsewhere === null
		? ''
		: `<hr><p>${escapeHtml(text.otherBrowser)}</p><p><strong>${escapeHtml(groupedCode(elsewhere.code))}</strong></p>`
	return htmlPage({
		locale: presentation.locale,
		brand: presentation.brand,
		title,
		content: `<h1>${escapeHtml(title)}</h1><p>${escapeHtml(text.confirmAs)} <strong>${escapeHtml(input.address)}</strong>.</p>${ending}${asked}
		<form method="post" action="${escapeHtml(`${EMAIL_OPEN_PATH}${appQuery(presentation)}`)}">
			<input type="hidden" name="token" value="${escapeHtml(input.token)}">
			${input.asked === 'here' ? '' : notMyComputerBox(text)}
			<button type="submit">${escapeHtml(text.confirmSubmit)}</button>
		</form>${other}`,
		formActionOrigin: input.destination.origin ?? undefined,
	})
}

/** A link that signs nobody in any more, with the way to a new one: `address` is null where the page must ask for it. */
export function emailInvalidLinkPage(input: {
	readonly presentation: AppPresentation
	readonly destination: EmailSignInDestination
	readonly address: RequestedAddress | null
	/** What the person said of this computer already: the box is theirs to change. */
	readonly notMyComputer: boolean
}): Response {
	const { presentation } = input
	const pages = catalogFor(presentation.locale).pages
	const text = pages.emailSignIn
	return htmlPage({
		locale: presentation.locale,
		brand: presentation.brand,
		title: text.invalidTitle,
		content: `<h1>${escapeHtml(text.invalidTitle)}</h1><p>${escapeHtml(text.invalidText)}</p>
		${
			emailRequestForm({
				text,
				presentation,
				fields: requestFields(input.destination, input.address, false),
				label: text.requestNew,
				notMyComputer: input.notMyComputer,
				...(input.address === null ? { emailLabel: pages.email } : {}),
			})
		}`,
		status: 400,
	})
}

function alert(value: string): string {
	return `<p role="alert" class="error">${escapeHtml(value)}</p>`
}
