import { FABRIKA_COOKIE_PREFIX, IDENTIFICATION_QUERY_PARAMETER, permits, SESSION_COOKIE } from '@fabrika/auth-core'
import { IAM_ACTIONS } from '@fabrika/iam-contract'
import { uuidv7 } from '@fabrika/platform'
import { IAM_APP } from '../admin/router'
import { type AppPresentation, INSTALLATION_PRESENTATION, presentationFor } from '../app-presentation'
import { auditLabelOf, DEFAULT_TERMINAL_SESSION_TTL_SECONDS, type TerminalRow } from '../db'
import { normalizeOrigin, resolveReturnUrl } from '../handoff'
import { IDENTIFICATION_TTL_SECONDS } from '../identification'
import { installationBrand } from '../installation-brand'
import { logError } from '../log'
import { randomToken } from '../oidc'
import { authFailurePage, TERMINAL_ENROL_PATH, terminalEnrolledPage, terminalEnrolPage } from '../password-pages'
import { readerLocale } from '../person-locale'
import type { RequestClient } from '../repositories/audit'
import { unixNow } from '../repositories/sql'
import { resolvePermissionsAt } from '../resolve'
import { hashToken } from '../secret'
import type { Services } from '../services'
import { terminalLabel } from '../terminals'
import { clearCookie, readCookie, serializeCookie } from './cookies'
import { type Handoff, handoffLocation } from './handoff'
import { printable, readForm, redirectHeaders, sameOrigin, stringValue } from './http'
import { endingLoginArrivalCookie } from './login-arrival'
import { type CurrentLogin, currentLogin } from './sessions'

/**
 * The cookie that makes a browser a terminal (ADR-0067 §1). It is not a session: no proxy reads it and it authorizes no
 * request. IAM reads it on its own host, only to start an identification.
 */
export const TERMINAL_COOKIE = `${FABRIKA_COOKIE_PREFIX}terminal`

/**
 * 400 days, the longest lifetime a browser keeps (RFC 6265bis caps `Max-Age` there, and Chromium enforces it). A terminal
 * ends when an administrator revokes it, not when a cookie expires, so it asks for the most a browser grants.
 */
export const TERMINAL_COOKIE_MAX_AGE_SECONDS = 400 * 24 * 60 * 60

/** The longest identification id the completion looks up; IAM's own are far shorter. */
const MAX_IDENTIFICATION_ID_LENGTH = 128

/** Where an application's proxy sends a signed-out terminal's browser; the proxy's `SIGNOUT_RELEASE_PATH` names it. */
export const TERMINAL_RELEASE_PATH = '/auth/terminals/release'

/**
 * `GET` renders the enrolment form to a login that may enrol; `POST` enrols. A browser without a login is sent to sign
 * in and back here. The form and every refusal name no application, so they speak the reader's language (`readerLocale`).
 */
export async function handleTerminalEnrolment(request: Request, services: Services, requestId: string, client: RequestClient): Promise<Response> {
	if (request.method === 'POST') {
		return enrol(request, services, requestId, client)
	}
	const login = await currentLogin(request, services)
	if (login === null) {
		const back = new URL(TERMINAL_ENROL_PATH, services.config.issuer).toString()
		return new Response(null, { status: 302, headers: redirectHeaders(`/auth/login?redirect=${encodeURIComponent(back)}`) })
	}
	if (!await mayEnrol(services, login)) {
		return authFailurePage(readerFailure(request), { kind: 'terminal_enrolment_not_allowed' }, 403)
	}
	return terminalEnrolPage({ brand: await installationBrand(services), locale: readerLocale(request) })
}

/**
 * A refusal that names no application (the enrolment's, a terminal completion's): IAM's own words, without the logo, in
 * the reader's language.
 */
function readerFailure(request: Request): AppPresentation {
	return { ...INSTALLATION_PRESENTATION, locale: readerLocale(request) }
}

/**
 * Enrol this browser, in one batch: the terminal's service principal and its row, the end of the administrator's login
 * here with its `logout` row, and the enrolment's audit record. Only then are the terminal cookie set and the login
 * cookie cleared, so the terminal is never left signed in as the person who set it up.
 */
