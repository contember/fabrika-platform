/**
 * `/admin/*` — the MACHINE PROVISIONING surface, and the shared admission code `/admin/rpc` uses.
 *
 * It is not a second copy of the administration API. It used to be: about two dozen REST operations
 * mirrored `/admin/rpc` procedure for procedure, and every one of them was a second place a gate
 * could be forgotten (SEC-11) or an internal message could leak (CORR-4) — for operations that had
 * no REST caller at all. They are gone. The console and every operator action go through
 * `/admin/rpc`, so "policy, audit and hidden-object behaviour must not diverge by transport" is no
 * longer a property anyone has to maintain for them; there is one transport.
 *
 * What is left is exactly what cannot be an RPC call from a browser:
 *   - `GET|PUT /admin/apps/:app/schema` — a deploy step reconciling an app's vocabulary
 *     (`reconcileSchema`, `@fabrika/auth`), which runs outside the installation over plain HTTPS;
 *   - `POST /admin/api-keys`, `DELETE /admin/api-keys/:principalId` — first-machine-caller bootstrap,
 *     which runs before a console exists.
 * Adding a route here means proving no `/admin/rpc` procedure can serve the caller.
 *
 * **The whole surface is BEARER-ONLY.** The console reaches it through Control's gateway, which
 * forwards the proxy-injected token as a bearer; machines present a `px_` key. No browser cookie is
 * read, so there is no ambient authority and no CSRF check to keep.
 *
 * `extractCredentials` and `resolveAdmin` live here and are SHARED with `admin/rpc.ts`, so the
 * caller is resolved in one place for both.
 */
import { readRequestClient } from '../client-address'
import type { RequestClient } from '../db'

import { API_KEY_PREFIX, isWorkloadKind, OAUTH_CLI_CLIENT_ID, type PermissionEntry, permits, type PrincipalType } from '@fabrika/auth-core'
import { IAM_ACTIONS, IAM_ADMIN_RPC_PATH, IAM_APP_ID } from '@fabrika/iam-contract'
import { resolveCaller } from '../auth'
import { prefetchedRepositories, principalStatus } from '../db'
import type { Env, RequestContext } from '../env'
import { logError } from '../log'
import { grantAuthority } from '../oauth'
import { unixNow } from '../repositories/sql'
import { generateRequestId } from '../request-id'
import { type AuthorityServices, reachesCrossAppAuthority, resolvePermissionsAt } from '../resolve'
import type { Services } from '../services'
import { getSigner, type Signer, verifyAccessToken, verifyResourceAccessToken } from '../signing'
import { recordAdminAccess } from './access'
import { type AdminContext, AdminUseCaseError, getAppSchema, provisionApiKey, putAppSchema, revokeApiKey } from './handlers'
import { error } from './http'

// The installation administrator's action. Scope-less → satisfied by a GLOBAL permission only.
export const ADMIN_ACTION = IAM_ACTIONS.ADMIN

// IAM's own app id — the audience the admin caller is resolved against (the SSO session is
// minted for it in auth/routes.ts). The built-in `admin` role is cross-app, so a global admin grant
// still resolves here regardless.
export const IAM_APP = IAM_APP_ID

/**
 * The admin credential read off the request: an `Authorization: Bearer` holding a `px_` admin or
 * provisioning key, a proxy-injected access JWT forwarded by a first-party gateway, or a resource token of the
 * command-line client's `admin` device grant.
 */
export function extractCredentials(request: Request, requestId: string): { bearer: string | null; requestId: string } {
	return { bearer: readBearer(request.headers.get('Authorization')), requestId }
}

/** Read the token out of an `Authorization: Bearer <token>` header. Null when absent/non-bearer. */
function readBearer(header: string | null): string | null {
	if (header === null) {
		return null
	}
	const match = /^Bearer\s+(.+)$/i.exec(header.trim())
	return match ? (match[1]?.trim() ?? null) : null
}

/** The resolved admin (already authenticated; the `iam.admin` gate is applied by `handleAdmin`). */
export interface ResolvedAdmin {
	id: string
	type: PrincipalType
	label: string | null
	permissions: PermissionEntry[]
	/** The app the admin's credential was verified for: a registered console gateway, or IAM itself for a `px_` key. */
	audience: string
	/** The credential is a signed-in session's token (`AccessTokenClaims.session`), not one a `px_` key minted. */
	session: boolean
	/** The command-line client's `admin` device grant the credential came from (ADR-0049 rule 2); absent for every other credential. */
	grant?: string
}

