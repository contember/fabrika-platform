// The checks a request passes before an endpoint serves it: the endpoint the proxy applied (ADR-0022 rule 5), and for a
// credentialed row the token, the caller kind, the requirement and admission. The object's dispatch and the Cloudflare
// Worker's static answers run the same ones.

import {
	type AccessTokenClaims,
	agentScopeAdmits,
	type Caller as CallerKind,
	type ContractArtifact,
	type CredentialedEndpoint,
	directRelationActions,
	ENDPOINT_HEADER,
	type EndpointRow,
	type LinkTokenClaims,
	liveSession,
	parseEndpointHeader,
	type PermissionEntry,
	PROXY_TOKEN_HEADER,
	satisfies,
	SESSION_REQUIRED,
	SESSION_REQUIRED_MESSAGE,
	withoutDirectRelationActions,
} from '@fabrika/auth-core'
import type { TokenVerifier } from '@fabrika/jwks'
import { ForbiddenError, HttpError, UnauthorizedError } from '../errors'
import { ServerFault } from './faults'
import { type AgentGrant, presentedBy, type Principal } from './principal'
import type { LiveSession } from './types'

export interface Caller {
	/** The caller kind the token presents, which the endpoint admits. */
	readonly kind: CallerKind
	readonly principal: Principal
	/** The agent a person's token acts for (`ctx.agent`), or `null`. */
	readonly agent: AgentGrant | null
	/** The principal id a capability is granted to: the token's subject. */
	readonly subject: string
	/** What the token carries, but no action held through a relation only that a grant would give (`withoutDirectRelationActions`). */
	readonly perms: PermissionEntry[]
	/** The verified token, which IAM resolves the caller from on a membership request. */
	readonly token: string
	/** The mount and chain a share-link token is bound to. */
	readonly link: LinkTokenClaims | null
	/** The browser session a person called with (`liveSession`), or `null` for every other credential. */
	readonly session: LiveSession | null
	/** The verified token's claims, whose times and affiliation a live connection keeps (ADR-0105). */
	readonly claims: AccessTokenClaims
}

/** What verifies the token the proxy injected: IAM's keys, the audience every token must carry, and the actions it may name. */
export interface CallerVerification extends ActionCatalog {
	readonly verifier: TokenVerifier
	readonly audience: string
}

/** The contract's actions as a token's entries are read with them. */
export interface ActionCatalog {
	/** Every action, sorted: what a caller document lists a pattern grant as. */
	readonly actions: readonly string[]
	/** Those held through a relation only (ADR-0103), sorted; none for a contract that declares none. */
	readonly relationActions: readonly string[]
}

export function actionCatalogOf(artifact: Pick<ContractArtifact, 'actions' | 'relationActions'>): ActionCatalog {
	return {
		actions: Object.freeze(Object.keys(artifact.actions).sort()),
		relationActions: Object.freeze([...(artifact.relationActions ?? [])].sort()),
	}
}

/** The media type of a `Content-Type` value, without parameters, lower-cased. */
export function mediaType(header: string | null): string | null {
	const type = header?.split(';')[0]?.trim().toLowerCase()
	return type === undefined || type === '' ? null : type
}

function describeRequirement(row: CredentialedEndpoint): string {
	const { requirement } = row
	switch (requirement.kind) {
		case 'member':
			return 'a permission in this application'
		case 'action':
			return `'${requirement.action}' in some scope`
		case 'anyOf':
			return `any of ${requirement.actions.map((action) => `'${action}'`).join(', ')} as a global grant`
		case 'capabilities':
			return `each of ${Object.values(requirement.capabilities).map((capability) => `'${capability.action}'`).join(', ')} in some scope`
	}
}

/** The actions an endpoint's requirement asks the token for. */
function requiredActions(row: CredentialedEndpoint): readonly string[] {
	const { requirement } = row
	switch (requirement.kind) {
		case 'member':
			return []
		case 'action':
			return [requirement.action]
		case 'anyOf':
			return requirement.actions
		case 'capabilities':
			return Object.values(requirement.capabilities).map((capability) => capability.action)
	}
}

/**
 * The token's entries as this contract reads them. No grant gives an action held through a relation only, so IAM signs
 * none (ADR-0103). A token that carries one directly anyway came from an IAM that does not know the rule: an endpoint of
 * that action refuses it before anything is read, and every other endpoint sees the token without it.
 */
function heldEntries(catalog: ActionCatalog, row: CredentialedEndpoint, perms: PermissionEntry[]): PermissionEntry[] {
	const direct = directRelationActions(perms, catalog.relationActions)
	if (direct.length === 0) return perms
	const asked = requiredActions(row).find((action) => direct.includes(action))
	if (asked !== undefined) {
		throw new HttpError(403, 'relation_only', `'${asked}' is held through a relation only, and the credential carries it as a grant`)
	}
	return withoutDirectRelationActions(perms, catalog.relationActions, catalog.actions)
}

