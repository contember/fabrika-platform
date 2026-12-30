import { SESSION_COOKIE } from '@fabrika/auth-core'
import { iamAdministrationScope } from '@fabrika/iam-contract'
import { IAM_APP } from '../admin/router'
import { type AppPresentation, installationLanding, installationPresentation } from '../app-presentation'
import { sessionAllowed, sessionUsable } from '../auth'
import { readClientCountry } from '../client-address'
import { clientLabel } from '../client-label'
import { type AuthenticationMethod, type AuthLogInput, type PrincipalRow, principalStatus, type SessionRow } from '../db'
import { EMAIL_SESSION_CAP_SECONDS, EPHEMERAL_SESSION_SECONDS } from '../email-sign-in-config'
import { type RequestContext } from '../env'
import { installationBrand } from '../installation-brand'
import { logError } from '../log'
import { randomToken, SELECT_ACCOUNT_PROMPT } from '../oidc'
import { parseLocale, readerLocale, signInLocaleCookie } from '../person-locale'
import type { RequestClient } from '../repositories/audit'
import type { NewSession, ReplacedLogin } from '../repositories/sessions'
import { resolvePermissionsAt } from '../resolve'
import { hashToken } from '../secret'
import { type Config, type Services } from '../services'
import { clearCookie, readCookie, serializeCookie } from './cookies'
import { type Handoff, handoffLocation } from './handoff'

import { authFailurePage, signedOutPage } from '../password-pages'
import { redirectHeaders, safeRedirect, sameOrigin } from './http'

import { acceptAfterSignIn } from './invitation-acceptance'
import { EMAIL_KNOWN_DEVICE_TTL_SECONDS, knownDeviceCookie } from './known-device'
import { endingLoginArrivalCookie, loginArrivalCookie } from './login-arrival'
import { type AuthEnv, endingFlightCookies } from './oidc-flight'
import { challengeSecondFactor, endingChallengeCookie } from './second-factor-challenge'
import { TERMINAL_COOKIE } from './terminals'

/** SSO session lifetime — the long-lived credential a browser carries (30 days). A mail sign-in has its own (`loginLifetime`). */
const SESSION_TTL_SECONDS = 30 * 24 * 60 * 60

/** The caller's IAM session, if the browser already holds a valid one on this host. */
export async function currentSession(request: Request, services: Services) {
	const raw = readCookie(request.headers.get('Cookie'), SESSION_COOKIE)
	if (raw === null) {
		return null
	}
	const session = await services.repositories.sessions.getActiveSessionByHash(await hashToken(raw))
	if (session === null) {
		return null
	}
	// A child session cannot father another: only the IAM login itself may authorize a handoff.
	if (session.app !== null) {
		return null
	}
	// And a session whose method is no longer enabled must not silently father a handoff.
	if (!sessionUsable(session, services.config, Math.floor(Date.now() / 1000))) return null
	// Nor one whose person the method no longer serves. Only a mail sign-in asks, so no other login reads the principal here.
	if (session.authentication_method !== 'email') return session
	const principal = await services.repositories.principals.getPrincipalById(session.principal_id)
	return principal !== null && sessionAllowed(session, principal, services.config) ? session : null
}

/** A login a handoff may continue: the browser's IAM session and its principal, an active user. */
export interface CurrentLogin {
	readonly session: SessionRow
	readonly principal: PrincipalRow
}

/** The caller's IAM login when its principal is an active user, else null — which signs in afresh. */
export async function currentLogin(request: Request, services: Services): Promise<CurrentLogin | null> {
	const session = await currentSession(request, services)
	if (session === null) return null
	const principal = await services.repositories.principals.getPrincipalById(session.principal_id)
	if (principal === null || principal.type !== 'user' || principalStatus(principal) !== 'active') return null
	return { session, principal }
}

