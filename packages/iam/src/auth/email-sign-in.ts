// Signing in with an e-mailed link or an eight-digit code (ADR-0102). The request for a mail answers the same page for every
// address, before anything about the address is looked up; opening a link spends nothing; the link and the code spend one
// attempt, once, and both open their session through `issueSession`.

import { uuidv7 } from '@fabrika/platform'
import { IAM_APP } from '../admin/router'
import {
	type AppPresentation,
	appQuery,
	installationLanding,
	installationPresentation,
	landingUrl,
	presentationFor,
	type Reader,
	withPersonLocale,
} from '../app-presentation'
import { maySignInByEmail } from '../auth'
import { catalogFor } from '../catalog'
import { clientLabel } from '../client-label'
import type { AuditEventInput, EmailSignInAttemptRow, EmailSignInProof, InvitationRow, PrincipalRow } from '../db'
import { emailAddressHash, emailFieldSchema } from '../email-identity'
import { EMAIL_START_PATH, type EmailSignInDestination, maskedAddress, OTHER_ADDRESS_PARAM, type RequestedAddress } from '../email-sign-in-form'
import {
	EMAIL_CODE_PATH,
	EMAIL_INSPECT_PATH,
	EMAIL_OPEN_PATH,
	emailConfirmPage,
	emailInvalidLinkPage,
	emailOpenPage,
	emailSentPage,
} from '../email-sign-in-pages'
import type { RequestContext } from '../env'
import { normalizeOrigin, resolveReturnUrl } from '../handoff'
import { invitationOfLink, isOpenInvitation, reofferableInvitation, reofferInvitation } from '../membership'
import { EMAIL_SEND_DEADLINE_MS, renderEmail } from '../messages'
import { randomToken } from '../oidc'
import { authFailurePage, loginPage, type LoginPageEmail } from '../password-pages'
import { parseLocale } from '../person-locale'
import type { RequestClient } from '../repositories/audit'
import { isOpenAttempt } from '../repositories/email-sign-in'
import { unixNow } from '../repositories/sql'
import { hashToken, timingSafeEqualHex } from '../secret'
import type { Services } from '../services'
import { getSigner } from '../signing'
import { readCookie, serializeCookie } from './cookies'
import { methodNotAllowed, readForm, safeRedirect, sameOrigin } from './http'
import { type KnownDevice, readKnownDevice } from './known-device'
import type { AuthEnv } from './oidc-flight'
import { currentLogin, issueSession, type LoginRefusal, refuseLogin } from './sessions'
import { attemptBlocked, type AttemptLimit, isSpent } from './throttle'

/** Names the browser that asked, which alone may use the code. Host-only, outside the proxy's stripped `__Host-px_` prefix on purpose. */
export const EMAIL_ATTEMPT_COOKIE = '__Host-fabrika_email_attempt'

/** How long a link and its code work. */
export const EMAIL_SIGN_IN_TTL_SECONDS = 15 * 60

const QUARTER_HOUR = 15 * 60
const DAY = 24 * 60 * 60

/** Mails to one address, or for one proof of its own (`ownLimit`): five in 15 minutes, twenty in a day. */
const MAILS_BURST: AttemptLimit = { maxAttempts: 6, windowSeconds: QUARTER_HOUR }
const MAILS_DAY: AttemptLimit = { maxAttempts: 21, windowSeconds: DAY }
/** Mails to one address that one client address may ask for: five in a day, so no single client uses all twenty up. */
const CLIENT_MAILS_DAY: AttemptLimit = { maxAttempts: 6, windowSeconds: DAY }
/** Requests of one client address: thirty in 15 minutes. */
const CLIENT_REQUESTS: AttemptLimit = { maxAttempts: 31, windowSeconds: QUARTER_HOUR }
/** Requests of everybody whose client address IAM does not see, together: three hundred in 15 minutes. */
const UNSEEN_CLIENT_REQUESTS: AttemptLimit = { maxAttempts: 301, windowSeconds: QUARTER_HOUR }
/** Mails of the installation: a thousand in 15 minutes. */
const INSTALLATION_MAILS: AttemptLimit = { maxAttempts: 1_001, windowSeconds: QUARTER_HOUR }
/** Codes tried against one attempt, and in a day against one address or from one browser its person signed in before. */
const CODES_PER_ATTEMPT = 5
const CODES_DAY: AttemptLimit = { maxAttempts: 21, windowSeconds: DAY }
/** Wrong codes of one client address in a day, whatever addresses they are for. */
const CLIENT_CODES_DAY: AttemptLimit = { maxAttempts: 101, windowSeconds: DAY }