export type AdminResolution =
	| { ok: true; admin: ResolvedAdmin }
	| { ok: false; status: 401 | 403; reason: string }

/**
 * Resolve the admin caller from its bearer:
 *   - a signed-in session's access JWT whose `aud` is a REGISTERED admin gateway → verify identity, then resolve IAM
 *     permissions;
 *   - a resource token of IAM's administration resource, from the command-line client's `admin` device grant →
 *     the grant checked live, the person's permissions narrowed to `iam.admin` (`resolveAdminGrant`);
 *   - a `px_<key>` machine credential (CI / provisioning) → `resolveCaller`.
 * No bearer is 401. Returns the caller + permissions; `handleAdmin` then enforces `iam.admin`. An ANONYMOUS credential
 * (a share link, no principal) is rejected — admin needs an accountable principal.
 */
export async function resolveAdmin(
	services: Services,
	env: Pick<Env, 'FABRIKA_IAM_SIGNING_KEYS' | 'FABRIKA_IAM_PROVISIONING_KEY' | 'ENVIRONMENT'>,
	creds: { bearer: string | null; requestId: string },
): Promise<AdminResolution> {
	if (creds.bearer === null) {
		return { ok: false, status: 401, reason: 'missing_token' }
	}
	// The control gateway receives a proxy-injected access JWT after the browser session has stopped
	// at the proxy. Its signed audience names the calling app and MUST be a registered admin gateway:
	// every app holds this token in cleartext, so an unpinned audience lets any of them replay it.
	if (!creds.bearer.startsWith(API_KEY_PREFIX)) {
		const signer = await getSigner(env)
		const claims = await verifyAccessToken(signer, creds.bearer, { issuer: services.config.issuer })
		if (claims === null) {
			return resolveAdminGrant(services, signer, creds.bearer)
		}
		if (!services.config.adminAudiences.has(claims.aud)) {
			return { ok: false, status: 403, reason: 'not_allowed' }
		}
		// Refused before any permission is resolved: a workload token never administers (ADR-0022 "Principal kinds").
		if (claims.ptype === undefined || isWorkloadKind(claims.ptype)) {
			return { ok: false, status: 403, reason: 'not_allowed' }
		}
		// A token the proxy minted from a `px_` key carries that key's narrowed grants, not the person's live IAM permissions.
		if (claims.session !== true) {
			return { ok: false, status: 403, reason: 'not_allowed' }
		}
		// Nor does a person signed in at a terminal: this branch resolves the subject's own permissions, which would
		// step past the terminal's ceiling (ADR-0067 §4).
		if (claims.terminal !== undefined) {
			return { ok: false, status: 403, reason: 'not_allowed' }
		}
		// Read live at every request and kept for this one decision only. The reads below come from this batch; one it did
		// not carry goes to the database.
		const snapshot = await services.repositories.mintReads.forPrincipal(
			claims.sub,
			IAM_APP,
			(app) => reachesCrossAppAuthority(services.config, app),
		)
		const reads: AuthorityServices = { repositories: prefetchedRepositories(snapshot, services.repositories), config: services.config }
		const principal = await reads.repositories.principals.getPrincipalById(claims.sub)
		if (principal === null) {
			return { ok: false, status: 401, reason: 'invalid_token' }
		}
		if (principalStatus(principal) === 'disabled') {
			return { ok: false, status: 403, reason: 'disabled' }
		}
		const permissions = await resolvePermissionsAt(reads, principal, IAM_APP)
		return {
			ok: true,
			admin: { id: principal.id, type: principal.type, label: principal.label, permissions, audience: claims.aud, session: true },
		}
	}

	const res = await resolveCaller(services, env, { app: IAM_APP, credential: creds.bearer, requestId: creds.requestId })
	if (!res.ok) {
		const status = res.reason === 'missing_token' || res.reason === 'invalid_token' ? 401 : 403
		return { ok: false, status, reason: res.reason }
	}
	// A credential bound to ANOTHER app never administers IAM. `resolveCredential` already refuses
	// the mismatch, so this is the second lock on the same rule — and the one that reads as a rule
	// rather than as a consequence of how a credential happens to resolve (SEC-7).
	if (res.verifiedApp !== IAM_APP) {
		return { ok: false, status: 403, reason: 'not_allowed' }
	}
	if (res.caller.type === undefined) {
		return { ok: false, status: 403, reason: 'not_allowed' }
	}
	return {
		ok: true,
		admin: {
			id: res.caller.id,
			type: res.caller.type,
			label: res.caller.label,
			permissions: res.caller.permissions,
			audience: res.verifiedApp,
			session: false,
		},
	}
}

