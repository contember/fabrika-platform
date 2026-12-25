import { AUTH_HANDOFF_CHALLENGE_PARAM, AUTH_HANDOFF_STATE_PARAM } from '@fabrika/auth-core'
import { z } from 'zod'
import { actionLandingOrigin, type AppPresentation, installationPresentation, landingUrl, presentationFor } from '../app-presentation'
import { type AuditEventInput } from '../db'
import { normalizeEmailIdentity } from '../email-identity'
import type { RequestClient } from '../repositories/audit'

import { type RequestContext } from '../env'
import { type PasswordActionPurpose } from '../password-db'
import { passwordMinLength } from '../password-minimum'
import { authFailurePage, forgotPasswordPage, invalidActionPage, loginPage, setPasswordPage } from '../password-pages'
import { PASSWORD_MAX_CODE_POINTS, validatePassword } from '../password-policy'
import { deliverPasswordAction, issuePasswordAction } from '../password-service'
import { hashToken } from '../secret'
import { type Config, type Services } from '../services'
import type { AuthFailure } from './failure'
import { handoffOf, handoffRedirectOr, loginDestinationFields, readHandoff } from './handoff'
import { methodNotAllowed, readForm, sameOrigin, stringValue } from './http'
import { readKnownDevice } from './known-device'
import type { AuthEnv } from './oidc-flight'
import { issueSession, type LoginRefusal, refuseLogin, selectsAccount } from './sessions'

const LOGIN_WINDOW_SECONDS = 15 * 60

const LOGIN_BLOCK_SECONDS = 15 * 60

const ACCOUNT_MAX_ATTEMPTS = 5

const GLOBAL_MAX_ATTEMPTS = 1_000

/** Attempts a known-device cookie may spend between successes before it stops exempting its login from the other buckets. */
const DEVICE_MAX_ATTEMPTS = 10

const RECOVERY_ACCOUNT_MAX_ATTEMPTS = 3

const RECOVERY_GLOBAL_MAX_ATTEMPTS = 100

/**
 * The per-client buckets (WU-C, backlog 21 + 49). They sit between the account bucket and the
 * deployment-wide one on purpose: the point is to stop ONE client exhausting the deployment-wide
 * bucket and denying everyone, not to be a second account lockout. Generous enough that a shared
 * office address logging in normally never reaches them; a client that does is not logging in.
 */
const LOGIN_CLIENT_MAX_ATTEMPTS = 100

const RECOVERY_CLIENT_MAX_ATTEMPTS = 30

const emailSchema = z.string().transform(normalizeEmailIdentity).pipe(z.string().min(1).max(254).includes('@'))
const loginFormSchema = z.object({ email: emailSchema, password: z.string().transform((value) => value.normalize('NFC')) })
const passwordActionFormSchema = z.object({ token: z.string().max(512).regex(/^[A-Za-z0-9_-]{32,}$/), password: z.string() })

/**
 * The per-client bucket, and the reason it is shaped differently from the other two.
 *
 * The account and deployment-wide buckets READ first and record a failure afterwards, which is a
 * check-then-act: a concurrent burst all reads "not blocked" and all proceeds. That is tolerable for a
 * bucket whose key an attacker cannot pick freely; it is not tolerable for the one bucket whose whole
 * job is to bound a burst. So this one is a single statement — `recordLoginFailure` is one
 * `INSERT … ON CONFLICT DO UPDATE … RETURNING`, and the admission decision is read from ITS OWN
 * returned row. Every concurrent request therefore observes its own increment and no request can be
 * admitted on a count another has not yet written.
 *
 * It counts every ATTEMPT, not every failure, for the same reason: a decision made before the work
 * cannot know the outcome. A successful login never clears it either — clearing on success would let
 * an attacker who holds one valid credential reset the bucket between bursts.
 *
 * `null` (this composition cannot see the client) records nothing and blocks nothing.
 */
async function clientBlocked(
	services: Services,
	purpose: 'password-login' | 'password-recovery',
	clientAddress: string | null,
	maxAttempts: number,
): Promise<boolean> {
	if (clientAddress === null) return false
	// Hashed like every other key here: the throttle table must never hold a client address in the clear.
	return attemptBlocked(services, await hashToken(`${purpose}:client:${clientAddress}`), maxAttempts)
}