const INSTALLATION_KEY = 'email-sign-in:installation'

const TOKEN = /^[A-Za-z0-9_-]{32,128}$/
const BROWSER_ID = /^[A-Za-z0-9_-]{43}$/
const CODE = /^[0-9]{8}$/

interface Context {
	readonly request: Request
	readonly services: Services
	readonly env: AuthEnv
	readonly ctx: RequestContext
	readonly clientAddress: string | null
	readonly requestId: string
	readonly client: RequestClient
}

const POSTS: Readonly<Record<string, (context: Context) => Promise<Response>>> = {
	[EMAIL_START_PATH]: handleStart,
	[EMAIL_CODE_PATH]: handleCode,
	[EMAIL_INSPECT_PATH]: handleInspect,
	[EMAIL_OPEN_PATH]: handleOpen,
}

/** The answer of a route of the method, or null for a path that is none. While the method is off its routes do not exist. */
export function handleEmailSignIn(path: string, context: Context): Promise<Response> | null {
	const post = Object.hasOwn(POSTS, path) ? POSTS[path] : undefined
	if (post === undefined) return null
	if (!context.services.config.authentication.email.enabled) return Promise.resolve(new Response('Not found', { status: 404 }))
	if (context.request.method === 'POST') return post(context)
	return path === EMAIL_OPEN_PATH && context.request.method === 'GET' ? openPage(context) : Promise.resolve(methodNotAllowed())
}

/** What the sign-in page offers of the method: null while it is off, else the address this browser signed in before, if any. */
export async function loginPageEmail(request: Request, services: Services, env: AuthEnv): Promise<LoginPageEmail | null> {
	if (!services.config.authentication.email.enabled) return null
	if (new URL(request.url).searchParams.has(OTHER_ADDRESS_PARAM)) return { known: null }
	const email = (await knownPerson(services, await readKnownDevice(env, request)))?.email ?? null
	return { known: email === null ? null : maskedAddress(email) }
}

// ── Asking for a mail ─────────────────────────────────────────────────────────

/**
 * Ask for a sign-in mail. Everything before the answer depends on the request alone: its origin, its shape, its browser
 * and the limits, which are charged for an address nobody has too. Who the address belongs to, naming them on the attempt
 * and the mail come after it, so neither the page nor the time it takes says whether IAM knows the address.
 */
