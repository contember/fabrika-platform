import type { Locale, OidcPresentation } from '@fabrika/auth-core'
import type { InstallationBrand } from '@fabrika/proxy-core/brand'
import { PAGE_STYLE, pageBody, WORKSPACE_STYLE, workspaceBody } from '@fabrika/proxy-core/page-style'
import { type AppPresentation, appQuery, landingUrl, localeQuery } from './app-presentation'
import type { AuthFailure } from './auth/failure'
import type { Handoff } from './auth/handoff'
import { catalogFor, type PageText } from './catalog'
import { emailRequestForm, OTHER_ADDRESS_PARAM, requestFields } from './email-sign-in-form'
import { escapeHtml } from './html'
import { MICROSOFT_MARK, showsMicrosoftMark } from './microsoft-sign-in'
import { SELECT_ACCOUNT_PROMPT } from './oidc'
import { PASSWORD_MAX_CODE_POINTS, type PasswordProblem } from './password-policy'
import { MAX_TERMINAL_LABEL_LENGTH } from './terminals'

/** What the sign-in page offers of signing in by mail. */
export interface LoginPageEmail {
	/** The masked address of the person this browser signed in before; null asks for one. */
	readonly known: string | null
	/** The address the person typed is none. */
	readonly invalidAddress?: boolean
	/** What they said of this computer with it. */
	readonly notMyComputer?: boolean
}

/** Where a sign-in continues, whichever way the person proves who they are. */
export interface SignInDestination {
	readonly presentation: AppPresentation
	/** An address on IAM's own origin, or a handoff's destination; null lands on the installation's landing. */
	readonly redirect: string | null
	/** After a sign-out: the single sign-on link asks the IdP which account (`selectsAccount`). */
	readonly selectAccount?: boolean
	/** The app this login is a handoff for (ADR-0022); absent for a plain IAM login. */
	readonly app?: string
	readonly handoffState?: string
	readonly handoffChallenge?: string
}

/** The destination as a query, for a link to another way to sign in or to the sign-in page itself. */
function destinationQuery(input: SignInDestination): string {
	const handoff = input.app === undefined
		? ''
		: `&app=${encodeURIComponent(input.app)}&state=${encodeURIComponent(input.handoffState ?? '')}&code_challenge=${
			encodeURIComponent(input.handoffChallenge ?? '')
		}`
	return `redirect=${encodeURIComponent(input.redirect ?? '')}${handoff}`
}

/**
 * The single sign-on link of a sign-in. Its handoff is re-validated against the registered origins on the way back in:
 * a link is never trusted.
 */
function oidcStartUrl(input: SignInDestination): string {
	return `/auth/oidc/start?${signInQuery(input)}`
}

/** The sign-in page of the same sign-in, with every way to sign in. A path on IAM's own origin, re-validated like the link above. */
function signInUrl(input: SignInDestination): string {
	return `/auth/login?${signInQuery(input)}`
}

function signInQuery(input: SignInDestination): string {
	return `${destinationQuery(input)}${localeQuery(input.presentation).replace('?', '&')}${
		input.selectAccount === true ? `&prompt=${SELECT_ACCOUNT_PROMPT}` : ''
	}`
}