/**
 * Record one attempt and decide admission from the row that statement returns, so a concurrent burst cannot pass the
 * limit (see `clientBlocked`). The attempt that reaches `maxAttempts` is the first one refused.
 */
async function attemptBlocked(services: Services, loginKeyHash: string, maxAttempts: number): Promise<boolean> {
	const row = await services.repositories.passwords.recordLoginFailure({
		loginKeyHash,
		windowSeconds: LOGIN_WINDOW_SECONDS,
		maxAttempts,
		blockSeconds: LOGIN_BLOCK_SECONDS,
	})
	return (row.blocked_until ?? 0) > Math.floor(Date.now() / 1000)
}

export async function handlePasswordLogin(
	request: Request,
	services: Services,
	env: AuthEnv,
	ctx: RequestContext,
	clientAddress: string | null,
	requestId: string,
	client: RequestClient,
): Promise<Response> {
	if (!services.config.authentication.password.enabled) {
		return authFailurePage(await installationPresentation(services, { request }), { kind: 'password_disabled' }, 404)
	}
	// Before the form is read no application is known, so these refusals speak the reader's language.
	const refused = (reason: LoginRefusal, failure: AuthFailure, status: number) =>
		refuseLogin(
			services,
			request,
			{ requestId, client, principalId: null, reason },
			async () => authFailurePage(await installationPresentation(services, { request }), failure, status),
		)
	if (!sameOrigin(request, services.config)) return refused('login_cross_origin', { kind: 'cross_origin' }, 403)
	const form = await readForm(request)
	if (form === null) return refused('password_malformed', { kind: 'malformed_form' }, 400)
	const login = loginFormSchema.safeParse({ email: form.get('email'), password: form.get('password') })
	// The form is a hint, not a permission: `readHandoff` re-checks the return URL against what the app
	// has registered, so a hand-edited field buys nothing.
	const reading = await readHandoff(
		services,
		stringValue(form.get('app')),
		stringValue(form.get('redirect')),
		stringValue(form.get(AUTH_HANDOFF_STATE_PARAM)),
		stringValue(form.get(AUTH_HANDOFF_CHALLENGE_PARAM)),
	)
	if (reading.kind === 'refused') {
		const presentation = await presentationFor(services, stringValue(form.get('app')), { request })
		return refuseLogin(
			services,
			request,
			{ requestId, client, principalId: null, reason: 'handoff_refused' },
			() => authFailurePage(presentation, reading.failure, 400),
		)
	}
	const handoff = handoffOf(reading)
	const redirect = handoffRedirectOr(handoff, stringValue(form.get('redirect')), services)
	const retry = {
		presentation: await presentationFor(services, handoff?.app ?? null, { request }),
		redirect,
		oidcEnabled: services.config.authentication.oidc.enabled,
		forgotEnabled: services.email !== null,
		selectAccount: selectsAccount(new URL(request.url)),
		...await loginDestinationFields(services, handoff, redirect),
	}
	if (!login.success) {
		return refuseLogin(
			services,
			request,
			{ requestId, client, principalId: null, reason: 'password_malformed' },
			() => loginPage({ ...retry, invalidCredentials: true }),
		)
	}
	const { email, password } = login.data
	const passwordWithinLimit = Array.from(password).length <= PASSWORD_MAX_CODE_POINTS

	const accountKey = await hashToken(`password-login:account:${email}`)
	const globalKey = await hashToken('password-login:global')
	const [accountThrottle, globalThrottle, lookup, device] = await Promise.all([
		services.repositories.passwords.getLoginThrottle(accountKey),
		services.repositories.passwords.getLoginThrottle(globalKey),
		services.repositories.passwords.lookupLogin(email),
		readKnownDevice(env, request),
	])
	const now = Math.floor(Date.now() / 1000)
	// A device cookie of another principal is ignored, so it neither exempts nor reveals which address it belongs to.
	const deviceKey = device !== null && lookup.status === 'found' && device.principalId === lookup.principal.id
		? await hashToken(`password-login:device:${device.deviceId}`)
		: null
	// Taken atomically, like the client bucket: a burst with one cookie gets exactly `DEVICE_MAX_ATTEMPTS` admitted.
	const knownDevice = deviceKey !== null && !await attemptBlocked(services, deviceKey, DEVICE_MAX_ATTEMPTS + 1)
	// A known device spends its own bucket instead of all three, so a client that fills them cannot lock it out.
	const blocked = !knownDevice && (
		await clientBlocked(services, 'password-login', clientAddress, LOGIN_CLIENT_MAX_ATTEMPTS)
		|| (accountThrottle?.blocked_until ?? 0) > now
		|| (globalThrottle?.blocked_until ?? 0) > now
	)
	let valid = false
	let needsRehash = false
	const stored = lookup.status === 'found'
		? {
			algorithm: lookup.credential.algorithm,
			parameters: lookup.credential.parameters,
			salt: lookup.credential.salt,
			passwordHash: lookup.credential.password_hash,
		}
		: null
	if (!blocked && passwordWithinLimit && stored !== null) {
		const verification = await services.passwordHasher.verify(password, stored)
		valid = verification.valid
		needsRehash = verification.needsRehash
	} else if (!blocked) {
		// Spend derivation work when the request is allowed but no verifier can run.
		await services.passwordHasher.hash(passwordWithinLimit ? password : 'oversized-password-dummy')
	}

	if (!blocked && valid && lookup.status === 'found' && stored !== null) {
		if (needsRehash) {
			// The same password under the current algorithm: the person's other sessions stay (ADR-0020). The rehash is an
			// optimization the next login retries, so a failed write never turns a proven password into a refused login.
			try {
				await services.repositories.passwords.rehashCredential(
					lookup.principal.id,
					stored,
					await services.passwordHasher.hash(password),
					selfEvent(requestId, lookup.principal.id, 'iam.password.rehash'),
				)
			} catch {
				console.error('Password rehash failed; the login goes on with the stored verifier')
			}
		}
		// The password is proven, so the device's attempts start over; the client bucket is never cleared.
		await Promise.all([
			services.repositories.passwords.clearLoginFailures(accountKey),
			deviceKey === null ? Promise.resolve() : services.repositories.passwords.clearLoginFailures(deviceKey),
		])
		// Only a recorded login earns a device cookie: `issueSession` sets it on its 302, after the second factor if any.
		return issueSession(request, services, env, ctx, {
			principalId: lookup.principal.id,
			signInRevision: lookup.principal.sign_in_revision,
			email: lookup.principal.email,
			authenticationMethod: 'password',
			redirect,
			reason: 'password_login',
			requestId,
			client,
			handoff,
			rememberDevice: true,
		})
	}

	// A known device's attempt is already counted in its own bucket.
	if (!blocked && !knownDevice) {
		await Promise.all([
			recordLoginFailure(services, accountKey, ACCOUNT_MAX_ATTEMPTS),
			recordLoginFailure(services, globalKey, GLOBAL_MAX_ATTEMPTS),
		])
	}
	return refuseLogin(
		services,
		request,
		{
			requestId,
			client,
			principalId: lookup.status === 'found' ? lookup.principal.id : null,
			reason: blocked ? 'password_throttled' : 'password_invalid',
		},
		() => loginPage({ ...retry, invalidCredentials: true }),
	)
}