async function handleStart(context: Context): Promise<Response> {
	const { request, services, env, ctx } = context
	if (!sameOrigin(request, services.config)) return crossOrigin(context)
	const form = await readForm(request)
	if (form === null) return malformedForm(context)
	const asked = readAddress(form)
	const earlier = asked?.kind === 'link' ? await services.repositories.emailSignIn.findByToken(await hashToken(asked.token)) : null
	// A new mail in place of one that ran out is for the same invitation.
	const invitation = asked?.kind === 'invitation'
		? await invitationOfLink(services, asked.token)
		: earlier?.invitation_id == null
		? null
		: await services.repositories.membership.getInvitationById(earlier.invitation_id)
	// A sign-in for an invitation goes where the invitation does, whatever the form says.
	const { presentation, destination } = invitation === null
		? await readDestination(services, form.get('app'), form.get('redirect'), { request })
		: await readDestination(services, invitation.app, null, { request, locale: invitation.locale })
	const notMyComputer = form.get('ephemeral') === '1'
	const device = await readKnownDevice(env, request)
	const person = await knownPerson(services, device)
	const email = asked === null ? null : await askedMailbox(services, asked, { person, invitation, earlier })
	// Not an address, a browser that no longer knows its person, or a link too old to say whose it was: ask for the address.
	if (asked === null || email === null) {
		return loginPage({
			presentation,
			redirect: destination.returnUrl,
			passwordEnabled: false,
			oidcEnabled: false,
			forgotEnabled: false,
			email: { known: null, invalidAddress: asked === null, notMyComputer },
			...(destination.app === null ? {} : { app: destination.app }),
		})
	}

	const browser = attemptBrowser(request)
	const response = emailSentPage({ presentation, destination, address: asked, notMyComputer })
	response.headers.append('Set-Cookie', attemptCookie(browser))

	const emailHash = await emailAddressHash(email)
	// Who showed that the address is theirs spends limits of their own, so nobody else can use them up: a browser that signed it
	// in before, and a link that arrived there, a sign-in's or an invitation's, for as long as IAM remembers it.
	const ownLimit = asked.kind === 'link' || asked.kind === 'invitation'
		? `link:${emailHash}`
		: device !== null && person?.email === email
		? `device:${device.deviceId}`
		: null
	if (await requestRefused(services, { emailHash, ownLimit, clientAddress: context.clientAddress })) {
		ctx.waitUntil(record(context, null, 'email_start_throttled'))
		return response
	}
	const id = uuidv7()
	const token = randomToken(32)
	const expiresAt = unixNow() + EMAIL_SIGN_IN_TTL_SECONDS
	await services.repositories.emailSignIn.open({
		id,
		emailHash,
		tokenHash: await hashToken(token),
		browserHash: await hashToken(browser),
		app: destination.app,
		returnUrl: destination.returnUrl,
		locale: presentation.personLocale,
		clientLabel: clientLabel(request.headers.get('User-Agent')),
		ephemeral: notMyComputer,
		invitationId: invitation !== null && isOpenInvitation(invitation) ? invitation.id : null,
		expiresAt,
	})
	ctx.waitUntil(afterAnswer(context, () => deliver(context, { id, token, email, presentation, expiresAt, exempt: ownLimit !== null })))
	return response
}

/**
 * Run `work` once the answer has left: a turn of the event loop later, because a driver may do its first query at once and
 * the answer would wait for it. Work that fails sent nothing, and says so in `auth_log`: nobody else can tell.
 */
async function afterAnswer(context: Context, work: () => Promise<void>): Promise<void> {
	await new Promise((resolve) => setTimeout(resolve, 0))
	try {
		await work()
	} catch {
		console.error('A sign-in mail request failed')
		await record(context, null, 'email_send_failed')
	}
}

async function requestRefused(
	services: Services,
	{ emailHash, ownLimit, clientAddress }: { readonly emailHash: string; readonly ownLimit: string | null; readonly clientAddress: string | null },
): Promise<boolean> {
	if (ownLimit !== null) {
		const key = await hashToken(`email-sign-in:${ownLimit}`)
		return await attemptBlocked(services, key, MAILS_BURST) || await attemptBlocked(services, `${key}:day`, MAILS_DAY)
	}
	// An installation may not see its clients (`src/client-address.ts`). One count for them all then bounds what a flood of
	// made-up addresses writes, and is no client's share of an address.
	const client = await clientKey(clientAddress)
	if (await attemptBlocked(services, client, clientAddress === null ? UNSEEN_CLIENT_REQUESTS : CLIENT_REQUESTS)) return true
	// Read here and charged by a mail that goes out (`deliver`): made-up addresses must not spend it.
	if (await isSpent(services, await hashToken(INSTALLATION_KEY), INSTALLATION_MAILS)) return true
	const share = `${client}:${emailHash}`
	if (clientAddress !== null && await attemptBlocked(services, share, CLIENT_MAILS_DAY)) return true
	const refused = await attemptBlocked(services, `${emailHash}:mails`, MAILS_BURST)
		|| await attemptBlocked(services, `${emailHash}:mails:day`, MAILS_DAY)
	// The client's share counts mails, and this one goes to nobody.
	if (refused && clientAddress !== null) await services.repositories.passwords.takeBackLoginFailure(share)
	return refused
}

