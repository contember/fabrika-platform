import {
	AGENT_CLIENT_ID,
	type AgentGrantScope,
	agentGrantScopeTokens,
	type AgentScopeMode,
	agentScopeToken,
	DEFAULT_LOCALE,
	matchAction,
	narrowToAgentGrant,
	narrowToClientGrant,
	NO_CONSENT,
	parseAgentGrantScope,
	parseAgentScope,
	parseAppEnvironmentId,
	type PermissionEntry,
} from '@fabrika/auth-core'
import { CONTROL_APP_ID, CONTROL_CLI_RESOURCES } from '@fabrika/control-contract'
import {
	AGENT_GRANT_MAX_LIFETIME_SECONDS,
	type AgentWriteGate,
	IAM_ADMIN_GRANT_MAX_LIFETIME_SECONDS,
	IAM_BINDING_PREFIX,
	isOAuthDeviceGrantLifetime,
	OAUTH_CLI_GRANT_MAX_LIFETIME_SECONDS,
	OAUTH_DEVICE_GRANT_LIFETIMES_SECONDS,
	type OAuthDeviceGrantLifetime,
	type OAuthResourceDto,
} from '@fabrika/iam-contract'
import { agentModeTakesPasskey, agentWriteGate, applicationResource, approvableAgentScopes } from './agent-resource'
import { parsePresentation } from './app-presentation'
import { sessionEndsAt } from './auth'
import { ACCOUNT_PATH } from './auth/account'
import { clearCookie, readCookie, serializeCookie } from './auth/cookies'
import { readForm, redirectHeaders, sameOrigin } from './auth/http'
import { ceremonyContext, ceremonyPage, credentialField } from './auth/passkey-pages'
import { currentSession } from './auth/sessions'
import {
	actionWords,
	allNamed,
	ASKED_ACTIONS_CHANGED,
	ASKED_FIELD,
	type AskedActions,
	askedActions,
	askedField,
	askedId,
	ASKS_BY_NAME,
	consentRuleFor,
	denyButton,
	namedBoxes,
	NOT_ALL_NAMED,
	NOTHING_ASKED,
	sameAsked,
	storedConsent,
} from './consent-boxes'
import { type PrincipalRow, principalStatus } from './db'
import { escapeHtml } from './html'
import { installationBrand } from './installation-brand'
import { isIamAdminResource, scopeCeiling, servesClient } from './oauth'
import type { OAuthConfig } from './oauth-config'
import {
	type AttemptRequest,
	attemptRequest,
	enterUserCode,
	formatUserCode,
	normalizeUserCode,
	OAUTH_DEVICE_PATH,
	userCodeHash,
} from './oauth-device'
import { assertionSchema, issueAssertionChallenge, relyingParty, verifyPasskeyAssertion } from './passkeys'
import { htmlPage } from './password-pages'
import { type AppActionRow, consentRuleOf } from './repositories/app-schema'
import type { OAuthDeviceAuthorizationRow, PasskeyConfirmation } from './repositories/oauth'
import type { SignedInSessionRow } from './repositories/sessions'
import { unixNow } from './repositories/sql'
import { resolveAuthorityAt } from './resolve'
import { hashToken } from './secret'
import type { Services } from './services'
import { parseStoredValueList } from './stored-permissions'

const LIFETIME_LABELS: Record<OAuthDeviceGrantLifetime, string> = {
	3600: '1 hour',
	86_400: '24 hours',
	604_800: '7 days',
	2_592_000: '30 days',
}

/**
 * `/oauth/device`: a signed-in person enters the code a device shows, reads what it asks for and decides. A GET never
 * decides. It looks up the code its URL carries (`verification_uri_complete`) only when the person started the
 * navigation (`personStarted`, a click on a link on another page included) or carried it across their sign-in
 * (`DEVICE_LINK_COOKIE`). Another page reaches the lookup only through a user activation on it (a click or a
 * keypress, which its script may turn into the navigation) or a completed sign-in, one entry each; a navigation without
 * one gets the entry form and spends nothing.
 */