export function loginPage(
	input: SignInDestination & {
		readonly passwordEnabled: boolean
		/** The identity provider and how the page offers it (`parseOidcPresentation`); null while OIDC is off. */
		readonly oidc: (OidcPresentation & { readonly microsoft: boolean }) | null
		readonly forgotEnabled: boolean
		/** Signing in by mail, while it is on (ADR-0102): offered first. */
		readonly email?: LoginPageEmail | null
		/**
		 * The ORIGIN off IAM the submission answers its 302 with: the handoff destination's, or the console's
		 * for a login with no return address. Chromium applies `form-action` to the REDIRECT a submission
		 * answers with, not only to the action, so `'self'` alone silently blocks the 302 to
		 * `<app>/__fabrika/auth/callback` — the login succeeds, a code is issued and spent, and the browser
		 * never leaves this page. Measured in Chromium 149. The value is a REGISTERED return origin, never
		 * the request's, so widening the directive cannot widen where a browser may be sent.
		 */
		readonly redirectOrigin?: string
		readonly invalidCredentials?: boolean
	},
): Response {
	const text = catalogFor(input.presentation.locale).pages
	// The handoff rides both continuations so a form post and an SSO detour end in the same one.
	const oidcUrl = oidcStartUrl(input)
	// The reader's own language rides both too, so a refused password and a refused SSO start keep speaking it.
	const locale = localeQuery(input.presentation)
	// So does the account choice after a sign-out: a refused password keeps it for the single sign-on link.
	const prompt = input.selectAccount === true ? `prompt=${SELECT_ACCOUNT_PROMPT}` : ''
	const action = `/auth/login${locale}${prompt === '' ? '' : `${locale === '' ? '?' : '&'}${prompt}`}`
	const title = text.signIn.title(input.presentation.displayName)
	const password = `<form method="post" action="${escapeHtml(action)}">
			<input type="hidden" name="redirect" value="${escapeHtml(input.redirect ?? '')}">
			${input.app === undefined ? '' : `<input type="hidden" name="app" value="${escapeHtml(input.app)}">`}
			${input.handoffState === undefined ? '' : `<input type="hidden" name="state" value="${escapeHtml(input.handoffState)}">`}
			${input.handoffChallenge === undefined ? '' : `<input type="hidden" name="code_challenge" value="${escapeHtml(input.handoffChallenge)}">`}
			<label>${escapeHtml(text.email)}<input name="email" type="email" autocomplete="username" inputmode="email" required></label>
			${passwordInput(text, 'password', text.signIn.password, 'current-password')}
			<button type="submit">${escapeHtml(text.signIn.submit)}</button>
		</form>
		${
		input.forgotEnabled
			? `<p><a href="${escapeHtml(`/auth/forgot-password${appQuery(input.presentation)}`)}">${escapeHtml(text.signIn.forgot)}</a></p>`
			: ''
	}
		`
	const page = `/auth/login?${destinationQuery(input)}${prompt === '' ? '' : `&${prompt}`}`
	const email = input.email == null ? '' : emailSection(input, input.email, page)
	const problem = input.invalidCredentials === true
		? text.signIn.invalidCredentials
		: input.email?.invalidAddress === true
		? text.emailSignIn.invalidAddress
		: undefined
	const [look, mark] = input.oidc !== null && showsMicrosoftMark(input.oidc) ? ['button microsoft', MICROSOFT_MARK] : ['button', '']
	const button = input.oidc === null
		? ''
		: `<a class="${look}" href="${escapeHtml(oidcUrl)}">${mark}${escapeHtml(text.signIn.singleSignOn(input.oidc.displayName))}</a>`
	// The provider first: its button is the page's constructive step, and the password form is folded under it. `<details>`
	// unfolds without a script; a refused password comes back unfolded, with what was wrong right over the form.
	const refused = input.invalidCredentials === true
	const summary = `<summary>${escapeHtml(text.signIn.withPassword)}</summary>`
	const folded = `<details${refused ? ' open' : ''}>${summary}${refused ? message(problem) : ''}${password}</details>`
	const otherwise = `${email === '' ? '' : `<hr>${email}`}${input.passwordEnabled ? folded : ''}`
	const choices = input.oidc?.first === true
		? `${refused ? '' : message(problem)}<p class="actions">${button}</p><div class="otherwise">${otherwise}</div>`
		: `${message(problem)}
		${email}${email !== '' && input.passwordEnabled ? '<hr>' : ''}${input.passwordEnabled ? password : ''}${
			button === '' ? '' : `<hr><p>${button}</p>`
		}`
	return htmlPage({
		locale: input.presentation.locale,
		brand: input.presentation.brand,
		title,
		content: `<h1>${escapeHtml(title)}</h1>${choices}`,
		status: input.invalidCredentials === true ? 401 : input.email?.invalidAddress === true ? 400 : 200,
		formActionOrigin: input.redirectOrigin,
	})
}