/** A login a proven first factor opens. */
export interface LoginInput {
	principalId: string
	/** `sign_in_revision` of the principal, as its first factor saw it. */
	signInRevision: number
	idpSub?: string | null
	email?: string | null
	authenticationMethod?: AuthenticationMethod
	/** Where the login lands; null for no destination of its own, which is the installation's landing. */
	redirect: string | null
	reason: string
	/** The correlation id the composition root allowed; see `src/request-id.ts`. */
	requestId: string
	/** Where the request came from (`src/client-address.ts`), for the login's `auth_log` row. */
	client: RequestClient
	clearOidc?: boolean
	/** When set, land on the app's callback with a code instead of on `redirect` (ADR-0022). */
	handoff?: Handoff | null
	/** Set the known-device cookie once the login is recorded: a password or an e-mail login's (`auth/known-device.ts`). */
	rememberDevice?: boolean
	/** An e-mail login on somebody else's computer (ADR-0102): a short session, in cookies that end with the browser. */
	ephemeral?: boolean
	/** The spent attempt an e-mail login opens from: ended meanwhile, it opens nothing. */
	attemptId?: string | null
	/** The application a second factor's form speaks for, when the login carries no handoff. */
	app?: string | null
	/** The installation's logo, where the request already read it, for the same form. */
	brand?: AppPresentation['brand']
	/** The invitation an e-mail login was asked for from: accepted once the login is open (ADR-0102). */
	invitationId?: string | null
	/** Set only by the second-factor form, after the principal's code or recovery code was accepted. */
	secondFactor?: 'verified'
}

/**
 * Open a login: the session and its `auth_log` row are written in one batch, before the answer. A login that cannot
 * be logged opens no session and answers 503. A principal that administers at IAM, the installation or the people of
 * an application (ADR-0058), is logged `privileged`.
 *
 * A principal with a confirmed second factor gets no session here until its code is verified: the answer is the code
 * form and a challenge cookie holding this login (`second-factor-challenge.ts`). Every password, OIDC, e-mail,
 * password-action and invitation login passes through here, so none skips the factor; only the local-dev bypass does, which no
 * installation outside `ENVIRONMENT=local` serves. A terminal's assertion (`identification.ts`) opens no session here
 * and asks no factor: it reaches only the asserting application, never IAM's administration.
 */