export async function handleDevicePage(request: Request, services: Services, config: OAuthConfig): Promise<Response> {
	if (request.method !== 'GET' && request.method !== 'POST') {
		return new Response(null, { status: 405, headers: { allow: 'GET, POST', 'cache-control': 'no-store' } })
	}
	if (request.method === 'POST' && !sameOrigin(request, services.config)) {
		return page(services, 'Not allowed', '<p>The form was not submitted from this page.</p>', 403)
	}
	const signedIn = await signedInPerson(request, services)
	if (signedIn === null) {
		if (request.method === 'POST') return page(services, 'Signed out', '<p>Your sign-in has ended. Open the link from your terminal again.</p>', 401)
		const back = `${services.config.issuer}${OAUTH_DEVICE_PATH}${new URL(request.url).search}`
		const headers = redirectHeaders(`${services.config.issuer}/auth/login?redirect=${encodeURIComponent(back)}`)
		const code = linkedCode(request)
		if (code !== null && personStarted(request)) {
			headers.append(
				'set-cookie',
				serializeCookie(DEVICE_LINK_COOKIE, await deviceLinkHash(code), {
					maxAge: DEVICE_LINK_SECONDS,
					httpOnly: true,
					secure: true,
					sameSite: 'Lax',
				}),
			)
		}
		return new Response(null, { status: 302, headers })
	}
	if (signedIn === 'refused') return page(services, 'Not allowed', '<p>This account cannot authorize devices.</p>', 403)
	const sessionEnd = sessionEndsAt(signedIn.session, services.config)
	if (request.method === 'GET') {
		const carried = readCookie(request.headers.get('cookie'), DEVICE_LINK_COOKIE)
		const response = await linkedPage(request, services, config, signedIn.principal, sessionEnd, carried)
		if (carried !== null) response.headers.append('set-cookie', clearCookie(DEVICE_LINK_COOKIE))
		return response
	}
	const form = await readForm(request)
	const rawCode = form?.get('user_code') ?? ''
	const entry = await enterUserCode(services, signedIn.principal.id, rawCode)
	if (entry.kind === 'throttled') return tooManyEntries(services)
	if (entry.kind === 'unknown') return entryPage(services, signedIn.principal, '', CODE_NOT_VALID)
	const decision = form?.get('decision')
	if (decision === null || decision === undefined) {
		return consentPage(services, config, signedIn.principal, entry.attempt, entry.userCode, sessionEnd)
	}
	const hash = await userCodeHash(entry.userCode)
	const now = unixNow()
	if (decision === 'deny') {
		await services.repositories.oauth.denyDeviceAuthorization(hash, now)
		return page(services, 'Access denied', '<p>The device was not given access. You can close this page.</p>')
	}
	const lifetime = Number(form?.get('lifetime'))
	if (decision !== 'approve' || !isOAuthDeviceGrantLifetime(lifetime)) return page(services, 'Not allowed', '<p>The decision is missing.</p>', 400)
	const asked = attemptRequest(entry.attempt)
	if (asked === null) return notAvailable(services)
	// The page offers nothing longer, and a posted form is the browser's word, so the bound is checked here too.
	const { longest } = lifetimeBounds(services, entry.attempt.client_id, asked)
	if (lifetime > longest) return page(services, 'Not allowed', `<p>This access lasts ${LIFETIME_LABELS[longest]} at most.</p>`, 400)
	// An agent's grant is approved at the scope and the actions the page offered, never more than the request (ADR-0090 §2).
	let scopes: string | undefined
	let passkey: PasskeyConfirmation | undefined
	const declaredActions = await services.repositories.appSchema.listAppActions(entry.attempt.app)
	let consent: AskedActions
	if (entry.attempt.client_id === AGENT_CLIENT_ID) {
		const gate = await agentWriteGate(services, entry.attempt.app)
		const offered = { scope: form?.get('scope') ?? null, actions: form?.getAll('action') ?? [] }
		const chosen = approvedAgentGrant(asked, offered, gate, await holdsPasskey(services, signedIn.principal.id))
		if (chosen === 'no_action') {
			return page(services, 'No action chosen', '<p>Allow at least one action, or deny the request. Open the link from your terminal again.</p>', 400)
		}
		if (chosen === null) return page(services, 'Not allowed', '<p>That scope cannot be approved for this request.</p>', 400)
		// A mark that came while the page was open found its action checked in advance, which is no answer to it.
		const shown = agentAsked(declaredActions, parseAgentGrantScope(asked.scopes)?.actions ?? null)
		if (!await sameAsked(shown, form?.get(ASKED_FIELD))) return page(services, 'Not allowed', `<p>${ASKED_ACTIONS_CHANGED}</p>`, 409)
		// A grant that lists its actions says it all; one that does not was given without every action that asks.
		consent = chosen.actions === null ? shown : NOTHING_ASKED
		scopes = JSON.stringify(agentGrantScopeTokens(chosen))
		if (agentModeTakesPasskey(chosen.scope.mode, gate)) {
			const confirmed = await confirmWithPasskey(services, signedIn.principal.id, form, {
				userCodeHash: hash,
				userCode: entry.userCode,
				granted: chosen,
				lifetime,
				asked: await askedId(shown),
			})
			if (confirmed instanceof Response) return confirmed
			passkey = confirmed
		}
	} else {
		const resources = cliResources(config, entry.attempt, asked) ?? []
		consent = askedActions(declaredActions, resources.flatMap((resource) => scopeCeiling(resource, asked.scopes) ?? []))
		if (!await allNamed(consent, (name) => form?.get(name))) return page(services, 'Not allowed', `<p>${NOT_ALL_NAMED}</p>`, 400)
	}
	// The grant stays bound to this IAM session and ends with it, an OIDC login's cap included.
	const grantExpiresAt = Math.min(now + lifetime, sessionEnd)
	const approved = await services.repositories.oauth.approveDeviceAuthorization(
		hash,
		{
			principalId: signedIn.principal.id,
			sessionId: signedIn.session.id,
			grantExpiresAt,
			consent: storedConsent(consent),
			...(scopes === undefined ? {} : { scopes }),
			...(passkey === undefined ? {} : { passkey }),
		},
		now,
	)
	if (!approved) return page(services, 'Expired', '<p>This request was decided already, or it has expired.</p>', 409)
	return page(
		services,
		'Access granted',
		`<p>The device has access. Return to your terminal; you can close this page.</p>
		<p>Your <a href="${ACCOUNT_PATH}">account page</a> lists what has access to your account, and ends it.</p>`,
	)
}