/** The sign-in page's first form: the address this browser knows, with the way to another one, or a field for it. */
function emailSection(
	input: { readonly presentation: AppPresentation; readonly redirect: string | null; readonly app?: string },
	email: LoginPageEmail,
	page: string,
): string {
	const pages = catalogFor(input.presentation.locale).pages
	const text = pages.emailSignIn
	const destination = { app: input.app ?? null, returnUrl: input.redirect }
	if (email.known === null) {
		return emailRequestForm({
			text,
			presentation: input.presentation,
			fields: requestFields(destination, null, false),
			label: text.submit,
			emailLabel: pages.email,
			notMyComputer: email.notMyComputer === true,
		})
	}
	const other = `${page}&${OTHER_ADDRESS_PARAM}=1${localeQuery(input.presentation).replace('?', '&')}`
	return `${
		emailRequestForm({
			text,
			presentation: input.presentation,
			fields: requestFields(destination, { kind: 'known' }, false),
			label: text.submit,
			masked: email.known,
		})
	}<p><a href="${escapeHtml(other)}">${escapeHtml(text.otherAddress)}</a></p>`
}

/** Where the account question posts its answer, with the handoff's fields and a `decision`. */
export const ACCOUNT_CHOICE_PATH = '/auth/login/account'

/**
 * The question a handoff asks a browser already signed in here, before its login is used for an application it has
 * not chosen yet. Both answers post the handoff back, and the POST reads it again: the form is a hint, never a
 * permission. Continuing answers a 302 to the application's callback, so `form-action` admits `redirectOrigin`, the
 * handoff's registered origin (`loginDestinationFields`).
 */
export function chooseAccountPage(input: {
	readonly presentation: AppPresentation
	/** The signed-in principal's label. */
	readonly label: string
	readonly handoff: Handoff
	readonly redirectOrigin?: string
}): Response {
	const text = catalogFor(input.presentation.locale).pages.chooseAccount
	const title = text.title(input.presentation.displayName)
	const { handoff } = input
	return htmlPage({
		locale: input.presentation.locale,
		brand: input.presentation.brand,
		title,
		content: `<h1>${escapeHtml(title)}</h1><p>${escapeHtml(text.signedInAs)} <strong>${escapeHtml(input.label)}</strong>.</p>
		<form method="post" action="${escapeHtml(`${ACCOUNT_CHOICE_PATH}${localeQuery(input.presentation)}`)}">
			<input type="hidden" name="app" value="${escapeHtml(handoff.app)}">
			<input type="hidden" name="redirect" value="${escapeHtml(handoff.returnUrl)}">
			<input type="hidden" name="state" value="${escapeHtml(handoff.state)}">
			<input type="hidden" name="code_challenge" value="${escapeHtml(handoff.challenge)}">
			<button type="submit" name="decision" value="continue">${escapeHtml(text.continueAs(input.label))}</button>
			<button type="submit" name="decision" value="another">${escapeHtml(text.another)}</button>
		</form>
		<p>${escapeHtml(text.anotherNote)}</p>`,
		formActionOrigin: input.redirectOrigin,
	})
}

/**
 * The recovery form, and the page its POST answers. The form posts back with the link's `?app=`, so the action it may
 * issue keeps the application; the way back is the application's address when it has one, otherwise IAM's sign-in.
 */
export function forgotPasswordPage(input: { readonly presentation: AppPresentation; readonly sent?: boolean }): Response {
	const { presentation } = input
	const text = catalogFor(presentation.locale).pages
	const back = landingUrl(presentation) ?? `/auth/login${localeQuery(presentation)}`
	const content = input.sent === true
		? `<h1>${escapeHtml(text.forgot.sentTitle)}</h1><p>${escapeHtml(text.forgot.sentText)}</p><p><a href="${escapeHtml(back)}">${
			escapeHtml(text.forgot.back)
		}</a></p>`
		: `<h1>${escapeHtml(text.forgot.title)}</h1><p>${escapeHtml(text.forgot.intro(presentation.displayName))}</p>
		<form method="post" action="${escapeHtml(`/auth/forgot-password${appQuery(presentation)}`)}">
			<label>${escapeHtml(text.email)}<input name="email" type="email" autocomplete="username" inputmode="email" required></label>
			<button type="submit">${escapeHtml(text.forgot.submit)}</button>
		</form>`
	return htmlPage({
		locale: presentation.locale,
		brand: presentation.brand,
		title: input.sent === true ? text.forgot.sentTitle : text.forgot.title,
		content,
	})
}

/**
 * The page an action link opens. Its form posts back with the link's `?app=`, so a refusal speaks the same language;
 * the completed action lands on `landingOrigin`, which `form-action` therefore admits.
 */