/**
 * A resource token of IAM's own administration resource, which only the command-line client's `admin` device grant
 * mints (ADR-0049 rule 2). The grant is checked live, as at a refresh: not revoked or expired, its approving IAM session
 * usable, the person an active user, the lifetime one hour at most. Its permissions are the person's live ones narrowed
 * to `iam.admin`. It is no session (`session: false`), so every path that needs the person in the console refuses it,
 * as it refuses a `px_` key.
 */
async function resolveAdminGrant(services: Services, signer: Signer, bearer: string): Promise<AdminResolution> {
	const invalid: AdminResolution = { ok: false, status: 401, reason: 'invalid_token' }
	const claims = await verifyResourceAccessToken(signer, bearer, { issuer: services.config.issuer })
	const resource = `${services.config.issuer}${IAM_ADMIN_RPC_PATH}`
	if (claims?.oauth === undefined || claims.aud !== resource || claims.oauth.app !== IAM_APP || claims.oauth.clientId !== OAUTH_CLI_CLIENT_ID) {
		return invalid
	}
	// Live at every request and after the token's own checks: one batch on D1, and null on Postgres, which reads as it goes.
	const { grantId } = claims.oauth
	const batch = await services.repositories.mintReads.forGrant(grantId, IAM_APP, (app) => reachesCrossAppAuthority(services.config, app))
	const grant = batch === null ? await services.repositories.oauth.grant(grantId) : batch.grant
	if (grant === null || grant.client_id !== OAUTH_CLI_CLIENT_ID || grant.principal_id !== claims.sub) return invalid
	const reads = batch === null ? services.repositories : prefetchedRepositories(batch.snapshot, services.repositories)
	const authority = await grantAuthority(services, grant, unixNow(), resource, reads)
	if (authority === null) return invalid
	// The grant exists only to administer: one that carries no `iam.admin` reaches no procedure at all.
	if (!permits(authority.permissions, ADMIN_ACTION)) return { ok: false, status: 403, reason: 'not_allowed' }
	const { principal } = authority
	return {
		ok: true,
		admin: {
			id: principal.id,
			type: principal.type,
			label: principal.label,
			permissions: authority.permissions,
			audience: IAM_APP,
			session: false,
			grant: grant.id,
		},
	}
}

/**
 * Handle a `/admin/*` PROVISIONING request. The caller is resolved from its bearer and every handler runs only after `can('iam.admin')`
 * passes in-Worker (scope-less → global only). Returns 401 when the caller can't be authenticated,
 * 403 when authenticated but not an admin. `requestId` is the correlation id the composition root
 * allowed (`src/request-id.ts`); a caller that supplies none gets a generated one.
 */