const CODE_NOT_VALID = 'That code is not valid, or it has expired.'

/**
 * Carries a person-started link across a sign-in that returns through another site (an OIDC provider), which the
 * browser reports as `cross-site`. Set only by a person-started GET, bound to its code, spent by the next GET.
 */
const DEVICE_LINK_COOKIE = '__Host-fabrika_device_link'
const DEVICE_LINK_SECONDS = 600

function deviceLinkHash(code: string): Promise<string> {
	return hashToken(`oauth-device-link:${code}`)
}

/** The well-formed code a GET's URL carries (`verification_uri_complete`), or null. */
function linkedCode(request: Request): string | null {
	const offered = new URL(request.url).searchParams.get('user_code')
	return offered === null ? null : normalizeUserCode(offered)
}

/**
 * A signed-in GET: the decision for a link the person opened (or carried across their sign-in), the entry form, spending
 * nothing, for anything else.
 */
async function linkedPage(
	request: Request,
	services: Services,
	config: OAuthConfig,
	principal: PrincipalRow,
	sessionEnd: number,
	carried: string | null,
): Promise<Response> {
	const code = linkedCode(request)
	if (code === null) return entryPage(services, principal, '', null)
	if (!personStarted(request) && carried !== await deviceLinkHash(code)) return entryPage(services, principal, formatUserCode(code), null)
	const linked = await enterUserCode(services, principal.id, code)
	if (linked.kind === 'throttled') return tooManyEntries(services)
	if (linked.kind === 'unknown') return entryPage(services, principal, '', CODE_NOT_VALID)
	return consentPage(services, config, principal, linked.attempt, linked.userCode, sessionEnd)
}

function tooManyEntries(services: Services): Promise<Response> {
	return page(services, 'Too many attempts', '<p>Too many wrong codes. Wait ten minutes and try again.</p>', 429)
}

/**
 * A navigation the person started: a link opened from the terminal or typed (`none`), IAM's own password or passkey
 * sign-in sending them back (`same-origin`), or a top-level document navigation from another page, on a sibling host
 * (`same-site`: the console, or an application) or another site (`cross-site`), that the browser alone marks
 * user-activated (`Sec-Fetch-User: ?1`): a click on a link there, or a script acting on the person's click or keypress,
 * one navigation per activation. Anything else, a browser without `Sec-Fetch-*` included, gets the entry form.
 */
function personStarted(request: Request): boolean {
	const site = request.headers.get('Sec-Fetch-Site')
	if (site === 'none' || site === 'same-origin') return true
	return (site === 'same-site' || site === 'cross-site')
		&& request.headers.get('Sec-Fetch-User') === '?1'
		&& request.headers.get('Sec-Fetch-Mode') === 'navigate'
		&& request.headers.get('Sec-Fetch-Dest') === 'document'
}

/** The code, large, for the person to compare with the one their terminal shows (RFC 8628 §5.4). */
function codeToCompare(userCode: string): string {
	return `<p class="user-code">Check that your terminal shows this code: <code>${escapeHtml(formatUserCode(userCode))}</code></p>`
}

async function signedInPerson(
	request: Request,
	services: Services,
): Promise<{ session: SignedInSessionRow; principal: PrincipalRow } | 'refused' | null> {
	const session = await currentSession(request, services)
	if (session === null) return null
	const principal = await services.repositories.principals.getPrincipalById(session.principal_id)
	if (principal === null || principal.type !== 'user' || principalStatus(principal) !== 'active') return 'refused'
	return { session, principal }
}