export function setPasswordPage(input: {
	readonly presentation: AppPresentation
	/** Where the completed action lands off IAM (`actionLandingOrigin`); null for IAM's own sign-in page. */
	readonly landingOrigin: string | null
	readonly token?: string
	readonly purpose: 'enrollment' | 'reset'
	/** The installation's minimum (`passwordMinLength`), which the rule and a refusal state. */
	readonly minLength: number
	readonly problem?: PasswordProblem
}): Response {
	const { presentation } = input
	const text = catalogFor(presentation.locale).pages
	const title = text.setPassword.title(input.purpose)
	const path = input.purpose === 'enrollment' ? '/auth/password/enroll' : '/auth/password/reset'
	const problem = input.problem === undefined ? undefined : text.setPassword.problem(input.problem, input.minLength, PASSWORD_MAX_CODE_POINTS)
	return htmlPage({
		locale: presentation.locale,
		brand: presentation.brand,
		title,
		content: `<h1>${escapeHtml(title)}</h1>${message(problem)}<p>${
			escapeHtml(text.setPassword.rule(input.minLength, PASSWORD_MAX_CODE_POINTS))
		}</p><p>${escapeHtml(text.setPassword.shared(presentation.displayName))}</p>
		<form method="post" action="${escapeHtml(`${path}${appQuery(presentation)}`)}">
			<input id="action-token" type="hidden" name="token" value="${escapeHtml(input.token ?? '')}">
			${passwordInput(text, 'password', text.setPassword.newPassword, 'new-password')}
			<button type="submit">${escapeHtml(title)}</button>
		</form>`,
		status: input.problem === undefined ? 200 : 400,
		formActionOrigin: input.landingOrigin ?? undefined,
	})
}

/**
 * The same-origin confirmation that `GET /auth/logout` renders. Signing out is a state change, so it
 * only happens on a POST that passes the origin check; this keeps the link usable and lives here
 * because `htmlPage` (and its CSP) is what every browser-facing IAM page is built from.
 */
export function logoutPage(input: {
	/** An address on IAM's own origin; null signs out to the installation's landing. */
	readonly redirect: string | null
	/** The console's origin when the sign-out lands there, which `form-action` therefore admits. */
	readonly landingOrigin: string | null
	/** The installation's logo (`installationBrand`), or null for the fabrika mark. */
	readonly brand: InstallationBrand | null
	/** The reader's language (`readerLocale`): the sign-out names no application. */
	readonly locale: Locale
}): Response {
	const text = catalogFor(input.locale).pages
	const query = input.redirect === null ? '' : `?redirect=${encodeURIComponent(input.redirect)}`
	return htmlPage({
		locale: input.locale,
		brand: input.brand,
		title: text.logout.title,
		content: `<h1>${escapeHtml(text.logout.title)}</h1><p>${escapeHtml(text.logout.text)}</p>
		<form method="post" action="${escapeHtml(`/auth/logout${query}`)}">
			<button type="submit">${escapeHtml(text.logout.submit)}</button>
		</form>`,
		formActionOrigin: input.landingOrigin ?? undefined,
	})
}

/**
 * What a sign-out whose return is IAM's sign-in for an application answers: a link to it, not a 302. The sign-in may leave IAM at once (to
 * the IdP, or a terminal's identification page), and a browser applies the sign-out form's `form-action 'self'` to every
 * redirect its submission follows; a link the person follows is a new navigation.
 */
export function signedOutPage(input: {
	/** IAM's sign-in, on IAM's own origin (`safeRedirect`). */
	readonly signIn: string
	readonly brand: InstallationBrand | null
	readonly locale: Locale
}): Response {
	const text = catalogFor(input.locale).pages.logout
	return htmlPage({
		locale: input.locale,
		brand: input.brand,
		title: text.signedOutTitle,
		content: `<h1>${escapeHtml(text.signedOutTitle)}</h1><p>${escapeHtml(text.signedOutText)}</p>
		<p><a class="button" href="${escapeHtml(input.signIn)}">${escapeHtml(text.continue)}</a></p>`,
	})
}

/** Where an administrator enrols the browser it uses as a terminal (ADR-0067). */
export const TERMINAL_ENROL_PATH = '/auth/terminals/enroll'