export async function issueSession(
	request: Request,
	services: Services,
	env: AuthEnv,
	ctx: RequestContext,
	input: LoginInput,
): Promise<Response> {
	const method = input.authenticationMethod ?? 'oidc'
	if (input.secondFactor !== 'verified' && method !== 'local_dev' && method !== 'terminal_assertion') {
		let required: boolean
		try {
			required = await services.repositories.secondFactors.isConfirmed(input.principalId)
		} catch (err) {
			logError(`the second factor of login for request '${input.requestId}' could not be read`, err)
			return authFailurePage(await installationPresentation(services, { request }), { kind: 'login_unavailable' }, 503)
		}
		if (required) {
			return challengeSecondFactor(services, env, request, {
				principalId: input.principalId,
				signInRevision: input.signInRevision,
				idpSub: input.idpSub ?? null,
				email: input.email ?? null,
				authenticationMethod: method,
				redirect: input.redirect,
				reason: input.reason,
				handoff: input.handoff ?? null,
				rememberDevice: input.rememberDevice === true,
				ephemeral: input.ephemeral === true,
				attemptId: input.attemptId ?? null,
				app: input.app ?? null,
				invitationId: input.invitationId ?? null,
			}, input.brand)
		}
	}
	const sessionToken = randomToken(32)
	const { sessionSeconds, cookieSeconds } = loginLifetime(method, input.ephemeral === true, services.config)
	const expiresAt = Math.floor(Date.now() / 1000) + sessionSeconds
	// A mail's link opens in whatever browser the person's mail client does, and that one may be signed in already, as somebody
	// else or on the person's own computer for 90 days. The applications would go on with the sessions of that login.
	const held = method === 'email' ? readCookie(request.headers.get('Cookie'), SESSION_COOKIE) : null
	let sessionId: string | null
	try {
		const { sessions } = services.repositories
		const session: NewSession = {
			tokenHash: await hashToken(sessionToken),
			principalId: input.principalId,
			idpSub: input.idpSub,
			email: input.email,
			authenticationMethod: input.authenticationMethod,
			expiresAt,
			ephemeral: input.ephemeral === true,
			clientLabel: clientLabel(request.headers.get('User-Agent')),
			clientCountry: readClientCountry(request),
		}
		const log: AuthLogInput = {
			requestId: input.requestId,
			client: input.client,
			app: IAM_APP,
			kind: 'authenticate',
			principalId: input.principalId,
			decision: 'allow',
			reason: input.reason,
			privileged: await administersIam(services, input.principalId),
		}
		const replaced: ReplacedLogin | undefined = held === null ? undefined : {
			tokenHash: await hashToken(held),
			log: { requestId: input.requestId, client: input.client, app: IAM_APP, reason: 'replaced_by_email_login' },
		}
		const attemptId = input.attemptId ?? null
		if (input.secondFactor === 'verified') {
			sessionId = await sessions.createWaitingSession({ signInRevision: input.signInRevision, attemptId }, session, log, replaced)
		} else if (attemptId !== null) {
			sessionId = await sessions.createMailSession(attemptId, session, log, replaced)
		} else {
			sessionId = await sessions.createSession(session, log, replaced)
		}
	} catch (err) {
		logError(`login could not be recorded for request '${input.requestId}'`, err)
		return authFailurePage(await installationPresentation(services, { request }), { kind: 'login_unavailable' }, 503)
	}
	if (sessionId === null) {
		const ended = input.attemptId == null ? 'second_factor_expired' : 'email_sign_in_ended'
		return refuseLogin(
			services,
			request,
			{ requestId: input.requestId, client: input.client, principalId: input.principalId, reason: ended },
			async () =>
				authFailurePage(
					await installationPresentation(services, { request, ...(input.brand === undefined ? {} : { brand: input.brand }) }),
					{ kind: ended },
					400,
				),
		)
	}

	// The IAM cookie is set either way: it is what spares the NEXT handoff, to this or any other app, a
	// password. What changes is where the browser goes — its own destination, or the app's callback.
	const location = input.handoff == null
		? input.redirect ?? await installationLanding(services)
		: await handoffLocation(services, input.handoff, sessionId)
	const invited = input.invitationId == null
		? null
		: await acceptAfterSignIn(services, request, {
			principalId: input.principalId,
			invitationId: input.invitationId,
			goOn: location,
			requestId: input.requestId,
			brand: input.brand,
		})
	const response = invited ?? new Response(null, { status: 302, headers: redirectHeaders(location) })
	const { headers } = response
	headers.append('Set-Cookie', sessionCookie(sessionToken, cookieSeconds))
	// So a sign-in page this browser is sent back to can tell a login that never arrived from no login (`login-arrival.ts`).
	headers.append('Set-Cookie', loginArrivalCookie(cookieSeconds === undefined))
	// A person with a language of their own keeps it on this browser's next sign-in page here (`LOCALE_COOKIE`); one
	// without clears the language a previous person left on a shared browser.
	// The session has committed and the cookie picks words only: a failed read leaves the remembered language as it is, and
	// so does a sign-in on somebody else's computer.
	const locale = input.ephemeral === true ? null : await services.repositories.principals.getPrincipalById(input.principalId).then(
		(principal) => signInLocaleCookie(request, parseLocale(principal?.locale)),
		(err: unknown) => {
			logError(`the language of login for request '${input.requestId}' could not be read`, err)
			return null
		},
	)
	if (locale !== null) {
		headers.append('Set-Cookie', locale)
	}
	if (input.clearOidc === true) {
		for (const cookie of endingFlightCookies()) {
			headers.append('Set-Cookie', cookie)
		}
	}
	if (input.secondFactor === 'verified') {
		headers.append('Set-Cookie', endingChallengeCookie())
	}
	if (input.rememberDevice === true) {
		headers.append('Set-Cookie', await knownDeviceCookie(env, input.principalId, method === 'email' ? EMAIL_KNOWN_DEVICE_TTL_SECONDS : undefined))
	}
	return response
}

/** How long a new login lasts, and how long the browser keeps its cookie: undefined ends it with the browser. */
function loginLifetime(
	method: AuthenticationMethod,
	ephemeral: boolean,
	config: Config,
): { sessionSeconds: number; cookieSeconds: number | undefined } {
	if (ephemeral) return { sessionSeconds: EPHEMERAL_SESSION_SECONDS, cookieSeconds: undefined }
	// The session moves while the person works and its cookie cannot be written then, so the cookie lasts as long as the
	// session ever may. The row decides, not the cookie.
	if (method === 'email') return { sessionSeconds: config.authentication.email.sessionSeconds, cookieSeconds: EMAIL_SESSION_CAP_SECONDS }
	// An OIDC login stores the installation's cap as its expiry, so its app sessions, OAuth grants and cookie end with it.
	const seconds = method === 'oidc' ? Math.min(SESSION_TTL_SECONDS, config.authentication.oidc.sessionCapSeconds) : SESSION_TTL_SECONDS
	return { sessionSeconds: seconds, cookieSeconds: seconds }
}