async function enrol(request: Request, services: Services, requestId: string, client: RequestClient): Promise<Response> {
	if (!sameOrigin(request, services.config)) {
		return authFailurePage(readerFailure(request), { kind: 'cross_origin' }, 403)
	}
	const login = await currentLogin(request, services)
	if (login === null || !await mayEnrol(services, login)) {
		return authFailurePage(readerFailure(request), { kind: 'terminal_enrolment_not_allowed' }, 403)
	}
	const form = await readForm(request)
	if (form === null) {
		return authFailurePage(readerFailure(request), { kind: 'malformed_form' }, 400)
	}
	const label = terminalLabel(stringValue(form.get('label')) ?? '')
	if (label === null) {
		return terminalEnrolPage({ brand: await installationBrand(services), locale: readerLocale(request), labelProblem: true })
	}

	const terminalId = uuidv7()
	const token = randomToken(32)
	const { principals, terminals, sessions, audit } = services.repositories
	try {
		await audit.commit([
			principals.createServiceStatement(terminalId, label),
			terminals.enrolStatement({
				principalId: terminalId,
				label,
				enrolledBy: login.principal.id,
				tokenHash: await hashToken(token),
				sessionTtl: DEFAULT_TERMINAL_SESSION_TTL_SECONDS,
			}),
			sessions.revokeStatement(login.session.id),
			audit.authLogStatement({
				requestId,
				client,
				app: IAM_APP,
				kind: 'logout',
				principalId: login.principal.id,
				decision: 'allow',
				reason: 'terminal_enrolment',
			}),
			audit.eventStatement({
				requestId,
				client,
				principalId: login.principal.id,
				principalLabel: auditLabelOf(login.principal),
				app: IAM_APP,
				action: 'iam.terminal.enrol',
				resourceType: 'terminal',
				resourceId: terminalId,
				metadata: { label },
			}),
		])
	} catch (err) {
		logError(`terminal enrolment could not be recorded for request '${requestId}'`, err)
		return authFailurePage(readerFailure(request), { kind: 'terminal_enrolment_unavailable' }, 503)
	}

	const response = terminalEnrolledPage(label, await installationBrand(services), readerLocale(request))
	response.headers.append('Set-Cookie', terminalCookie(token))
	response.headers.append('Set-Cookie', clearCookie(SESSION_COOKIE, { path: '/' }))
	response.headers.append('Set-Cookie', endingLoginArrivalCookie())
	return response
}

/** Whether the login's principal holds `iam.terminals.manage` at IAM, resolved live. */
async function mayEnrol(services: Services, login: CurrentLogin): Promise<boolean> {
	return permits(await resolvePermissionsAt(services, login.principal, IAM_APP), IAM_ACTIONS.TERMINALS_MANAGE)
}

/** HOST-ONLY on IAM's host, like the login cookie: the `__Host-` prefix makes the browser require `Secure`, `Path=/`, no `Domain`. */
function terminalCookie(value: string): string {
	return serializeCookie(TERMINAL_COOKIE, value, {
		httpOnly: true,
		secure: true,
		sameSite: 'Lax',
		maxAge: TERMINAL_COOKIE_MAX_AGE_SECONDS,
		path: '/',
	})
}

/** The enrolled terminal this browser is, by its cookie, with the cookie's value; null for any other browser. */
async function browserTerminal(request: Request, services: Services): Promise<{ terminal: TerminalRow; token: string } | null> {
	const token = readCookie(request.headers.get('Cookie'), TERMINAL_COOKIE)
	if (token === null) {
		return null
	}
	const terminal = await services.repositories.terminals.getActiveByTokenHash(await hashToken(token))
	return terminal === null ? null : { terminal, token }
}

/**
 * Send a terminal's browser to the application to identify the person at it (ADR-0067 §2): when the browser is an
 * enrolled terminal, the handoff's application is one of its asserters and declares an identification page. The
 * identification holds the handoff, so IAM alone issues the code once the application names the person. Null for any
 * other sign-in, which goes on as usual. The terminal cookie is refreshed, so a terminal in use never reaches its cap.
 */