/** The enrolment form. It names no application, so it speaks the reader's language (`readerLocale`). */
export function terminalEnrolPage(
	input: { readonly brand: InstallationBrand | null; readonly locale: Locale; readonly labelProblem?: boolean },
): Response {
	const text = catalogFor(input.locale).pages.terminal
	return htmlPage({
		locale: input.locale,
		brand: input.brand,
		title: text.enrolTitle,
		content: `<h1>${escapeHtml(text.enrolTitle)}</h1>${
			message(input.labelProblem === true ? text.labelProblem(MAX_TERMINAL_LABEL_LENGTH) : undefined)
		}<p>${escapeHtml(text.enrolText)}</p>
		<form method="post" action="${TERMINAL_ENROL_PATH}">
			<label>${escapeHtml(text.label)}<input name="label" type="text" maxlength="${MAX_TERMINAL_LABEL_LENGTH}" autocomplete="off" required></label>
			<button type="submit">${escapeHtml(text.submit)}</button>
		</form>`,
		status: input.labelProblem === true ? 400 : 200,
	})
}

/** What an enrolled browser shows: the administrator is signed out and the terminal is named. */
export function terminalEnrolledPage(label: string, brand: InstallationBrand | null, locale: Locale): Response {
	const text = catalogFor(locale).pages.terminal
	return htmlPage({
		locale,
		brand,
		title: text.enrolledTitle,
		content: `<h1>${escapeHtml(text.enrolledTitle)}</h1><p>${escapeHtml(text.enrolledText(label))}</p>`,
	})
}

/** A refused browser-facing auth request, in the request's language and with its status. */
export function authFailurePage(presentation: AppPresentation, failure: AuthFailure, status: number): Response {
	const text = catalogFor(presentation.locale).pages.failure
	return htmlPage({
		locale: presentation.locale,
		brand: presentation.brand,
		title: text.title,
		content: `<h1>${escapeHtml(text.title)}</h1><p>${escapeHtml(text.text(failure))}</p>`,
		status,
	})
}

/**
 * Signing in through the identity provider did not work. The page says so in IAM's own words, never the provider's, and
 * its link opens the sign-in page of the same sign-in, where any other method is. A link and no redirect: with single
 * sign-on alone that page goes to the provider again, and a redirect would loop.
 */
export function singleSignOnFailedPage(input: SignInDestination, failure: AuthFailure, status: number): Response {
	const { failure: text, forgot } = catalogFor(input.presentation.locale).pages
	return htmlPage({
		locale: input.presentation.locale,
		brand: input.presentation.brand,
		title: text.singleSignOnTitle,
		content: `<h1>${escapeHtml(text.singleSignOnTitle)}</h1><p>${escapeHtml(text.text(failure))}</p><p class="actions"><a class="button" href="${
			escapeHtml(signInUrl(input))
		}">${escapeHtml(forgot.back)}</a></p>`,
		status,
	})
}

/**
 * An account the installation's required claims refuse (`OIDC_REQUIRED_CLAIMS`): the same sign-in, with another account.
 * `otherMethods` adds the way back to the sign-in page; with single sign-on alone it would lead where the first link does.
 */
export function wrongAccountPage(input: Omit<SignInDestination, 'selectAccount'> & { readonly otherMethods: boolean }): Response {
	const { wrongAccount: text, forgot } = catalogFor(input.presentation.locale).pages
	const back = input.otherMethods
		? `<p><a href="${escapeHtml(signInUrl({ ...input, selectAccount: true }))}">${escapeHtml(forgot.back)}</a></p>`
		: ''
	return htmlPage({
		locale: input.presentation.locale,
		brand: input.presentation.brand,
		title: text.title,
		content: `<h1>${escapeHtml(text.title)}</h1><p>${escapeHtml(text.text)}</p><p><a class="button" href="${
			escapeHtml(oidcStartUrl({ ...input, selectAccount: true }))
		}">${escapeHtml(text.another)}</a></p>${back}`,
		status: 403,
	})
}

export function invalidActionPage(presentation: AppPresentation): Response {
	const text = catalogFor(presentation.locale).pages
	return htmlPage({
		locale: presentation.locale,
		brand: presentation.brand,
		title: text.invalidLink.title,
		content: `<h1>${escapeHtml(text.invalidLink.title)}</h1><p>${escapeHtml(text.invalidLink.text)}</p><p><a href="${
			escapeHtml(`/auth/forgot-password${appQuery(presentation)}`)
		}">${escapeHtml(text.invalidLink.requestNew)}</a></p>`,
		status: 400,
	})
}