function clientKey(clientAddress: string | null): Promise<string> {
	return hashToken(clientAddress === null ? 'email-sign-in:unseen-clients' : `email-sign-in:client:${clientAddress}`)
}

/**
 * After the answer: find the person and send what they may have. A person the method is on for gets the link and the code; a
 * known one who signs in another way is told which way; a mailbox nobody here holds gets its open invitation again; nobody
 * else gets anything. A mail that does not go out leaves its row in `auth_log`, which an administrator reads; the person
 * sees the same page either way.
 */
async function deliver(
	context: Context,
	input: {
		readonly id: string
		readonly token: string
		readonly email: string
		readonly presentation: AppPresentation
		readonly expiresAt: number
		readonly exempt: boolean
	},
): Promise<void> {
	const { services, env } = context
	const lookup = await services.repositories.passwords.lookupActionUser(input.email)
	if (lookup.status === 'missing') return deliverInvitation(context, input)
	if (lookup.status !== 'found' || lookup.principal.disabled_at !== null) return
	const { principal, account } = lookup
	const { emailSignIn } = services.repositories
	const presentation = withPersonLocale(input.presentation, parseLocale(principal.locale))
	const allowed = maySignInByEmail(principal, services.config)
	if (allowed && !await emailSignIn.bindPrincipal(input.id, principal.id, presentation.personLocale)) return
	// Only requests at the same moment get here together over the limit; the ones after them were refused before the attempt.
	if (!input.exempt && await attemptBlocked(services, await hashToken(INSTALLATION_KEY), INSTALLATION_MAILS)) {
		return record(context, principal.id, 'email_start_throttled')
	}
	const idempotencyKey = `iam-email-sign-in-${input.id}`
	try {
		if (services.email === null) throw new Error('no transport')
		const message = allowed
			? await renderEmail(services, {
				to: input.email,
				presentation,
				kind: 'signIn',
				values: {
					appName: presentation.displayName,
					recipient: input.email,
					actionUrl: linkUrl(services, presentation, input.token),
					code: await (await getSigner(env)).emailCode(input.id),
					expiresAt: input.expiresAt,
				},
				idempotencyKey,
			})
			: {
				to: input.email,
				idempotencyKey,
				...catalogFor(presentation.locale).otherSignIn({
					appName: presentation.displayName,
					singleSignOn: services.config.authentication.oidc.enabled && principal.affiliation === 'internal',
					password: services.config.authentication.password.enabled && account?.state === 'enabled',
				}),
			}
		await services.email.send(message, AbortSignal.timeout(EMAIL_SEND_DEADLINE_MS))
	} catch {
		// A provider's error may carry the address or the message.
		console.error('A sign-in mail could not be sent')
		await record(context, principal.id, 'email_send_failed')
	}
}

/**
 * Send a mailbox nobody here holds its open invitation again, when accepting it would let them in by mail. The limit is
 * charged before the link is replaced: a mail that may not go out leaves the one the person has working. No browser knows
 * a person that is not there, so none is exempt from it.
 */
async function deliverInvitation(
	context: Context,
	input: { readonly email: string; readonly presentation: AppPresentation },
): Promise<void> {
	const { services } = context
	const offer = await reofferableInvitation(services, input.email, input.presentation.app)
	if (offer === null) return
	if (await attemptBlocked(services, await hashToken(INSTALLATION_KEY), INSTALLATION_MAILS)) {
		return record(context, null, 'email_start_throttled')
	}
	try {
		await reofferInvitation(services, offer, context.requestId)
	} catch {
		console.error('An invitation could not be sent again')
		await record(context, null, 'email_send_failed')
	}
}