/**
 * Answer a refused login after its `deny` row is in `auth_log`. A refusal that cannot be logged answers 503 instead,
 * so no login attempt goes unrecorded.
 */
/** The fixed `auth_log.reason` of a refused login. A reason never carries what the caller submitted. */
export type LoginRefusal =
	| 'password_invalid'
	| 'password_throttled'
	| 'password_malformed'
	| 'handoff_refused'
	| 'login_cross_origin'
	| 'oidc_invalid_state'
	| 'oidc_provider_refused'
	| 'oidc_provider_unavailable'
	| 'oidc_code_exchange_failed'
	| 'oidc_invalid_id_token'
	| 'oidc_claim_mismatch'
	| 'oidc_not_admitted'
	| 'oidc_disabled'
	| 'oidc_unknown_principal'
	| 'oidc_external_principal'
	| 'local_login_refused'
	| 'second_factor_invalid'
	| 'second_factor_throttled'
	| 'second_factor_expired'
	| 'email_code_invalid'
	| 'email_code_throttled'
	| 'email_link_invalid'
	/**
	 * The person was signed out everywhere, or lost the method, between their link or code and the login it opens; or the
	 * account changed in the moment their second factor was accepted (`endWaitingSignIns`).
	 */
	| 'email_sign_in_ended'
	/** Written after the answer, which is the same page either way (ADR-0102): over a limit, or the mail did not go out. */
	| 'email_start_throttled'
	| 'email_send_failed'

export async function refuseLogin(
	services: Services,
	request: Request,
	entry: { requestId: string; client: RequestClient; principalId: string | null; reason: LoginRefusal },
	answer: () => Response | Promise<Response>,
): Promise<Response> {
	try {
		await services.repositories.audit.writeAuthLog({
			requestId: entry.requestId,
			client: entry.client,
			app: IAM_APP,
			kind: 'authenticate',
			principalId: entry.principalId,
			decision: 'deny',
			reason: entry.reason,
		})
	} catch (err) {
		logError(`a refused login could not be recorded for request '${entry.requestId}'`, err)
		return authFailurePage(await installationPresentation(services, { request }), { kind: 'login_unavailable' }, 503)
	}
	return answer()
}

/** Whether the principal administers at IAM, the installation or the people of an application — what marks its login privileged. */
export async function administersIam(services: Services, principalId: string): Promise<boolean> {
	const principal = await services.repositories.principals.getPrincipalById(principalId)
	if (principal === null) return false
	return iamAdministrationScope(await resolvePermissionsAt(services, principal, IAM_APP)) !== null
}

/**
 * Revoke the login and clear the cookie. Same-origin only, like every other mutating form here:
 * `px_session` is `SameSite=Lax`, so a cross-site top-level GET carried it, and because every app
 * session hangs off this one, that single request logged the human out of every host at once.
 * The revocation and its `logout` row in `auth_log` are one batch; one that cannot be written answers 503
 * and leaves the session as it was.
 */
export async function handleLogout(request: Request, services: Services, requestId: string, client: RequestClient): Promise<Response> {
	// Logout names no application, like its confirmation page: these answers speak the reader's language.
	if (!sameOrigin(request, services.config)) {
		return authFailurePage(await installationPresentation(services, { request }), { kind: 'cross_origin' }, 403)
	}
	if (!await endLogin(request, services, requestId, client)) {
		return authFailurePage(await installationPresentation(services, { request }), { kind: 'logout_unavailable' }, 503)
	}
	const url = new URL(request.url)
	return signedOutAnswer(request, services, safeRedirect(url.searchParams.get('redirect'), services.config) ?? await installationLanding(services))
}

/** Whether IAM's sign-in at `url` was opened after a sign-out, to let the person choose the account at the IdP. */
export function selectsAccount(url: URL): boolean {
	return url.searchParams.get('prompt') === SELECT_ACCOUNT_PROMPT
}

/**
 * The answer to an ended login that goes on to `location`. Where that is IAM's sign-in, it asks the IdP for the account
 * choice, and where that sign-in redirects off IAM at once, it is a page with a link to it, not a 302: the browser
 * applies the submitting form's `form-action 'self'` to every redirect, and a followed link is a navigation of its own.
 */