async function entryPage(services: Services, principal: PrincipalRow, code: string, problem: string | null): Promise<Response> {
	return page(
		services,
		'Connect a device',
		`<h1>Connect a device</h1>
		<p>Signed in as <strong>${escapeHtml(principal.label)}</strong>.</p>
		${problem === null ? '' : `<p role="alert">${escapeHtml(problem)}</p>`}
		<p>Enter the code your terminal shows. Only enter a code you started yourself.</p>
		<form method="post" action="${OAUTH_DEVICE_PATH}">
		<label for="user_code">Code</label>
		<input id="user_code" name="user_code" value="${escapeHtml(code)}" autocomplete="off" autocapitalize="characters" spellcheck="false" required>
		<button>Continue</button></form>`,
		problem === null ? 200 : 400,
	)
}

async function consentPage(
	services: Services,
	config: OAuthConfig,
	principal: PrincipalRow,
	attempt: OAuthDeviceAuthorizationRow,
	userCode: string,
	sessionEnd: number,
): Promise<Response> {
	if (attempt.client_id === AGENT_CLIENT_ID) return agentConsentPage(services, principal, attempt, userCode, sessionEnd)
	const request = attemptRequest(attempt)
	const resources = request === null ? null : cliResources(config, attempt, request)
	if (request === null || resources === null) return notAvailable(services)
	const authority = await resolveAuthorityAt(services, principal, attempt.app)
	const declaredActions = await services.repositories.appSchema.listAppActions(attempt.app)
	const asked = askedActions(declaredActions, resources.flatMap((resource) => scopeCeiling(resource, request.scopes) ?? []))
	const rule = consentRuleFor(consentRuleOf(declaredActions), asked.named.map((row) => row.action), [])
	const sections = resources.map((resource) => {
		const ceiling = scopeCeiling(resource, request.scopes) ?? []
		const permissions = narrowToClientGrant(authority.permissions, ceiling, rule)
		// A scope that covers an action by a pattern does not name it.
		const withheld = withheldActions(declaredActions, narrowToClientGrant(authority.permissions, ceiling, NO_CONSENT))
			.filter(({ action }) => !permissions.some((permission) => permission.action === action))
		return `<h2>${escapeHtml(resourceLabel(resource))}</h2><p class="uri">${escapeHtml(resource.resource)}</p>${
			permissionsAndWithheld(permissions, withheld)
		}`
	})
	const admin = resources.some((resource) => isIamAdminResource(services, resource.resource))
	const unbounded = request.scopes.filter((token) =>
		resources.some((resource) => !isIamAdminResource(services, resource.resource) && isUnbounded(resource, token))
	)
	const warning = unbounded.length === 0
		? ''
		: `<p role="alert"><strong>Warning:</strong> ${
			unbounded.map((token) => `<code>${escapeHtml(token)}</code>`).join(', ')
		} is not limited to one scope value: it holds its actions everywhere you hold them.</p>`
	return page(
		services,
		'Authorize device',
		`<h1>Authorize the fabrika command-line client</h1>
		<p>Signed in as <strong>${escapeHtml(principal.label)}</strong>.</p>
		${codeToCompare(userCode)}
		<p>A device asks to act as you in <strong>${escapeHtml(attempt.app)}</strong>. It started this request at
		<strong>${new Date(attempt.created_at * 1000).toISOString()}</strong>. Allow it only if you started it yourself.</p>
		<p>Scopes: ${request.scopes.map((token) => `<code>${escapeHtml(token)}</code>`).join(' ')}</p>
		${admin ? ADMIN_WARNING : ''}
		${warning}
		<p>At most these permissions, and only while you hold them yourself:</p>
		${sections.join('')}
		<form method="post" action="${OAUTH_DEVICE_PATH}">
		<input type="hidden" name="user_code" value="${escapeHtml(formatUserCode(userCode))}">
		${await askedField(asked)}
		${decisionFields(lifetimeBounds(services, attempt.client_id, request), sessionEnd, namedBoxes(asked))}</form>`,
	)
}

/** The resources an attempt of the command-line client asks for, as this installation serves them now; null when it no longer does. */
function cliResources(config: OAuthConfig, attempt: OAuthDeviceAuthorizationRow, request: AttemptRequest): OAuthResourceDto[] | null {
	const resources = request.resources.flatMap((uri) =>
		config.resources.find((entry) => entry.resource === uri && entry.app === attempt.app && servesClient(entry, 'cli')) ?? []
	)
	return resources.length === request.resources.length ? resources : null
}

function notAvailable(services: Services): Promise<Response> {
	return page(services, 'Not available', '<p>This request asks for something the server no longer offers.</p>', 409)
}