/** The token rides behind the `#`, so no request, log or referrer holds it; the page's script posts it. */
function linkUrl(services: Services, presentation: AppPresentation, token: string): string {
	const url = new URL(`${EMAIL_OPEN_PATH}${appQuery(presentation)}`, services.config.issuer)
	url.hash = new URLSearchParams({ token }).toString()
	return url.toString()
}

// ── The code ──────────────────────────────────────────────────────────────────

/**
 * Sign in the browser that asked, by the code. A try is counted before it is compared, on the attempt and for the day, and
 * the answer reads those counts, so a burst gets no more of them; the day's counts of a right one are taken back once it
 * has signed in. An attempt that names nobody is counted, compared and refused like a wrong code, and the page is the same
 * whether the code was wrong or one too many.
 */
async function handleCode(context: Context): Promise<Response> {
	const { request, services, env, ctx } = context
	if (!sameOrigin(request, services.config)) return crossOrigin(context)
	const form = await readForm(request)
	if (form === null) return malformedForm(context)
	const asked = readAddress(form)
	if (asked === null) return malformedForm(context)
	const { presentation, destination } = await readDestination(services, form.get('app'), form.get('redirect'), { request })
	const again = () => emailSentPage({ presentation, destination, address: asked, notMyComputer: form.get('ephemeral') === '1', refusedCode: true })
	const refuse = (attempt: EmailSignInAttemptRow | null, reason: LoginRefusal) =>
		refuseLogin(services, request, { requestId: context.requestId, client: context.client, principalId: attempt?.principal_id ?? null, reason }, again)

	const code = (form.get('code') ?? '').replaceAll(/\s/g, '')
	// Not eight digits is a slip of the hand and no guess: it costs nothing.
	if (!CODE.test(code)) return again()
	const browser = readCookie(request.headers.get('Cookie'), EMAIL_ATTEMPT_COOKIE)
	const attempt = browser === null ? null : await services.repositories.emailSignIn.spendCodeAttempt(await hashToken(browser))
	if (attempt === null) return refuse(null, 'email_code_invalid')

	const counts = await dayCounts(context, attempt)
	const right = timingSafeEqualHex(code, await (await getSigner(env)).emailCode(attempt.id))
	if (attempt.code_attempts > CODES_PER_ATTEMPT) return refuse(attempt, 'email_code_throttled')
	for (const { key, limit } of counts) {
		if (await attemptBlocked(services, key, limit)) return refuse(attempt, 'email_code_throttled')
	}
	const signedIn = right
		? await signIn(context, attempt, 'code', {
			...await codeLanding(context, attempt, { presentation, destination }),
			ephemeral: attempt.ephemeral === 1,
		})
		: null
	if (signedIn === null) return refuse(attempt, 'email_code_invalid')
	// Lost, it costs the person one try of the day.
	for (const { key } of counts) {
		ctx.waitUntil(services.repositories.passwords.takeBackLoginFailure(key).catch(() => console.error('A code try could not be taken back')))
	}
	return signedIn
}

/**
 * What a code counts towards for the day: a browser that signed the person in before has a count of its own, any other the
 * client's, so one client does not guess at everybody's address, and then the address'. No count is the installation's:
 * whoever used it up would take the code from everybody. That is why clients IAM does not see have none together.
 */
async function dayCounts(
	{ request, env, clientAddress }: Context,
	attempt: EmailSignInAttemptRow,
): Promise<{ readonly key: string; readonly limit: AttemptLimit }[]> {
	const device = await readKnownDevice(env, request)
	if (device !== null && device.principalId === attempt.principal_id) {
		return [{ key: `${await hashToken(`email-sign-in:device:${device.deviceId}`)}:codes`, limit: CODES_DAY }]
	}
	const address = { key: `${attempt.email_hash}:codes`, limit: CODES_DAY }
	return clientAddress === null ? [address] : [{ key: `${await clientKey(clientAddress)}:codes`, limit: CLIENT_CODES_DAY }, address]
}