/**
 * The proxy names the endpoint it selected and the digest of the rules it applied. Any disagreement with this
 * version's own selection or rules is a 503, so no request is served under rules the proxy did not apply. A
 * health endpoint answers a constant and is what the platform's liveness probe dials directly, so it alone may
 * arrive without the header.
 */
export function checkEndpointDecision(
	served: { readonly kind: string; readonly row: EndpointRow },
	request: Request,
	digests: ReadonlyMap<string, string>,
): void {
	const header = request.headers.get(ENDPOINT_HEADER)
	if (header === null && served.kind === 'health') {
		return
	}
	const named = header === null ? null : parseEndpointHeader(header)
	if (named === null) {
		throw new ServerFault('endpoint_decision_missing', `'${served.row.id}' was reached without the proxy's endpoint decision`, 503)
	}
	if (named.id !== served.row.id || named.digest !== digests.get(served.row.id)) {
		throw new ServerFault(
			'endpoint_decision_mismatch',
			`the proxy applied '${named.id}' with other rules than this version serves '${served.row.id}' with`,
			503,
		)
	}
}

/** Token, caller kind, requirement, then admission. */
export async function authorize(verification: CallerVerification, row: CredentialedEndpoint, request: Request): Promise<Caller> {
	const token = request.headers.get(PROXY_TOKEN_HEADER)?.trim() ?? ''
	if (token === '') {
		throw new UnauthorizedError('This endpoint needs a credential, and the request carries none')
	}
	const verified = await verification.verifier.verify(token, verification.audience)
	if (!verified.ok) {
		if (verified.reason === 'unavailable') {
			throw new ServerFault('key_set_unavailable', 'the IAM key set could not be fetched; nothing was checked', 503)
		}
		throw new UnauthorizedError('The credential does not verify')
	}
	const presented = presentedBy(verified.claims)
	if (presented === 'no_mailbox') {
		throw new UnauthorizedError('The credential names a person without an address')
	}
	if (presented === 'no_caller' || !row.callers.includes(presented.caller)) {
		const caller = presented === 'no_caller' ? 'resource' : presented.caller
		throw new ForbiddenError(`A ${caller} caller cannot call '${row.id}' (callers: ${row.callers.join(', ')})`)
	}
	// The proxy's scope check, repeated as authorization (ADR-0090 §3): a `read` grant reaches no mutation.
	if (presented.agent !== null && !agentScopeAdmits(presented.agent.scope.mode, row.kind)) {
		throw new ForbiddenError(`An agent's ${presented.agent.scope.mode} grant cannot call the ${row.kind} '${row.id}'`)
	}
	// The proxy's session check, repeated as authorization (ADR-0104): a person's own key is the same caller, not a session.
	const session = liveSession(verified.claims)
	if (row.session === 'live' && session === null) {
		throw new HttpError(403, SESSION_REQUIRED, SESSION_REQUIRED_MESSAGE)
	}
	const perms = heldEntries(verification, row, verified.claims.perms)
	if (!satisfies(row.requirement, perms)) {
		throw new ForbiddenError(`'${row.id}' needs ${describeRequirement(row)}, and the caller holds none`)
	}
	admit(row, request)
	return {
		kind: presented.caller,
		principal: presented.principal,
		agent: presented.agent,
		subject: verified.claims.sub,
		perms,
		token,
		link: verified.claims.link ?? null,
		session: session === null ? null : Object.freeze({ id: session }),
		claims: verified.claims,
	}
}

/**
 * Admission. A request that carries no `Authorization` header is authenticated by the session cookie the proxy
 * redeemed; when it is not a `GET`, it must come from this origin. A cross-site page cannot add the header: it is
 * not CORS-safelisted, and the application answers no preflight.
 */
function admit(row: CredentialedEndpoint, request: Request): void {
	if (request.method !== 'GET' && !request.headers.has('Authorization') && request.headers.get('Sec-Fetch-Site') !== 'same-origin') {
		throw new HttpError(403, 'admission', 'A session request that is not a GET must be same-origin (Sec-Fetch-Site: same-origin)')
	}
	admitContentType(row, request)
}

/** The content types an endpoint admits; an anonymous endpoint has no session, so this is its whole admission. */
export function admitContentType(row: EndpointRow, request: Request): void {
	if (row.admission !== null) {
		const type = mediaType(request.headers.get('Content-Type'))
		if (type === null || !row.admission.contentTypes.includes(type)) {
			throw new HttpError(400, 'admission', `'${row.id}' admits Content-Type ${row.admission.contentTypes.join(' or ')}`)
		}
	}
}