export async function identificationRedirect(
	request: Request,
	services: Services,
	handoff: Handoff,
	presentation: AppPresentation,
	requestId: string,
	client: RequestClient,
): Promise<Response | null> {
	const browser = await browserTerminal(request, services)
	if (browser === null) {
		return null
	}
	const { terminals, appSchema } = services.repositories
	const terminalId = browser.terminal.principal_id
	if (await terminals.getAsserter(terminalId, handoff.app) === null) {
		return null
	}
	const identify = await appSchema.getTerminalIdentifyPath(handoff.app)
	const origin = normalizeOrigin(handoff.returnUrl)
	if (identify === null || origin === null) {
		return null
	}
	const id = randomToken(32)
	try {
		await terminals.createIdentification({
			idHash: await hashToken(id),
			terminalId,
			app: handoff.app,
			returnUrl: handoff.returnUrl,
			handoffState: handoff.state,
			handoffChallenge: handoff.challenge,
			expiresAt: unixNow() + IDENTIFICATION_TTL_SECONDS,
		}, {
			requestId,
			client,
			app: IAM_APP,
			kind: 'authenticate',
			principalId: null,
			decision: 'allow',
			reason: 'terminal_identification',
			terminal: { terminalId, assertedBy: handoff.app },
		})
	} catch (err) {
		logError(`a terminal identification could not be opened for request '${requestId}'`, err)
		return authFailurePage(presentation, { kind: 'login_unavailable' }, 503)
	}
	const location = new URL(identify, origin)
	location.searchParams.set(IDENTIFICATION_QUERY_PARAMETER, id)
	const headers = redirectHeaders(location.toString())
	headers.append('Set-Cookie', terminalCookie(browser.token))
	return new Response(null, { status: 302, headers })
}

/**
 * `GET /auth/terminals/complete?identification=` (ADR-0067 §3): the terminal's browser arrives here from the application
 * after its assertion, and IAM issues the handoff's code to it. Only the browser of the identification's own terminal
 * completes it, once, within the completion window, while the asserted login is still valid; anything else is refused
 * and issues nothing. The code goes to the proxy's callback on the handoff's return origin, so the application never
 * sees it, and the proxy redeems it only with the verifier it set on the browser that started the sign-in.
 *
 * A GET without a same-origin check, like the release: the application sends the browser here from its own host.
 * Completing an identification the application already asserted is all a cross-site request can do.
 */
export async function handleTerminalCompletion(request: Request, services: Services, requestId: string): Promise<Response> {
	const id = new URL(request.url).searchParams.get(IDENTIFICATION_QUERY_PARAMETER) ?? ''
	const browser = await browserTerminal(request, services)
	if (browser === null || id === '' || id.length > MAX_IDENTIFICATION_ID_LENGTH) {
		return authFailurePage(readerFailure(request), { kind: 'terminal_completion_refused' }, 403)
	}
	const { terminals, sessions } = services.repositories
	try {
		const completed = await terminals.completeIdentification(await hashToken(id), browser.terminal.principal_id, unixNow())
		const login = completed?.session_id == null ? null : await sessions.getActiveSessionById(completed.session_id)
		if (completed === null || login === null) {
			return authFailurePage(readerFailure(request), { kind: 'terminal_completion_refused' }, 403)
		}
		const location = await handoffLocation(services, {
			app: completed.app,
			returnUrl: completed.return_url,
			state: completed.handoff_state,
			challenge: completed.handoff_challenge,
		}, login.id)
		return new Response(null, { status: 302, headers: redirectHeaders(location) })
	} catch (err) {
		logError(`a terminal identification could not be completed for request '${requestId}'`, err)
		return authFailurePage(readerFailure(request), { kind: 'login_unavailable' }, 503)
	}
}

/**
 * `GET /auth/terminals/release?app=&redirect=` (ADR-0067 §5): end the sessions of this browser's terminal, then return
 * to `redirect`, which must lie in the app's registered return origins. A browser that is no terminal is only sent back.
 *
 * A GET without a same-origin check, unlike every other auth route that changes state: the application's proxy sends
 * the browser here from its own sign-out, a navigation from another host. The most a cross-site request can do is end
 * the short session of whoever stands at the terminal.
 */
export async function handleTerminalRelease(request: Request, services: Services, requestId: string, client: RequestClient): Promise<Response> {
	const url = new URL(request.url)
	const app = url.searchParams.get('app')
	const redirect = url.searchParams.get('redirect')
	const presentation = await presentationFor(services, app, { request })
	if (app === null || app === '' || redirect === null || redirect === '') {
		return authFailurePage(presentation, { kind: 'no_return_address' }, 400)
	}
	const returnUrl = await resolveReturnUrl(services, app, redirect)
	if (returnUrl === null) {
		return authFailurePage(presentation, { kind: 'unregistered_origin', origin: printable(normalizeOrigin(redirect) ?? 'that address') }, 400)
	}
	const browser = await browserTerminal(request, services)
	if (browser !== null) {
		try {
			await services.repositories.terminals.release(browser.terminal.principal_id, { requestId, client, app: IAM_APP, reason: 'terminal_release' })
		} catch (err) {
			logError(`a terminal release could not be recorded for request '${requestId}'`, err)
			return authFailurePage(presentation, { kind: 'logout_unavailable' }, 503)
		}
	}
	return new Response(null, { status: 302, headers: redirectHeaders(returnUrl) })
}