async function recordLoginFailure(services: Services, loginKeyHash: string, maxAttempts: number): Promise<void> {
	await services.repositories.passwords.recordLoginFailure({
		loginKeyHash,
		windowSeconds: LOGIN_WINDOW_SECONDS,
		maxAttempts,
		blockSeconds: LOGIN_BLOCK_SECONDS,
	})
}

export async function handleForgotPassword(
	request: Request,
	services: Services,
	ctx: RequestContext,
	clientAddress: string | null,
	requestId: string,
): Promise<Response> {
	// The application the sign-in came from, named by the link and the form's `?app=`: the action keeps it, so the mail
	// and the pages speak its language and the completed reset lands in it.
	const presentation = await presentationFor(services, new URL(request.url).searchParams.get('app'), { request })
	if (!services.config.authentication.password.enabled) return authFailurePage(presentation, { kind: 'password_disabled' }, 404)
	if (request.method === 'GET') return forgotPasswordPage({ presentation })
	if (request.method !== 'POST') return methodNotAllowed()
	if (!sameOrigin(request, services.config)) return authFailurePage(presentation, { kind: 'cross_origin' }, 403)
	const form = await readForm(request)
	if (form === null) return authFailurePage(presentation, { kind: 'malformed_form' }, 400)
	const sent = forgotPasswordPage({ presentation, sent: true })
	const parsedEmail = emailSchema.safeParse(form.get('email'))
	if (services.email === null || !parsedEmail.success) return sent
	const email = parsedEmail.data
	const accountKey = await hashToken(`password-recovery:account:${email}`)
	const globalKey = await hashToken('password-recovery:global')
	const [accountThrottle, globalThrottle, clientOverLimit] = await Promise.all([
		services.repositories.passwords.getLoginThrottle(accountKey),
		services.repositories.passwords.getLoginThrottle(globalKey),
		clientBlocked(services, 'password-recovery', clientAddress, RECOVERY_CLIENT_MAX_ATTEMPTS),
	])
	const now = Math.floor(Date.now() / 1000)
	if (clientOverLimit || (accountThrottle?.blocked_until ?? 0) > now || (globalThrottle?.blocked_until ?? 0) > now) {
		return sent
	}
	await Promise.all([
		recordLoginFailure(services, accountKey, RECOVERY_ACCOUNT_MAX_ATTEMPTS),
		recordLoginFailure(services, globalKey, RECOVERY_GLOBAL_MAX_ATTEMPTS),
	])
	ctx.waitUntil(runForgotPassword(services, email, requestId, presentation).catch(() => console.error('Password recovery request failed')))
	return sent
}

