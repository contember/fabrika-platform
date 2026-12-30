import { AUTH_HANDOFF_CHALLENGE_PARAM, AUTH_HANDOFF_STATE_PARAM } from '@fabrika/auth-core'
import { type RequestContext } from '../env'
import { admitted } from '../human-admission'
import { logError } from '../log'
import { generatePkce, OidcProviderError, providerErrorCode, randomToken } from '../oidc'
import type { RequestClient } from '../repositories/audit'
import { resolveUserPrincipal } from '../resolve'
import { type Services } from '../services'

import { presentationFor } from '../app-presentation'
import { authFailurePage, type SignInDestination, singleSignOnFailedPage, wrongAccountPage } from '../password-pages'
import { readCookie, serializeCookie } from './cookies'
import type { AuthFailure } from './failure'
import { type Handoff, handoffOf, handoffRedirectOr, readHandoff } from './handoff'
import { redirectHeaders, safeRedirect } from './http'
import { type AuthEnv, decodeFlight, encodeFlight, endingFlight, OIDC_COOKIE, OIDC_TTL_SECONDS } from './oidc-flight'
import { issueSession, type LoginRefusal, refuseLogin, selectsAccount } from './sessions'

/** A sign-in the provider ended: what `auth_log` records, what the page says and its status. */
interface ProviderFailure {
	readonly reason: LoginRefusal
	readonly failure: AuthFailure
	readonly status: number
}

const PROVIDER_REFUSED: ProviderFailure = { reason: 'oidc_provider_refused', failure: { kind: 'oidc_provider_refused' }, status: 403 }
const PROVIDER_UNAVAILABLE: ProviderFailure = { reason: 'oidc_provider_unavailable', failure: { kind: 'oidc_provider_unavailable' }, status: 503 }
const EXCHANGE_FAILED: ProviderFailure = { reason: 'oidc_code_exchange_failed', failure: { kind: 'oidc_exchange_failed' }, status: 502 }

/** The `error` the provider sends the browser back with. Every other code says that the provider or its registration is set wrong. */
const RETURNED_ERRORS: ReadonlyMap<string, ProviderFailure> = new Map([
	['access_denied', PROVIDER_REFUSED],
	['account_selection_required', PROVIDER_REFUSED],
	['consent_required', PROVIDER_REFUSED],
	['interaction_required', PROVIDER_REFUSED],
	['login_required', PROVIDER_REFUSED],
	['server_error', PROVIDER_UNAVAILABLE],
	['temporarily_unavailable', PROVIDER_UNAVAILABLE],
])

/** What a request to the provider that threw amounts to. */
function thrownFailure(error: unknown): ProviderFailure {
	return error instanceof OidcProviderError && error.unavailable ? PROVIDER_UNAVAILABLE : EXCHANGE_FAILED
}

export async function handleOidcStart(request: Request, services: Services, env: AuthEnv, requestId: string): Promise<Response> {
	const url = new URL(request.url)
	const linked = await presentationFor(services, url.searchParams.get('app'), { request })
	if (!services.config.authentication.oidc.enabled) return authFailurePage(linked, { kind: 'oidc_disabled' }, 404)
	const reading = await readHandoff(
		services,
		url.searchParams.get('app'),
		url.searchParams.get('redirect'),
		url.searchParams.get(AUTH_HANDOFF_STATE_PARAM),
		url.searchParams.get(AUTH_HANDOFF_CHALLENGE_PARAM),
	)
	if (reading.kind === 'refused') {
		return authFailurePage(linked, reading.failure, 400)
	}
	const handoff = handoffOf(reading)
	const redirect = handoffRedirectOr(handoff, url.searchParams.get('redirect'), services)
	return startOidc(request, services, env, requestId, redirect, handoff, selectsAccount(url))
}

