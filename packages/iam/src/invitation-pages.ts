import { type AppPresentation, appQuery } from './app-presentation'
import { catalogFor } from './catalog'
import type { InvitationRow } from './db'
import { emailRequestForm, notMyComputerBox, requestFields } from './email-sign-in-form'
import { escapeHtml } from './html'
import { INVITATION_ACCEPT_PATH } from './membership'
import { htmlPage } from './password-pages'

/** Reads an invitation link's token where people sign in by mail, and changes nothing (ADR-0102). */
export const INVITATION_INSPECT_PATH = '/auth/invitations/inspect'

/**
 * The page an invitation link opens where people sign in by mail. The token is behind the `#`, so the shared script copies
 * it into the form and this page's own posts it to be read, which spends nothing. Without scripts there is nothing to post,
 * so the button shows itself by one.
 */
export function invitationOpenPage(presentation: AppPresentation): Response {
	const pages = catalogFor(presentation.locale).pages
	const text = pages.enterInvitation
	const title = text.title(presentation.displayName)
	return htmlPage({
		locale: presentation.locale,
		brand: presentation.brand,
		title,
		content: `<h1>${escapeHtml(title)}</h1><p>${escapeHtml(text.openText)}</p><noscript><p>${escapeHtml(text.openNoScript)}</p></noscript>
		<form method="post" action="${escapeHtml(`${INVITATION_INSPECT_PATH}${appQuery(presentation)}`)}">
			<input id="action-token" type="hidden" name="token" value="">
			<button type="submit" hidden>${escapeHtml(text.goOn)}</button>
		</form>`,
		script: `actionToken.form.querySelector('button').hidden=false;if(actionToken.value)actionToken.form.submit();`,
	})
}

/** Whom the invitation is for and into what, with the one button that accepts it. A second press of it would find it used. */
export function invitationEnterPage(input: {
	readonly presentation: AppPresentation
	readonly invitation: InvitationRow
	readonly token: string
	/** Where the person lands off IAM (`actionLandingOrigin`); null for IAM's own pages. */
	readonly landingOrigin: string | null
	/** The button opens a login here, so the page asks whether the computer is the person's own. */
	readonly signsIn: boolean
}): Response {
	const { presentation, invitation } = input
	const pages = catalogFor(presentation.locale).pages
	const text = pages.enterInvitation
	const title = text.title(presentation.displayName)
	const greeting = text.greeting({ name: invitation.recipient_name, company: invitation.company_label, appName: presentation.displayName })
	return htmlPage({
		locale: presentation.locale,
		brand: presentation.brand,
		title,
		content: `<h1>${escapeHtml(title)}</h1><p>${escapeHtml(greeting)}</p><p>${escapeHtml(text.enterAs(invitation.email))}</p>
		<form id="enter" method="post" action="${escapeHtml(acceptAction(presentation))}">
			<input type="hidden" name="token" value="${escapeHtml(input.token)}">${input.signsIn ? notMyComputerBox(pages.emailSignIn) : ''}
			<button type="submit">${escapeHtml(text.enter)}</button>
		</form>`,
		formActionOrigin: input.landingOrigin ?? undefined,
		script: `var enter=document.getElementById('enter');enter.addEventListener('submit',function(){enter.querySelector('button').disabled=true;});`,
	})
}

/** This browser is signed in as somebody else: one button signs it out and goes on with the invitation. */
export function invitationOtherAccountPage(input: {
	readonly presentation: AppPresentation
	readonly invitation: InvitationRow
	readonly token: string
}): Response {
	const { presentation } = input
	const pages = catalogFor(presentation.locale).pages
	const title = pages.invitation.otherAccountTitle
	return htmlPage({
		locale: presentation.locale,
		brand: presentation.brand,
		title,
		content: `<h1>${escapeHtml(title)}</h1><p>${escapeHtml(pages.enterInvitation.otherAccountText(input.invitation.email))}</p>
		<form method="post" action="${escapeHtml(acceptAction(presentation))}">
			<input type="hidden" name="token" value="${escapeHtml(input.token)}"><input type="hidden" name="sign_out" value="1">
			<button type="submit">${escapeHtml(pages.enterInvitation.signOutAndContinue)}</button>
		</form>`,
		status: 409,
	})
}

/** Why an invitation link lets nobody in by itself: its mailbox has an account, it was used, or it no longer works. */
export type InvitationMailReason = 'have_account' | 'used' | 'ended'

/**
 * The offer of a sign-in mail in place of an invitation that does not sign in. The mail goes to the invitation's address,
 * which the token stands for; an unknown token (`invitation` null) names none, so the page asks for it.
 */
export function invitationMailPage(input: {
	readonly presentation: AppPresentation
	readonly reason: InvitationMailReason
	readonly invitation: InvitationRow | null
	readonly token: string
}): Response {
	const { presentation, reason, invitation } = input
	const pages = catalogFor(presentation.locale).pages
	const text = pages.enterInvitation
	const [title, body] = reason === 'used'
		? [text.usedTitle, text.usedText]
		: reason === 'have_account' && invitation !== null
		? [text.haveAccountTitle, text.haveAccountText(invitation.email)]
		: [pages.emailSignIn.invalidTitle, text.endedText]
	return htmlPage({
		locale: presentation.locale,
		brand: presentation.brand,
		title,
		content: `<h1>${escapeHtml(title)}</h1><p>${escapeHtml(body)}</p>
		${
			emailRequestForm({
				text: pages.emailSignIn,
				presentation,
				fields: requestFields(
					{ app: presentation.app, returnUrl: null },
					invitation === null ? null : { kind: 'invitation', token: input.token },
					false,
				),
				label: reason === 'ended' ? pages.emailSignIn.requestNew : pages.emailSignIn.submit,
				notMyComputer: false,
				...(invitation === null ? { emailLabel: pages.email } : {}),
			})
		}`,
		status: reason === 'have_account' ? 200 : 400,
	})
}

/** The person is signed in, and the invitation they signed in from was not accepted for a passing reason. */
export function invitationNotAcceptedPage(presentation: AppPresentation): Response {
	const text = catalogFor(presentation.locale).pages.enterInvitation
	return htmlPage({
		locale: presentation.locale,
		brand: presentation.brand,
		title: text.notAcceptedTitle,
		content: `<h1>${escapeHtml(text.notAcceptedTitle)}</h1><p>${escapeHtml(text.notAcceptedText)}</p>`,
		status: 503,
	})
}

function acceptAction(presentation: AppPresentation): string {
	return `${INVITATION_ACCEPT_PATH}${appQuery(presentation)}`
}