async function runForgotPassword(services: Services, email: string, requestId: string, presentation: AppPresentation): Promise<void> {
	let lookup = await services.repositories.passwords.lookupActionUser(email)
	if (
		lookup.status === 'missing'
		&& !services.config.authentication.oidc.enabled
		&& matchingBootstrapEmail(email, services.config) !== null
	) {
		const principal = await safelyCreateBootstrapPrincipal(services, email, requestId)
		if (principal !== null) lookup = { status: 'found', principal, account: await services.repositories.passwords.getAccount(principal.id) }
	}

	if (lookup.status === 'found' && lookup.principal.disabled_at === null) {
		let purpose: PasswordActionPurpose | null = null
		if (lookup.account?.state === 'enabled') purpose = 'reset'
		if (lookup.account?.state === 'pending') purpose = 'enrollment'
		// A bootstrap admin's account is opted into enrollment in the batch that issues its token.
		const bootstrap = lookup.account === null && !services.config.authentication.oidc.enabled
			&& matchingBootstrapEmail(email, services.config) !== null
		if (bootstrap) purpose = 'enrollment'
		if (purpose !== null) {
			const action = await issuePasswordAction(services, { principal: lookup.principal, purpose, presentation }, {
				audit: recoveryEvent(requestId, lookup.principal.id, `iam.password.${purpose}.issue`),
				enableEnrollment: bootstrap,
			})
			await deliverPasswordAction(services, action)
		}
	}
}

async function safelyCreateBootstrapPrincipal(services: Services, email: string, requestId: string) {
	// Re-check through the case-insensitive, ambiguity-detecting lookup before the unique insert.
	const existing = await services.repositories.passwords.lookupActionUser(email)
	if (existing.status === 'found') return existing.principal
	if (existing.status === 'ambiguous') return null
	const canonical = matchingBootstrapEmail(email, services.config)
	if (canonical === null) return null
	try {
		// Its enrollment opt-in commits with the token `runForgotPassword` issues next.
		return await services.repositories.principals.inviteUser(
			canonical,
			canonical,
			(principalId) => recoveryEvent(requestId, principalId, 'iam.principal.bootstrap'),
		)
	} catch {
		const raced = await services.repositories.passwords.lookupActionUser(canonical)
		return raced.status === 'found' ? raced.principal : null
	}
}