export async function startOidc(
	request: Request,
	services: Services,
	env: AuthEnv,
	requestId: string,
	redirect: string | null,
	handoff: Handoff | null = null,
	/** After a sign-out: the IdP asks which account, instead of signing its current one in again. */
	selectAccount = false,
): Promise<Response> {
	if (!services.config.authentication.oidc.enabled || services.oidc === null) {
		return authFailurePage(await presentationFor(services, handoff?.app ?? null, { request }), { kind: 'oidc_disabled' }, 404)
	}
	const { verifier, challenge } = await generatePkce()
	const state = randomToken(16)
	const application = handoff === null ? {} : { app: handoff.app, handoffState: handoff.state, handoffChallenge: handoff.challenge }
	let location: string
	try {
		location = await services.oidc.authorizationUrl({
			state,
			codeChallenge: challenge,
			chooseAccount: selectAccount,
		})
	} catch (error) {
		// Nobody tried to sign in yet, so this is no row of `auth_log`.
		logError(`request '${requestId}': single sign-on could not start`, error)
		const { failure, status } = thrownFailure(error)
		const presentation = await presentationFor(services, handoff?.app ?? null, { request })
		return singleSignOnFailedPage({ presentation, redirect, selectAccount, ...application }, failure, status)
	}

	const flight = await encodeFlight(env, {
		state,
		verifier,
		...(redirect === null ? {} : { redirect }),
		...application,
		...(selectAccount ? { selectAccount } : {}),
	})
	const headers = redirectHeaders(location)
	// The in-flight cookie is single-use, `__Host-` and SIGNED — see `encodeFlight`.
	headers.append('Set-Cookie', serializeCookie(OIDC_COOKIE, flight, { httpOnly: true, secure: true, sameSite: 'Lax', maxAge: OIDC_TTL_SECONDS }))
	return new Response(null, { status: 302, headers })
}

/**
 * The provider's answer. EVERY answer from here consumes the flight, a 503 about our own database included, so it is spent
 * here and nowhere deeper. The cookie holds a live PKCE verifier and the state nonce; leaving it behind on a failure kept
 * both replayable for the rest of their 600s.
 */
export async function handleCallback(
	request: Request,
	services: Services,
	env: AuthEnv,
	ctx: RequestContext,
	requestId: string,
	client: RequestClient,
): Promise<Response> {
	return endingFlight(await answerCallback(request, services, env, ctx, requestId, client))
}