/**
 * The page an invitation link opens. The one-time token rides in the fragment and the script copies it into the form,
 * which posts back with the link's `?app=`; an accepted invitation lands on the application's registered origin, which
 * `form-action` therefore admits.
 */
export function invitationPage(presentation: AppPresentation): Response {
	const text = catalogFor(presentation.locale).pages
	return htmlPage({
		locale: presentation.locale,
		brand: presentation.brand,
		title: text.invitation.title,
		content: `<h1>${escapeHtml(text.invitation.title)}</h1><p>${escapeHtml(text.invitation.text)}</p>
		<form method="post" action="${escapeHtml(`/auth/invitations/accept${appQuery(presentation)}`)}">
			<input id="action-token" type="hidden" name="token" value="">
			<button type="submit">${escapeHtml(text.invitation.submit)}</button>
		</form>`,
		formActionOrigin: presentation.landing ?? undefined,
	})
}

/**
 * The answer to accepting an invitation that creates its principal: choose the password of the new account. The token
 * rides in the form as on `setPasswordPage`, and the form posts back to the invitation with the application's `?app=`;
 * the accepted invitation lands on `landingOrigin`, which `form-action` therefore admits.
 */
export function invitationPasswordPage(input: {
	readonly presentation: AppPresentation
	/** Where the new account lands off IAM (`actionLandingOrigin`); null for IAM's own sign-in page. */
	readonly landingOrigin: string | null
	readonly token: string
	/** The invited mailbox, which the new account signs in with. */
	readonly address: string
	/** The installation's minimum (`passwordMinLength`), which the rule and a refusal state. */
	readonly minLength: number
	readonly problem?: PasswordProblem
}): Response {
	const { presentation } = input
	const text = catalogFor(presentation.locale).pages
	const problem = input.problem === undefined ? undefined : text.setPassword.problem(input.problem, input.minLength, PASSWORD_MAX_CODE_POINTS)
	return htmlPage({
		locale: presentation.locale,
		brand: presentation.brand,
		title: text.invitation.createTitle,
		content: `<h1>${escapeHtml(text.invitation.createTitle)}</h1>${message(problem)}<p>${escapeHtml(text.invitation.createText(input.address))}</p><p>${
			escapeHtml(text.setPassword.rule(input.minLength, PASSWORD_MAX_CODE_POINTS))
		}</p><p>${escapeHtml(text.setPassword.shared(presentation.displayName))}</p>
		<form method="post" action="${escapeHtml(`/auth/invitations/accept${appQuery(presentation)}`)}">
			<input id="action-token" type="hidden" name="token" value="${escapeHtml(input.token)}">
			<input type="email" name="username" value="${escapeHtml(input.address)}" autocomplete="username" readonly hidden>
			${passwordInput(text, 'password', text.setPassword.newPassword, 'new-password')}
			<button type="submit">${escapeHtml(text.invitation.createSubmit)}</button>
		</form>`,
		status: input.problem === undefined ? 200 : 400,
		formActionOrigin: input.landingOrigin ?? undefined,
	})
}

/** An outcome of accepting an invitation. `signIn` adds the way back for a browser with no session here. */
export function invitationOutcomePage(
	input: {
		readonly presentation: AppPresentation
		readonly title: (text: PageText['invitation']) => string
		readonly text: (text: PageText['invitation']) => string
		readonly status: number
		readonly signIn?: string
		/** IAM's sign-out page, which asks before it signs out. */
		readonly signOut?: string
		/** Where a person already signed in was going. */
		readonly goOn?: string
	},
): Response {
	const pages = catalogFor(input.presentation.locale).pages
	const text = pages.invitation
	const title = input.title(text)
	const signIn = input.signIn === undefined ? '' : `<p><a class="button" href="${escapeHtml(input.signIn)}">${escapeHtml(text.signIn)}</a></p>`
	const signOut = input.signOut === undefined ? '' : `<p><a class="button" href="${escapeHtml(input.signOut)}">${escapeHtml(text.signOut)}</a></p>`
	const goOn = input.goOn === undefined
		? ''
		: `<p><a class="button" href="${escapeHtml(input.goOn)}">${escapeHtml(pages.enterInvitation.goOn)}</a></p>`
	return htmlPage({
		locale: input.presentation.locale,
		brand: input.presentation.brand,
		title,
		content: `<h1>${escapeHtml(title)}</h1><p>${escapeHtml(input.text(text))}</p>${signIn}${signOut}${goOn}`,
		status: input.status,
	})
}