export async function handleAdmin(
	request: Request,
	services: Services,
	env: Pick<Env, 'FABRIKA_IAM_SIGNING_KEYS' | 'FABRIKA_IAM_PROVISIONING_KEY' | 'ENVIRONMENT'>,
	ctx: RequestContext,
	requestId: string = generateRequestId(),
	client: RequestClient = readRequestClient(request, undefined, false),
): Promise<Response> {
	const url = new URL(request.url)
	const creds = extractCredentials(request, requestId)

	// Backstop: resolution and the handlers touch D1, which can throw on a transient
	// error. Map any unexpected throw to a 500 (never leak internals) so the admin
	// surface degrades gracefully instead of surfacing a raw rejection.
	try {
		const resolution = await resolveAdmin(services, env, creds)
		if (!resolution.ok) {
			return error(resolution.status, resolution.reason)
		}
		// The admin grant's resource is `/admin/rpc`; the provisioning routes are not part of it.
		if (resolution.admin.grant !== undefined) {
			return error(401, 'invalid_token')
		}
		if (!permits(resolution.admin.permissions, ADMIN_ACTION)) {
			return error(403, 'admin permission required')
		}

		// Recorded whatever it then answers, a 404 or 405 included: the caller is an installation admin.
		const operation = adminOperation(request.method, url)
		const c: AdminContext = {
			services,
			request,
			url,
			admin: resolution.admin,
			administration: { kind: 'installation' },
			app: IAM_APP,
			requestId: creds.requestId,
			client,
			ctx,
		}
		try {
			await recordAdminAccess(services, resolution.admin, { requestId: creds.requestId, client }, { method: request.method, route: operation.route })
		} catch (err) {
			logError('admin access could not be recorded', err)
			return error(503, 'admin access could not be recorded')
		}
		return await operation.run(c)
	} catch (err) {
		if (err instanceof AdminUseCaseError) {
			return error(err.httpStatus, err.message)
		}
		logError('admin request failed', err)
		return error(500, 'internal error')
	}
}

/**
 * One `/admin/*` request's operation: its route template, which the access row records, and its handler. A path that
 * names no operation is the fixed `UNMATCHED_ROUTE`, so no raw path value reaches the row, and its handler answers 404.
 */
interface AdminOperation {
	readonly route: string
	run(c: AdminContext): Promise<Response>
}

const UNMATCHED_ROUTE = '/admin/*'

function refusal(route: string, response: Response): AdminOperation {
	return { route, run: () => Promise.resolve(response) }
}

/**
 * Path segments after `/admin/`. Returns the matched operation, or one that answers the 404/405.
 *
 * FOUR operations, and the list is closed. Anything an operator does — principals, grants, roles,
 * policies, share links, sessions, audit — is `/admin/rpc` and only `/admin/rpc`.
 */
function adminOperation(method: string, url: URL): AdminOperation {
	const segments = decodedSegments(url.pathname.replace(/^\/admin\/?/, ''))
	if (segments === null) {
		return refusal(UNMATCHED_ROUTE, error(404, 'not found'))
	}
	const [resource, idOrSub, action] = segments

	switch (resource) {
		// GET|PUT /admin/apps/:app/schema — read / reconcile an app's vocabulary. The PUT is
		// `reconcileSchema` in the app SDK, called from a DEPLOY: it runs outside the installation with
		// nothing but a URL and a key, so a service binding is not available to it.
		case 'apps': {
			if (segments.length !== 3 || idOrSub === undefined || action !== 'schema') {
				return refusal(UNMATCHED_ROUTE, error(404, 'not found'))
			}
			const route = '/admin/apps/:app/schema'
			if (method === 'GET') return { route, run: (c) => getAppSchema(c, idOrSub) }
			if (method === 'PUT') return { route, run: (c) => putAppSchema(c, idOrSub) }
			return refusal(route, methodNotAllowed())
		}

		// POST /admin/api-keys, DELETE /admin/api-keys/:principalId — the first machine caller.
		// Bootstrap runs before any console exists, from a shell script or a stack bring-up holding the
		// provisioning key, so it cannot be a browser-shaped RPC call either.
		case 'api-keys':
			if (idOrSub === undefined) {
				return method === 'POST' ? { route: '/admin/api-keys', run: provisionApiKey } : refusal('/admin/api-keys', methodNotAllowed())
			}
			if (segments.length !== 2) {
				return refusal(UNMATCHED_ROUTE, error(404, 'not found'))
			}
			return method === 'DELETE'
				? { route: '/admin/api-keys/:principalId', run: (c) => revokeApiKey(c, idOrSub) }
				: refusal('/admin/api-keys/:principalId', methodNotAllowed())

		default:
			return refusal(UNMATCHED_ROUTE, error(404, 'not found'))
	}
}

/** The path's segments, percent-decoded: an app id `notes@prod` arrives as `notes%40prod`. Null for a malformed escape. */
function decodedSegments(path: string): string[] | null {
	try {
		return path.split('/').filter(Boolean).map((segment) => decodeURIComponent(segment))
	} catch {
		return null
	}
}

function methodNotAllowed(): Response {
	return error(405, 'method not allowed')
}