export async function signedOutAnswer(
	request: Request,
	services: Services,
	location: string,
	/** The application the sign-out came from, whose language the page speaks; else the reader's (`readerLocale`). */
	presentation?: Pick<AppPresentation, 'locale' | 'brand'>,
): Promise<Response> {
	const signIn = new URL(location)
	if (signIn.origin !== new URL(services.config.issuer).origin || signIn.pathname !== '/auth/login') return signedOutRedirect(location)
	signIn.searchParams.set('prompt', SELECT_ACCOUNT_PROMPT)
	if (!signInLeavesIam(request, signIn, services.config)) return signedOutRedirect(signIn.toString())
	const page = signedOutPage({
		signIn: signIn.toString(),
		brand: presentation === undefined ? await installationBrand(services) : presentation.brand,
		locale: presentation?.locale ?? readerLocale(request),
	})
	endLoginCookies(page.headers)
	return page
}

/**
 * Whether `handleLogin` answers this sign-in with a redirect, for a browser with no login: a terminal's identification
 * for a handoff (a terminal cookie is enough here), the local bypass, or OIDC when the installation has no form of its own.
 */
function signInLeavesIam(request: Request, signIn: URL, config: Config): boolean {
	// As `readHandoff` reads it: an empty `app` names no application, and that sign-in is an ordinary one.
	const handoff = (signIn.searchParams.get('app') ?? '') !== ''
	if (handoff && readCookie(request.headers.get('Cookie'), TERMINAL_COOKIE) !== null) return true
	return config.localDevLogin || (!config.authentication.password.enabled && !config.authentication.email.enabled)
}

/**
 * End the browser's IAM login, and with it every app session derived from it. The revocation and its `logout` row are
 * one batch; false when that batch could not be written, and the login stands. The caller checks `sameOrigin` first.
 */
export async function endLogin(request: Request, services: Services, requestId: string, client: RequestClient): Promise<boolean> {
	const cookie = readCookie(request.headers.get('Cookie'), SESSION_COOKIE)
	if (!cookie) return true
	try {
		await services.repositories.sessions.revokeSessionByHash(await hashToken(cookie), { requestId, client, app: IAM_APP, reason: 'logout' })
	} catch (err) {
		logError(`logout could not be recorded for request '${requestId}'`, err)
		return false
	}
	return true
}

/** The 302 out of an ended login, which clears its cookie. */
function signedOutRedirect(location: string): Response {
	const headers = redirectHeaders(location)
	endLoginCookies(headers)
	return new Response(null, { status: 302, headers })
}

/** Clear an ended login's cookie. */
export function endLoginCookies(headers: Headers): void {
	headers.append('Set-Cookie', clearCookie(SESSION_COOKIE, { path: '/' }))
	// A sign-out moments after a sign-in removed the login on purpose; the next sign-in page is the form, not a report.
	headers.append('Set-Cookie', endingLoginArrivalCookie())
}

/**
 * Build the long-lived login `Set-Cookie` — HOST-ONLY, on IAM's own host and nowhere else (ADR-0023).
 *
 * `SESSION_COOKIE` carries the `__Host-` prefix, which a browser honours only when the cookie has
 * `Secure`, `Path=/` and NO `Domain`. All three are set here; adding a `Domain` would make the browser
 * drop the cookie outright rather than widen it.
 *
 * **`Secure` is unconditional**, and it used to be derived from the issuer's scheme. The prefix
 * removed the decision: without `Secure` the browser refuses the cookie whatever the transport, so a
 * conditional could only ever produce a cookie nothing would store. It stays correct behind a
 * TLS-TERMINATING BALANCER (the socket is plain HTTP, the browser spoke HTTPS) and over plain HTTP on
 * `localhost` / `*.localhost`, which browsers treat as potentially trustworthy. An installation
 * served over cleartext HTTP on a public hostname can hold no session at all — which is the correct
 * outcome for a credential that lasts weeks, not a regression to work around.
 */
function sessionCookie(value: string, maxAge: number | undefined): string {
	return serializeCookie(SESSION_COOKIE, value, {
		httpOnly: true,
		secure: true,
		sameSite: 'Lax',
		maxAge,
		path: '/',
	})
}