async function answerCallback(
	request: Request,
	services: Services,
	env: AuthEnv,
	ctx: RequestContext,
	requestId: string,
	client: RequestClient,
): Promise<Response> {
	const url = new URL(request.url)
	const code = url.searchParams.get('code')
	const state = url.searchParams.get('state')
	const flight = await decodeFlight(env, readCookie(request.headers.get('Cookie'), OIDC_COOKIE))
	// The flight we signed names the application the login started from; its refusals speak that language.
	const presentation = await presentationFor(services, flight?.app ?? null, { request })
	if (!services.config.authentication.oidc.enabled || services.oidc === null) {
		return authFailurePage(presentation, { kind: 'oidc_disabled' }, 404)
	}
	// Every refusal is a refused login, logged before the answer.
	const refuseWith = (reason: LoginRefusal, answer: () => Response): Promise<Response> =>
		refuseLogin(services, request, { requestId, client, principalId: null, reason }, answer)
	// Where the login began, for the way back to the sign-in page. Read from the flight we signed, never from this URL.
	const destination: SignInDestination = {
		presentation,
		redirect: flight?.redirect ?? null,
		...(flight?.app === undefined ? {} : { app: flight.app, handoffState: flight.handoffState, handoffChallenge: flight.handoffChallenge }),
		selectAccount: flight?.selectAccount === true,
	}
	const refuse = ({ reason, failure, status }: ProviderFailure): Promise<Response> =>
		refuseWith(reason, () => singleSignOnFailedPage(destination, failure, status))
	/** The account may be the problem, so the way back lets the person choose another one at the provider. */
	const refuseAccount = ({ reason, failure, status }: ProviderFailure): Promise<Response> =>
		refuseWith(reason, () => singleSignOnFailedPage({ ...destination, selectAccount: true }, failure, status))

	// CSRF: the state echoed by the IdP must match the one in the flight WE signed.
	if (!state || !flight || flight.state !== state) {
		return refuse({ reason: 'oidc_invalid_state', failure: { kind: 'oidc_invalid_state' }, status: 400 })
	}
	const returnedError = url.searchParams.get('error')
	if (returnedError !== null) {
		// The code alone, and only a standard one: `error_description` is the provider's text and may name the person.
		console.warn(`request '${requestId}': the identity provider ended a sign-in: ${providerErrorCode(returnedError)}`)
		const ended = RETURNED_ERRORS.get(returnedError) ?? EXCHANGE_FAILED
		return ended === PROVIDER_REFUSED ? refuseAccount(ended) : refuse(ended)
	}
	if (!code) {
		return refuse({ reason: 'oidc_invalid_state', failure: { kind: 'oidc_invalid_state' }, status: 400 })
	}

	let idToken: string
	try {
		idToken = await services.oidc.exchangeCode(code, flight.verifier)
	} catch (error) {
		logError(`request '${requestId}': the identity provider did not complete a sign-in`, error)
		return refuse(thrownFailure(error))
	}
	const verified = await services.oidc.verifyIdToken(idToken)
	if (!verified.ok) {
		if (verified.reason === 'claim_mismatch') {
			// An account of another organization (`OIDC_REQUIRED_CLAIMS`): refused before anything asks who it is, so a known
			// person and a bootstrap admin are too. The page offers the same sign-in with another account.
			const { password, email } = services.config.authentication
			return refuseWith('oidc_claim_mismatch', () => wrongAccountPage({ ...destination, otherMethods: password.enabled || email.enabled }))
		}
		console.error(`request '${requestId}': an id_token was refused: ${verified.detail}`)
		return refuse(
			verified.reason === 'unavailable'
				? PROVIDER_UNAVAILABLE
				: { reason: 'oidc_invalid_id_token', failure: { kind: 'oidc_invalid_id_token' }, status: 401 },
		)
	}
	const { identity } = verified

	// Admission: who may log in as a human. The central allowlist (`HUMAN_EMAIL_DOMAINS`/
	// `HUMAN_EMAILS`, with a `*` entry meaning admit-all) gates SELF-PROVISIONING of a new identity.
	// An already-known or invited INTERNAL principal (and a bootstrap admin) is always admitted regardless —
	// so check existence WITHOUT lazily creating before refusing a non-allowlisted newcomer. An external
	// principal is no reason to admit anyone: OIDC never claims it (ADR-0051).
	if (!admitted(identity.email, services.config)) {
		const known = (await services.repositories.principals.getUserByExternalId(identity.sub))
			?? (await services.repositories.principals.getUserByEmail(identity.email))
		if (!known || known.affiliation === 'external') {
			return refuseAccount({ reason: 'oidc_not_admitted', failure: { kind: 'not_admitted' }, status: 403 })
		}
	}

	// Resolve (or claim/lazy-create) the principal from the verified OIDC identity — the 3-step flow
	// keyed on the IdP `sub` and verified email.
	const { principals } = services.repositories
	const resolved = await resolveUserPrincipal(principals, identity.sub, identity.email, requestId, client, services.config.bootstrapAdmins)
	if (!resolved.ok) {
		// The answer does not say what IAM knows of the address: a disabled person, an external one, another subject's.
		return refuseAccount({ reason: `oidc_${resolved.reason}`, failure: { kind: 'not_admitted' }, status: 403 })
	}

	// Re-validate the handoff on the way back: the flight is ours (signature-checked), but the registry
	// may have changed while the human was away at the IdP.
	const reading = flight.app === undefined
		? { kind: 'none' as const }
		: await readHandoff(
			services,
			flight.app,
			flight.redirect ?? null,
			flight.handoffState ?? null,
			flight.handoffChallenge ?? null,
		)
	if (reading.kind === 'refused') {
		// The provider did its part; the application's address is what is refused, so no link repeats it.
		return refuseWith('handoff_refused', () => authFailurePage(presentation, reading.failure, 400))
	}

	return issueSession(request, services, env, ctx, {
		principalId: resolved.principal.id,
		signInRevision: resolved.principal.sign_in_revision,
		idpSub: identity.sub,
		email: identity.email,
		redirect: safeRedirect(flight.redirect ?? null, services.config),
		reason: 'login',
		requestId,
		client,
		handoff: handoffOf(reading),
	})
}