/**
 * What the person reads before giving a device IAM's administration (ADR-0049 rule 2): the scope reaches the whole
 * installation, which no other preset does.
 */
const ADMIN_WARNING = `<div role="alert" class="error"><div><p><strong>This gives the device full administration of identity and access
		on this installation (<code>iam.admin</code>) for up to one hour.</strong></p>
		<p>Acting as you, it can grant and revoke any role to anyone, invite and disable people and end their sessions, issue
		and revoke keys, and register and remove external applications. Each call it makes is recorded under your name and
		this grant.</p>
		<p>Allow it only for a device you started yourself, for the task in front of you.</p></div></div>`

/** The longest grant an attempt may be approved for, and the lifetime its client asked for (null: none). */
interface LifetimeBounds {
	longest: OAuthDeviceGrantLifetime
	requested: OAuthDeviceGrantLifetime | null
}

/**
 * The longest grant is thirty days for an agent at an application (ADR-0090 §5), one hour when it reaches IAM's
 * administration, a week otherwise, and never longer than the client asked for. A longer request is capped to it.
 */
function lifetimeBounds(services: Services, clientId: string, request: AttemptRequest): LifetimeBounds {
	const ceiling = clientId === AGENT_CLIENT_ID
		? AGENT_GRANT_MAX_LIFETIME_SECONDS
		: request.resources.some((uri) => isIamAdminResource(services, uri))
		? IAM_ADMIN_GRANT_MAX_LIFETIME_SECONDS
		: OAUTH_CLI_GRANT_MAX_LIFETIME_SECONDS
	const requested = request.lifetime
	return { longest: requested !== null && requested < ceiling ? requested : ceiling, requested }
}

/**
 * The lifetime choices up to the longest, the closing note with the end of the approving sign-in, which ends the grant
 * when it comes first, and the two buttons every device consent ends with. Without a requested lifetime the shortest
 * choice is preselected; with one, the longest the request allows. `boxes` are the ones the person has to check first.
 */
function decisionFields({ longest, requested }: LifetimeBounds, sessionEnd: number, boxes = ''): string {
	const offered = OAUTH_DEVICE_GRANT_LIFETIMES_SECONDS.filter((seconds) => seconds <= longest)
	const preselected = requested === null ? offered[0] : longest
	const lifetimes = offered.map((seconds) =>
		`<label class="choice"><input type="radio" name="lifetime" value="${seconds}"${seconds === preselected ? ' checked' : ''}> ${
			LIFETIME_LABELS[seconds]
		}</label>`
	)
	const asked = requested === null
		? ''
		: requested > longest
		? `<p>It asks for access for <strong>${LIFETIME_LABELS[requested]}</strong>; this access lasts <strong>${
			LIFETIME_LABELS[longest]
		}</strong> at most.</p>`
		: `<p>It asks for access for <strong>${LIFETIME_LABELS[requested]}</strong>.${
			offered.length > 1 ? ' You can allow that or a shorter time.' : ''
		}</p>`
	return `${boxes}${asked}<fieldset><legend>Access lasts</legend>${lifetimes.join('')}</fieldset>
		<p>Access ends earlier if this sign-in ends first, at <strong>${new Date(sessionEnd * 1000).toISOString()}</strong>, and whenever it is revoked.</p>
		<div class="actions"><button name="decision" value="approve">Allow</button>
		${denyButton(boxes)}</div>`
}

/**
 * What an agent's approval writes: the posted scope, and of the requested actions those the person left checked. Null when
 * the request may not be approved at that; `no_action` when a request for named actions keeps none, which would
 * otherwise read as a grant that is not cut at all.
 */
function approvedAgentGrant(
	asked: AttemptRequest,
	offered: { readonly scope: string | null; readonly actions: readonly string[] },
	gate: AgentWriteGate,
	holdsPasskey: boolean,
): AgentGrantScope | 'no_action' | null {
	const requested = parseAgentGrantScope(asked.scopes)
	const scope = offered.scope === null ? null : parseAgentScope(offered.scope)
	if (requested === null || scope === null) return null
	const approvable = approvableAgentScopes(requested.scope, gate, holdsPasskey).some((entry) => agentScopeToken(entry) === agentScopeToken(scope))
	if (!approvable) return null
	if (requested.actions === null) return offered.actions.length === 0 ? { scope, actions: null } : null
	const actions = requested.actions.filter((action) => offered.actions.includes(action))
	if (actions.length !== new Set(offered.actions).size) return null
	return actions.length === 0 ? 'no_action' : { scope, actions }
}