/**
 * Where a code lands: where the attempt was going, like its link. A person with tabs of two applications may type the code
 * of the newest mail into the page of the other one, whose `form-action` admits its own origin alone; that sign-in lands
 * where the page was going, because the browser would stop the other landing.
 */
async function codeLanding(
	{ request, services }: Context,
	attempt: EmailSignInAttemptRow,
	page: { readonly presentation: AppPresentation; readonly destination: EmailSignInDestination },
): Promise<{ readonly presentation: AppPresentation; readonly destination: EmailSignInDestination }> {
	const asked = await readDestination(services, attempt.app, attempt.return_url, { request, locale: attempt.locale, brand: page.presentation.brand })
	return asked.destination.origin === page.destination.origin ? asked : page
}

// ── The link ──────────────────────────────────────────────────────────────────

async function openPage({ request, services }: Context): Promise<Response> {
	return emailOpenPage(await presentationFor(services, new URL(request.url).searchParams.get('app'), { request }))
}

/** Say what a link is. It spends nothing, so a mail scanner that runs the page's script changes nothing either. */
async function handleInspect(context: Context): Promise<Response> {
	const { request, services, env } = context
	if (!sameOrigin(request, services.config)) return crossOrigin(context)
	const link = await readLink(context)
	if (link === null) return malformedForm(context)
	if (link.open === null) return invalidLink(link)
	const { attempt, email } = link.open
	const held = await currentLogin(request, services)
	return emailConfirmPage({
		presentation: link.presentation,
		destination: link.destination,
		token: link.token,
		address: email,
		elsewhere: await isOwnBrowser(request, attempt) ? null : {
			from: attempt.client_label,
			minutesAgo: Math.max(0, Math.floor((unixNow() - attempt.created_at) / 60)),
			code: await (await getSigner(env)).emailCode(attempt.id),
		},
		ends: held === null ? null : { samePerson: held.principal.id === attempt.principal_id, label: held.principal.email ?? held.principal.id },
	})
}

/** Sign in this browser, by the link the person confirmed here. */
async function handleOpen(context: Context): Promise<Response> {
	const { request, services } = context
	if (!sameOrigin(request, services.config)) return crossOrigin(context)
	const link = await readLink(context)
	if (link === null) return malformedForm(context)
	const attempt = link.open?.attempt ?? null
	if (attempt !== null) {
		// Elsewhere the computer is not the one the person described when they asked, so its page asks again.
		const ephemeral = await isOwnBrowser(request, attempt) ? attempt.ephemeral === 1 : link.notMyComputer
		const signedIn = await signIn(context, attempt, 'link', { ...link, ephemeral })
		if (signedIn !== null) return signedIn
	}
	const principalId = link.attempt?.principal_id ?? null
	return refuseLogin(
		services,
		request,
		{ requestId: context.requestId, client: context.client, principalId, reason: 'email_link_invalid' },
		() => invalidLink(link),
	)
}

interface ReadLink {
	readonly token: string
	/** The attempt the token names, ended or not; null when there is none, or none any more. */
	readonly attempt: EmailSignInAttemptRow | null
	/** The same attempt while it may still sign its person in, and their address. */
	readonly open: { readonly attempt: EmailSignInAttemptRow; readonly email: string } | null
	readonly presentation: AppPresentation
	readonly destination: EmailSignInDestination
	readonly notMyComputer: boolean
}

/** The link a form carries, or null for a body that is no form. */
async function readLink({ request, services }: Context): Promise<ReadLink | null> {
	const form = await readForm(request)
	if (form === null) return null
	const token = form.get('token') ?? ''
	const attempt = TOKEN.test(token) ? await services.repositories.emailSignIn.findByToken(await hashToken(token)) : null
	const app = attempt === null ? new URL(request.url).searchParams.get('app') : attempt.app
	const words = await readDestination(services, app, attempt?.return_url ?? null, { request, locale: attempt?.locale ?? null })
	const principal = attempt === null ? null : await attemptPerson(services, attempt)
	const open = attempt !== null && principal !== null && isOpenAttempt(attempt, unixNow()) ? { attempt, email: principal.email } : null
	return { token, attempt, open, notMyComputer: form.get('ephemeral') === '1', ...words }
}