export async function handlePasswordAction(
	request: Request,
	services: Services,
	env: AuthEnv,
	ctx: RequestContext,
	purpose: PasswordActionPurpose,
	requestId: string,
	client: RequestClient,
): Promise<Response> {
	// The link's `?app=` is a hint for the page's words and its `form-action`; the stored action decides where it lands.
	const linked = await presentationFor(services, new URL(request.url).searchParams.get('app'), { request })
	if (!services.config.authentication.password.enabled) return authFailurePage(linked, { kind: 'password_disabled' }, 404)
	const minLength = await passwordMinLength(services)
	if (request.method === 'GET') {
		return setPasswordPage({ presentation: linked, landingOrigin: await actionLandingOrigin(services, linked), purpose, minLength })
	}
	if (request.method !== 'POST') return methodNotAllowed()
	if (!sameOrigin(request, services.config)) return authFailurePage(linked, { kind: 'cross_origin' }, 403)
	const form = await readForm(request)
	if (form === null) return authFailurePage(linked, { kind: 'malformed_form' }, 400)
	const submitted = passwordActionFormSchema.safeParse({ token: form.get('token'), password: form.get('password') })
	if (!submitted.success) return invalidActionPage(linked)
	const { token: submittedToken, password } = submitted.data
	const tokenHash = await hashToken(submittedToken)
	const action = await services.repositories.passwords.inspectActionToken(tokenHash, purpose)
	if (action === null) return invalidActionPage(linked)
	const presentation = await presentationFor(services, action.app, { request, brand: linked.brand, locale: action.locale })
	const principal = await services.repositories.principals.getPrincipalById(action.principal_id)
	if (principal === null || principal.disabled_at !== null) return invalidActionPage(presentation)
	const policy = validatePassword(password, minLength, { email: principal.email, label: principal.label })
	if (!policy.ok) {
		return setPasswordPage({
			presentation,
			landingOrigin: await actionLandingOrigin(services, presentation),
			token: submittedToken,
			purpose,
			minLength,
			problem: policy.problem,
		})
	}
	const completed = await services.repositories.passwords.completeAction({
		tokenHash,
		purpose,
		password: await services.passwordHasher.hash(policy.password),
	}, selfEvent(requestId, principal.id, `iam.password.${purpose}.complete`))
	if (completed === null) return invalidActionPage(presentation)
	const completedPrincipal = await services.repositories.principals.getPrincipalById(completed.principalId)
	if (completedPrincipal === null || completedPrincipal.disabled_at !== null) return invalidActionPage(presentation)
	// An action that keeps an application lands on its registered origin, any other on the installation's landing
	// (`issueSession`); that application's proxy then signs the browser in through the normal handoff, which the
	// session issued here makes silent.
	return issueSession(request, services, env, ctx, {
		principalId: completedPrincipal.id,
		signInRevision: completedPrincipal.sign_in_revision,
		email: completedPrincipal.email,
		authenticationMethod: 'password',
		redirect: landingUrl(presentation),
		reason: purpose === 'enrollment' ? 'password_enrollment' : 'password_reset',
		requestId,
		client,
	})
}

function matchingBootstrapEmail(email: string, config: Config): string | null {
	const normalized = normalizeEmailIdentity(email)
	return config.bootstrapAdmins.has(normalized) ? normalized : null
}

/** The record of a change a principal made to its own credentials: by it, about it, and with no email in it. */
function selfEvent(requestId: string, principalId: string, action: string): AuditEventInput {
	return { requestId, principalId, principalLabel: principalId, app: 'propustka', action, resourceType: 'principal', resourceId: principalId }
}

/** The record of a change a public recovery request made: no principal is signed in, so the actor is anonymous. */
function recoveryEvent(requestId: string, principalId: string, action: string): AuditEventInput {
	return {
		requestId,
		principalId: null,
		principalLabel: 'password-recovery',
		app: 'propustka',
		action,
		resourceType: 'principal',
		resourceId: principalId,
		metadata: { delivery: 'email' },
	}
}