async function holdsPasskey(services: Services, principalId: string): Promise<boolean> {
	return (await services.repositories.passkeys.list(principalId)).length > 0
}

/**
 * The binding of the passkey check that approving an agent's `write` grant takes: this attempt, the scope, the actions
 * and the lifetime the person chose, so an answer approves exactly that and nothing else.
 */
async function devicePasskeyBinding(userCodeHash: string, granted: AgentGrantScope, lifetime: number): Promise<string> {
	return `${IAM_BINDING_PREFIX}device:${await hashToken(JSON.stringify([userCodeHash, ...agentGrantScopeTokens(granted), lifetime]))}`
}

/**
 * The passkey check of an approval that takes one (ADR-0090 §5). Without an answer in the form, a page that asks the
 * passkey and posts the same decision back with it; with one, when and which passkey answered, or a refusal page. An
 * answer that reaches verification spends the challenge, right or wrong; a malformed one leaves it to expire.
 */
async function confirmWithPasskey(
	services: Services,
	principalId: string,
	form: URLSearchParams | null,
	decision: { userCodeHash: string; userCode: string; granted: AgentGrantScope; lifetime: number; asked: string },
): Promise<PasskeyConfirmation | Response> {
	const rp = relyingParty(services.config)
	const binding = await devicePasskeyBinding(decision.userCodeHash, decision.granted, decision.lifetime)
	const challengeId = form?.get('challengeId') ?? null
	if (challengeId === null) {
		const issued = await issueAssertionChallenge(services, rp, principalId, binding)
		if (issued === 'no_passkey') return page(services, 'No passkey', NO_PASSKEY_TEXT, 409)
		if (issued === 'too_many') return page(services, 'Too many attempts', '<p>Too many open passkey checks. Wait a few minutes and try again.</p>', 429)
		return ceremonyPage(ceremonyContext(services, DEFAULT_LOCALE), {
			title: 'Confirm with a passkey',
			text: 'Allowing an agent to change things in this environment takes a passkey. Confirm with one of yours to allow it.',
			ceremony: 'get',
			options: issued.options,
			action: OAUTH_DEVICE_PATH,
			fields: [
				['user_code', formatUserCode(decision.userCode)],
				['decision', 'approve'],
				['scope', agentScopeToken(decision.granted.scope)],
				...(decision.granted.actions ?? []).map((action): [string, string] => ['action', action]),
				['lifetime', String(decision.lifetime)],
				[ASKED_FIELD, decision.asked],
				['challengeId', issued.challengeId],
			],
			back: false,
		})
	}
	const assertion = form === null ? null : assertionSchema.safeParse({ challengeId, credential: credentialField(form) })
	const verified = assertion === null || !assertion.success ? null : await verifyPasskeyAssertion(services, rp, principalId, binding, assertion.data)
	if (verified === null || !verified.ok) {
		return page(
			services,
			'Not confirmed',
			'<p>The passkey was not accepted, so the agent was not given access. Open the link from your terminal to try again.</p>',
			403,
		)
	}
	return { at: verified.value.at, credentialId: verified.value.credentialId }
}

const NO_PASSKEY_TEXT =
	`<p>This environment lets an agent change things only after a passkey confirmation, and you have no passkey. Add one on your <a href="${ACCOUNT_PATH}#passkeys">account page</a>, then start again from your terminal.</p>`

/** Why the page offers `read` to an agent that asked to write, by the environment's `agent-write` gate, as HTML. */
const DOWNGRADE_REASONS: Readonly<Record<AgentWriteGate, string>> = {
	open: '',
	passkey:
		`This environment lets an agent write only after a passkey confirmation, and you have no passkey. Add one on your <a href="${ACCOUNT_PATH}#passkeys">account page</a>, then start again from your terminal.`,
	refuse: 'This environment does not let agents write.',
}

const AGENT_MODE_WORDS: Readonly<Record<AgentScopeMode, string>> = {
	read: 'reads what you can read, and changes nothing',
	write: 'acts as you, including changes',
}

/**
 * The application case (ADR-0090): an agent asks to call one application environment as the person. The page names the
 * environment, the scope in words, the narrowing and the agent's own label, and lists the actions the agent would get
 * now, the person's live set narrowed. A request for named actions lists each with a checkbox, so the person may take one
 * away. It offers no more than was asked, and `read` where the environment serves no `write`.
 */