function passwordInput(text: PageText, name: string, label: string, autocomplete: 'current-password' | 'new-password'): string {
	return `<label>${
		escapeHtml(label)
	}<span class="password"><input id="${name}" name="${name}" type="password" autocomplete="${autocomplete}" required><button type="button" data-show="${name}" data-label-show="${
		escapeHtml(text.showPassword)
	}" data-label-hide="${escapeHtml(text.hidePassword)}">${escapeHtml(text.showPassword)}</button></span></label>`
}

function message(value: string | undefined): string {
	return value === undefined ? '' : `<p role="alert" class="error">${escapeHtml(value)}</p>`
}

/**
 * `formActionOrigin` widens `form-action` by exactly one origin: the login page's handoff destination, or the
 * registered origin an action or an invitation page lands on. It must already be an origin (scheme + host + optional
 * port) that `normalizeOrigin` admitted, which refuses every character that would end or widen the directive; the
 * registry stores only its output, and `presentationFor` checks a stored origin again.
 *
 * `brand` is required, so no page forgets the installation's logo; null draws the fabrika mark. The logo is an `<img>`
 * of a `data:` URI, which is all `img-src data:` admits: an image runs no script, and a `data:` URI loads nothing from
 * anywhere. `default-src` and `script-src` stay closed to it.
 *
 * A page that answers an error and offers no form is a refusal, and its door closes. One with a form (a
 * mistyped password or code, a request for a new link) lets the person go on from here, so its door is
 * open, without opening again.
 * `content` holds no `<form` but the page's own: every value in it is escaped.
 */
export function htmlPage(page: {
	readonly locale: Locale
	readonly brand: InstallationBrand | null
	readonly title: string
	readonly content: string
	readonly status?: number
	readonly formActionOrigin?: string
	/** A page's own script, run after the shared one under the same nonce: a fixed string, never built from input. */
	readonly script?: string
	/** `workspace` for a page a person works on (the account page): the console's wide frame instead of the panel. */
	readonly layout?: 'workspace'
}): Response {
	const formAction = page.formActionOrigin === undefined ? `'self'` : `'self' ${page.formActionOrigin}`
	const nonce = randomNonce()
	const failed = (page.status ?? 200) >= 400
	const form = page.content.includes('<form')
	const footer = { runsOn: escapeHtml(catalogFor(page.locale).pages.runsOn), refused: failed && !form, again: failed && form }
	const html =
		`<!doctype html><html lang="${page.locale}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${
			escapeHtml(page.title)
		}</title>
	<style nonce="${nonce}">${PAGE_STYLE}${page.layout === 'workspace' ? WORKSPACE_STYLE : ''}</style></head><body>${
			(page.layout === 'workspace' ? workspaceBody : pageBody)(page.content, footer, page.brand)
		}
	<script nonce="${nonce}">var actionToken=document.getElementById('action-token');if(actionToken&&!actionToken.value){var fragment=new URLSearchParams(location.hash.slice(1));var token=fragment.get('token');if(token){actionToken.value=token;history.replaceState(null,'',location.pathname+location.search);}}document.querySelectorAll('[data-show]').forEach(function(button){button.addEventListener('click',function(){var input=document.getElementById(button.dataset.show);if(!input)return;var show=input.type==='password';input.type=show?'text':'password';button.textContent=show?button.dataset.labelHide:button.dataset.labelShow;} );});${
			page.script ?? ''
		}</script></body></html>`
	return new Response(html, {
		status: page.status ?? 200,
		headers: {
			'content-type': 'text/html; charset=utf-8',
			'cache-control': 'no-store',
			'content-security-policy':
				`default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; img-src data:; form-action ${formAction}; base-uri 'none'; frame-ancestors 'none'`,
			'referrer-policy': 'no-referrer',
			'x-content-type-options': 'nosniff',
			'x-frame-options': 'DENY',
		},
	})
}

function randomNonce(): string {
	const bytes = crypto.getRandomValues(new Uint8Array(16))
	let value = ''
	for (const byte of bytes) value += byte.toString(16).padStart(2, '0')
	return value
}