function invalidLink(link: ReadLink): Response {
	const { presentation, destination } = link
	// The address is on the attempt's person; the page neither shows it nor needs it typed again. What they said of the
	// computer comes back as a box they see: the browser that asked cannot be told any more, its cookie ended with the link.
	return emailInvalidLinkPage({
		presentation,
		destination,
		address: link.attempt?.principal_id == null ? null : { kind: 'link', token: link.token },
		notMyComputer: link.notMyComputer || link.attempt?.ephemeral === 1,
	})
}

// ── Both ──────────────────────────────────────────────────────────────────────

type Person = PrincipalRow & { readonly email: string }

/**
 * The person an attempt may sign in now, or null: read when it is used, so a person disabled, moved to another address or
 * no longer allowed since the mail went out does not come in with it.
 */
async function attemptPerson(services: Services, attempt: EmailSignInAttemptRow): Promise<Person | null> {
	if (attempt.principal_id === null) return null
	const principal = await services.repositories.principals.getPrincipalById(attempt.principal_id)
	if (principal === null || principal.type !== 'user' || principal.disabled_at !== null || !maySignInByEmail(principal, services.config)) return null
	const { email } = principal
	return email !== null && await emailAddressHash(email) === attempt.email_hash ? { ...principal, email } : null
}

/** Spend the attempt and open the login it is for; null when it signs nobody in, or something else spent it first. */
async function signIn(
	context: Context,
	attempt: EmailSignInAttemptRow,
	proof: EmailSignInProof,
	input: { readonly destination: EmailSignInDestination; readonly presentation: AppPresentation; readonly ephemeral: boolean },
): Promise<Response | null> {
	const { request, services, env, ctx, requestId, client } = context
	const person = await attemptPerson(services, attempt)
	if (person === null || !await services.repositories.emailSignIn.consume(attempt.id, proof)) return null
	// Before the session, as an identity provider's claim does: one of a person not active yet would be worth nothing.
	if (person.activated_at === null) {
		await services.repositories.principals.activateUser(person.id, selfEvent(requestId, person.id, 'iam.principal.activate'))
	}
	// The attempt's cookie stays for its fifteen minutes: the browser may wait for another mail, asked for meanwhile.
	return issueSession(request, services, env, ctx, {
		principalId: person.id,
		email: person.email,
		authenticationMethod: 'email',
		// The application's proxy then starts its own handoff, which a login moments old completes without a question. The
		// one that was under way when the person asked may be older than its ten minutes, or in another browser. Read before
		// the attempt was spent, so nothing is left to fail between the session and the answer that carries its cookie.
		redirect: input.destination.landing,
		reason: proof === 'link' ? 'email_link_login' : 'email_code_login',
		requestId,
		client,
		rememberDevice: !input.ephemeral,
		ephemeral: input.ephemeral,
		attemptId: attempt.id,
		app: input.destination.app,
		brand: input.presentation.brand,
		invitationId: attempt.invitation_id,
	})
}

/**
 * Where a sign-in lands: the application's registered origin, IAM's own, else the application's or the installation's
 * landing. Read from a form when the mail is asked for and from the attempt when its link is used, against the registry both
 * times.
 */
async function readDestination(
	services: Services,
	app: string | null,
	redirect: string | null,
	reader: Reader,
): Promise<{ presentation: AppPresentation; destination: EmailSignInDestination }> {
	const presentation = await presentationFor(services, app, reader)
	const known = presentation.app
	const returnUrl = redirect === null || redirect === ''
		? null
		: known === null
		? safeRedirect(redirect, services.config)
		: await resolveReturnUrl(services, known, redirect)
	const landing = returnUrl ?? landingUrl(presentation) ?? await installationLanding(services)
	return { presentation, destination: { app: known, returnUrl, landing, origin: normalizeOrigin(landing) } }
}