async function agentConsentPage(
	services: Services,
	principal: PrincipalRow,
	attempt: OAuthDeviceAuthorizationRow,
	userCode: string,
	sessionEnd: number,
): Promise<Response> {
	const request = attemptRequest(attempt)
	const [uri] = request?.resources ?? []
	const resource = uri === undefined ? null : await applicationResource(services, uri)
	const requested = parseAgentGrantScope(request?.scopes ?? [])
	const gate = await agentWriteGate(services, attempt.app)
	const [offered] = requested === null ? [] : approvableAgentScopes(requested.scope, gate, await holdsPasskey(services, principal.id))
	if (request === null || resource === null || resource.app !== attempt.app || requested === null || offered === undefined) {
		return notAvailable(services)
	}
	const environment = parseAppEnvironmentId(attempt.app)
	const declared = parsePresentation(await services.repositories.appSchema.getPresentation(attempt.app))
	const name = declared.displayName ?? environment?.app ?? attempt.app
	const authority = await resolveAuthorityAt(services, principal, attempt.app)
	const declaredActions = await services.repositories.appSchema.listAppActions(attempt.app)
	const rule = consentRuleOf(declaredActions)
	const permissions = narrowToAgentGrant(authority.permissions, { scope: offered, actions: requested.actions }, rule)
	const withheld = requested.actions === null
		? withheldActions(declaredActions, narrowToAgentGrant(authority.permissions, { scope: offered, actions: null }, NO_CONSENT))
		: []
	const label = attempt.agent_label === null
		? '<p>The agent gave no name for itself.</p>'
		: `<p>The agent calls itself <q>${escapeHtml(attempt.agent_label)}</q>. These are its own words; nothing checks them.</p>`
	const downgrade = offered.mode === requested.scope.mode
		? ''
		: `<p role="alert">The agent asked to <strong>write</strong>. ${DOWNGRADE_REASONS[gate]} You can allow it to read.</p>`
	const passkeyNote = agentModeTakesPasskey(offered.mode, gate)
		? '<p>This environment asks for a passkey before an agent may change things: Allow asks you to confirm with one of your passkeys.</p>'
		: ''
	return page(
		services,
		'Authorize agent',
		`<h1>Authorize an agent in ${escapeHtml(name)}</h1>
		<p>Signed in as <strong>${escapeHtml(principal.label)}</strong>.</p>
		${codeToCompare(userCode)}
		<p>An agent asks to act as you in <strong>${escapeHtml(name)}</strong>${
			environment === null ? '' : `, environment <strong>${escapeHtml(environment.env)}</strong>`
		}, at <code>${escapeHtml(resource.resource)}</code>. It started this request at
		<strong>${new Date(attempt.created_at * 1000).toISOString()}</strong>. Allow it only if you started it yourself.</p>
		${label}
		<p>Client: <code>${escapeHtml(attempt.client_id)}</code></p>
		${downgrade}
		<p>It ${AGENT_MODE_WORDS[offered.mode]}.</p>
		${passkeyNote}
		${await narrowingNotice(services, attempt.app, { scope: offered, actions: requested.actions }, withheld.length > 0)}
		${
			requested.actions === null
				? `<p>The actions it would get now, and only while you hold them yourself:</p>${permissionsAndWithheld(permissions, withheld)}`
				: '<p>It asks for the actions below and gets no other, and only while you hold them yourself. While you hold at least one of them, it can also call what needs no action, only access to this application.</p>'
		}
		<form method="post" action="${OAUTH_DEVICE_PATH}">
		${requested.actions === null ? '' : actionChoices(declaredActions, requested.actions, permissions)}
		<input type="hidden" name="user_code" value="${escapeHtml(formatUserCode(userCode))}">
		<input type="hidden" name="scope" value="${escapeHtml(agentScopeToken(offered))}">
		${await askedField(agentAsked(declaredActions, requested.actions))}
		${decisionFields(lifetimeBounds(services, attempt.client_id, request), sessionEnd)}</form>`,
	)
}

/**
 * What an agent's page asks: of the actions a request lists, those that ask to be named, each unchecked. A request
 * without a list names none and is given without them all.
 */
function agentAsked(declared: readonly AppActionRow[], requested: readonly string[] | null): AskedActions {
	const asked = askedActions(declared, (requested ?? []).map((action) => ({ action })))
	return requested === null ? asked : { named: asked.named, withheld: [] }
}

/**
 * The requested actions: what the contract says each does, and where the person holds it now. Each is checked, but for
 * those the application asks a person to allow by name (ADR-0109): checking one of them is that answer.
 */
function actionChoices(declared: readonly AppActionRow[], actions: readonly string[], permissions: readonly PermissionEntry[]): string {
	const rows = new Map(declared.map((row) => [row.action, row]))
	const choice = (action: string) => {
		const held = permissions.filter((permission) => permission.action === action).map(scopeWords)
		return `<label class="choice"><input type="checkbox" name="action" value="${escapeHtml(action)}"${
			rows.get(action)?.consent === 'explicit' ? '' : ' checked'
		}> <span>${actionWords(action, rows.get(action)?.description ?? null)} <small>(${
			held.length === 0 ? 'you do not hold it now, so the agent cannot use it' : escapeHtml(held.join(', '))
		})</small></span></label>`
	}
	const asking = actions.filter((action) => rows.get(action)?.consent === 'explicit')
	const others = actions.filter((action) => !asking.includes(action))
	return [
		others.length === 0 ? '' : fieldset('Allow these actions; clear any the agent should not have', others.map(choice)),
		asking.length === 0 ? '' : fieldset(`${escapeHtml(ASKS_BY_NAME)}; check one only if the agent needs it`, asking.map(choice)),
	].join('')
}

function fieldset(legend: string, choices: readonly string[]): string {
	return `<fieldset><legend>${legend}</legend>${choices.join('')}</fieldset>`
}

/** Of what the person holds, the actions the application wants named (ADR-0109), which a request that does not name them leaves out. */
function withheldActions(declared: readonly AppActionRow[], held: readonly PermissionEntry[]): AppActionRow[] {
	return declared.filter((row) => row.consent === 'explicit' && held.some((entry) => matchAction(entry.action, row.action)))
}

/** What the client gets, and beside it what it does not get although the person holds it. */
function permissionsAndWithheld(permissions: readonly PermissionEntry[], withheld: readonly AppActionRow[]): string {
	if (withheld.length === 0) return permissionList(permissions)
	return `${permissions.length === 0 ? '<p>None.</p>' : permissionList(permissions)}
		<p>It does not get these. The application gives them only to a client that asks for them by name:</p>
		<ul class="rows">${withheld.map((row) => `<li>${actionWords(row.action, row.description)}</li>`).join('')}</ul>`
}

/** What a narrowed scope reaches, in words: the dimension and the value, with the value's label where the dimension lists one. */
async function narrowingNotice(services: Services, app: string, { scope, actions }: AgentGrantScope, withholds: boolean): Promise<string> {
	const except = withholds ? ', except the actions listed below that it does not get' : ''
	if (scope.within === null) {
		return `<p>It is not limited to one scope value: it ${
			actions === null ? `reaches everything you can reach here${except}` : 'holds its actions everywhere you hold them'
		}.</p>`
	}
	const { type, value } = scope.within
	const dimension = await services.repositories.appSchema.getScope(app, type)
	const listed = parseStoredValueList(dimension?.value_list ?? null)?.find((entry) => entry.value === value)
	const named = dimension?.label ?? type
	const shown = listed?.label === undefined
		? `<code>${escapeHtml(value)}</code>`
		: `<strong>${escapeHtml(listed.label)}</strong> (<code>${escapeHtml(value)}</code>)`
	const unchecked = listed === undefined ? "<p>Nothing checks that this value exists: it is the agent's word.</p>" : ''
	return `<p>It is limited to ${
		escapeHtml(named)
	} ${shown}: it reaches what your grants at that value reach${except}, and your grants anywhere else do not count.</p>
		${unchecked}`
}

/**
 * What a person reads a resource as: the name the console gives its command-line resource (the device grant serves
 * only those), else the resource's path, which tells two resources of one app apart. The full URI stays under it.
 */
function resourceLabel(resource: OAuthResourceDto): string {
	const path = new URL(resource.resource).pathname
	const known = resource.app === CONTROL_APP_ID ? CONTROL_CLI_RESOURCES.find((entry) => entry.path === path) : undefined
	return known?.label ?? path
}

/** A scope whose actions no parameter narrows and at least one of which names no scope of its own. */
function isUnbounded(resource: OAuthResourceDto, token: string): boolean {
	const grant = resource.scopeGrants.find((entry) => entry.scope === token)
	return grant !== undefined && grant.parameter === undefined && grant.permissions.some((permission) => permission.scope == null)
}

function permissionList(permissions: readonly PermissionEntry[]): string {
	if (permissions.length === 0) return '<p>None: you hold none of these permissions yourself.</p>'
	const items = permissions.map((permission) => {
		return `<li><code>${escapeHtml(permission.action)}</code> <span>${escapeHtml(scopeWords(permission))}</span></li>`
	})
	return `<ul class="rows">${items.join('')}</ul>`
}

function scopeWords({ scope }: PermissionEntry): string {
	return scope === null ? 'everywhere' : `${scope.type} ${scope.value}`
}

async function page(services: Services, title: string, content: string, status = 200): Promise<Response> {
	return htmlPage({
		locale: DEFAULT_LOCALE,
		brand: await installationBrand(services),
		title,
		content: content.startsWith('<h1>') ? content : `<h1>${escapeHtml(title)}</h1>${content}`,
		status,
	})
}