/** Which mailbox a form names, or null when it names none. */
function readAddress(form: URLSearchParams): RequestedAddress | null {
	const token = form.get('token')
	if (token !== null) return TOKEN.test(token) ? { kind: 'link', token } : null
	const invitation = form.get('invitation')
	if (invitation !== null) return TOKEN.test(invitation) ? { kind: 'invitation', token: invitation } : null
	if (form.get('known') === '1') return { kind: 'known' }
	const email = emailFieldSchema.safeParse(form.get('email'))
	return email.success ? { kind: 'typed', email: email.data } : null
}

/** The mailbox a request names, or null when it no longer names one. `invitation` and `earlier` are what its token is for. */
async function askedMailbox(
	services: Services,
	asked: RequestedAddress,
	known: {
		readonly person: PrincipalRow | null
		readonly invitation: InvitationRow | null
		readonly earlier: EmailSignInAttemptRow | null
	},
): Promise<string | null> {
	switch (asked.kind) {
		case 'typed':
			return asked.email
		case 'known':
			return known.person?.email ?? null
		// The person the link was for, whether or not it still works: whoever holds it read that mailbox.
		case 'link':
			return known.earlier === null ? null : (await attemptPerson(services, known.earlier))?.email ?? null
		case 'invitation':
			return known.invitation?.email ?? null
	}
}

/** The person this browser signed in before, while the method is on for them. */
async function knownPerson(services: Services, device: KnownDevice | null): Promise<PrincipalRow | null> {
	if (device === null) return null
	const principal = await services.repositories.principals.getPrincipalById(device.principalId)
	return principal !== null && principal.disabled_at === null && maySignInByEmail(principal, services.config) ? principal : null
}

/** This browser's name on its attempts: the one it holds, or a new one. */
function attemptBrowser(request: Request): string {
	const held = readCookie(request.headers.get('Cookie'), EMAIL_ATTEMPT_COOKIE)
	return held !== null && BROWSER_ID.test(held) ? held : randomToken(32)
}

function attemptCookie(browser: string): string {
	return serializeCookie(EMAIL_ATTEMPT_COOKIE, browser, {
		httpOnly: true,
		secure: true,
		sameSite: 'Lax',
		maxAge: EMAIL_SIGN_IN_TTL_SECONDS,
		path: '/',
	})
}

async function isOwnBrowser(request: Request, attempt: EmailSignInAttemptRow): Promise<boolean> {
	const held = readCookie(request.headers.get('Cookie'), EMAIL_ATTEMPT_COOKIE)
	return held !== null && timingSafeEqualHex(await hashToken(held), attempt.browser_hash)
}

async function crossOrigin({ request, services, requestId, client }: Context): Promise<Response> {
	return refuseLogin(
		services,
		request,
		{ requestId, client, principalId: null, reason: 'login_cross_origin' },
		async () => authFailurePage(await installationPresentation(services, { request }), { kind: 'cross_origin' }, 403),
	)
}

async function malformedForm({ request, services }: Context): Promise<Response> {
	return authFailurePage(await installationPresentation(services, { request }), { kind: 'malformed_form' }, 400)
}

/** A row for what the answer did not say. The answer is gone, so a row that cannot be written is only reported. */
async function record({ services, requestId, client }: Context, principalId: string | null, reason: LoginRefusal): Promise<void> {
	try {
		await services.repositories.audit.writeAuthLog({ requestId, client, app: IAM_APP, kind: 'authenticate', principalId, decision: 'deny', reason })
	} catch {
		console.error('A sign-in mail request could not be recorded')
	}
}

/** The record of a change a principal made to its own account: by it, about it, and with no email in it. */
function selfEvent(requestId: string, principalId: string, action: string): AuditEventInput {
	return { requestId, principalId, principalLabel: principalId, app: 'propustka', action, resourceType: 'principal', resourceId: principalId }
}
