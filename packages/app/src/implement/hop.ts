// The proxy hop as an application checks it (ADR-0022 rule 5): the framework variables it starts with, the digest of
// the contract it was approved with, the proxy's secret, and the endpoint the proxy selected for a request. The
// framework's runtime and a foreign runtime's host (`@fabrika/app/foreign`, ADR-0098 rule 7) run these same checks.
// It holds no data layer, so a foreign runtime that loads it loads none.

import {
	type CredentialedEndpoint,
	type EndpointPlan,
	type EndpointRow,
	FABRIKA_CONTRACT_DIGEST,
	FABRIKA_IAM_APP_ID,
	FABRIKA_PROXY_SECRET,
	type Jwks,
	parseAppEnvironmentId,
	PROXY_SECRET_HEADER,
	rawRequestTarget,
} from '@fabrika/auth-core'
import { parseJwks } from '@fabrika/jwks'
import { createHash, timingSafeEqual } from 'node:crypto'
import { BadRequestError, ForbiddenError, isStructuralError, jsonResponse, NotFoundError, toErrorResponse } from '../errors'
import { ServerFault } from './faults'

/** Where the token verifier gets IAM's public keys: the IAM binding on Cloudflare, the issuer's JWKS elsewhere. */
export interface IamKeySource {
	getJwks(): Promise<Jwks>
}

/** IAM's public key set at the issuer's `/.well-known/jwks.json`, for a process with no IAM binding. */
export function issuerJwks(issuer: unknown): IamKeySource {
	return {
		async getJwks() {
			if (typeof issuer !== 'string') {
				throw new Error('FABRIKA_IAM_ISSUER is not set')
			}
			// Never follow a redirect: the answer decides which keys vouch for a caller, and a 3xx is not ok below.
			const response = await fetch(new URL('/.well-known/jwks.json', issuer), { headers: { accept: 'application/json' }, redirect: 'manual' })
			if (response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400)) {
				void response.body?.cancel().catch(() => undefined)
				throw new Error(
					`the issuer published no usable key set: it answered ${response.status}, a redirect, which is not followed; set FABRIKA_IAM_ISSUER to the origin IAM answers on directly`,
				)
			}
			const jwks = response.ok ? parseJwks(await response.json()) : null
			if (jwks === null) {
				throw new Error('the issuer published no usable key set')
			}
			return jwks
		},
	}
}

export interface FrameworkVariables {
	/** The token audience: this application's IAM id in this environment, `<app>@<env>`. */
	readonly iamAppId: string
	readonly issuer: string
	readonly operationsOrigin: string | null
}

function httpOrigin(name: string, raw: unknown, problems: string[]): string | null {
	if (typeof raw !== 'string' || raw.trim() === '') {
		problems.push(`${name} is not set; the platform writes it into every deploy`)
		return null
	}
	try {
		const url = new URL(raw.trim())
		if (url.protocol === 'https:' || url.protocol === 'http:') {
			return url.origin
		}
	} catch {
		// Reported below, without the value: it may carry a key.
	}
	problems.push(`${name} is not an http(s) URL`)
	return null
}

/** The token's audience and issuer, and the Operations origin, from the framework's variables; each problem is pushed. */
export function readFramework(framework: Readonly<Record<string, string>>, contractApp: string, problems: string[]): FrameworkVariables {
	const iamAppId = framework[FABRIKA_IAM_APP_ID]?.trim() ?? ''
	const parsed = parseAppEnvironmentId(iamAppId)
	if (iamAppId === '') {
		problems.push(`${FABRIKA_IAM_APP_ID} is not set; it is the audience every token must carry, <app>@<env>`)
	} else if (parsed === null) {
		problems.push(`${FABRIKA_IAM_APP_ID} '${iamAppId}' is not an application environment id (allowed: <app>@<env>)`)
	} else if (parsed.app !== contractApp) {
		problems.push(`${FABRIKA_IAM_APP_ID} names the application '${parsed.app}', but the contract declares '${contractApp}'`)
	}
	const issuer = httpOrigin('FABRIKA_IAM_ISSUER', framework['FABRIKA_IAM_ISSUER'], problems)
	const dsn = framework['FABRIKA_OPERATIONS_DSN']
	const operationsOrigin = dsn === undefined ? null : httpOrigin('FABRIKA_OPERATIONS_DSN', dsn, problems)
	return { iamAppId, issuer: issuer ?? '', operationsOrigin }
}

/** The deploy was approved with one contract; this build must be that contract, or it does not start (ADR-0022 rule 5). */
export function checkContractDigest(framework: Readonly<Record<string, string>>, actual: string, problems: string[]): void {
	const expected = framework[FABRIKA_CONTRACT_DIGEST]?.trim() ?? ''
	if (expected === '') {
		problems.push(`${FABRIKA_CONTRACT_DIGEST} is not set; it is the digest of the contract the deploy was approved with`)
	} else if (expected !== actual) {
		problems.push(
			`the contract's digest is ${actual}, but ${FABRIKA_CONTRACT_DIGEST} is ${expected}: this build is not the contract the deploy was approved with`,
		)
	}
}

/** The shortest secret accepted; Control generates 32 random bytes. */
const MIN_PROXY_SECRET_LENGTH = 32

/** The digest of the proxy secret the application compares every request's with, or `null` when it has none. */
export function readProxySecret(framework: Readonly<Record<string, string>>, required: boolean, problems: string[]): Uint8Array | null {
	const secret = framework[FABRIKA_PROXY_SECRET] ?? ''
	if (secret === '') {
		if (required) {
			problems.push(`${FABRIKA_PROXY_SECRET} is not set; the proxy authenticates itself to the application with it`)
		}
		return null
	}
	if (secret.length < MIN_PROXY_SECRET_LENGTH) {
		problems.push(`${FABRIKA_PROXY_SECRET} is shorter than ${MIN_PROXY_SECRET_LENGTH} characters`)
		return null
	}
	return proxySecretDigest(secret)
}

/** SHA-256 of a proxy secret: 32 bytes whatever the secret's length, as `timingSafeEqual` needs. */
export function proxySecretDigest(secret: string): Uint8Array {
	return createHash('sha256').update(secret).digest()
}

/**
 * The proxy proves it sent the request with the secret of this application environment (ADR-0022 rule 5). The
 * fixed-size digests are compared in constant time, so neither the length nor a prefix of the secret leaks. `null`:
 * the hop is a service binding, which authenticates the proxy itself.
 */
export function throughProxy(request: Request, expected: Uint8Array | null): boolean {
	if (expected === null) {
		return true
	}
	const presented = request.headers.get(PROXY_SECRET_HEADER) ?? ''
	return presented !== '' && timingSafeEqual(proxySecretDigest(presented), expected)
}

export function isCredentialed(row: EndpointRow | undefined): row is CredentialedEndpoint {
	return row !== undefined && row.requirement !== null
}

/**
 * The endpoint this application serves a request with: the proxy's secret first (a direct dial learns nothing, not even
 * whether its path exists), except on the health endpoint the platform's probe dials directly; then a canonical path the
 * table selects an endpoint `served` serves for. Throws the framework's own answer otherwise. The caller then checks the
 * proxy's decision (`checkEndpointDecision`).
 */
export function selectedEndpoint<S extends { readonly kind: string; readonly row: EndpointRow }>(
	request: Request,
	plan: EndpointPlan,
	served: S | undefined,
	proxySecret: Uint8Array | null,
): { readonly served: S; readonly plan: Extract<EndpointPlan, { readonly outcome: 'endpoint' }> } {
	if (served?.kind !== 'health' && !throughProxy(request, proxySecret)) {
		throw new ForbiddenError('This application answers only its proxy')
	}
	if (plan.outcome === 'non-canonical') {
		throw new BadRequestError('The request path is not canonical')
	}
	if (plan.outcome !== 'endpoint' || served === undefined) {
		throw new NotFoundError(`No endpoint serves ${request.method} ${rawRequestTarget(request.url).pathname}`)
	}
	return { served, plan }
}

/** The fixed envelope of every 5xx: what failed stays in the server's log, never in the answer. */
export function serverError(status: number): Response {
	return status === 503
		? jsonResponse({ error: { type: 'unavailable', message: 'Service unavailable' } }, 503)
		: jsonResponse({ error: { type: 'internal', message: 'Internal error' } }, status)
}

/** A refusal's structural answer below 500; a framework fault's status; every other failure a 500, in the fixed envelope. */
export function frameworkErrorResponse(error: unknown): Response {
	if (isStructuralError(error) && error.httpStatus < 500) {
		return toErrorResponse(error)
	}
	if (error instanceof ServerFault) {
		return serverError(error.status)
	}
	return serverError(isStructuralError(error) ? error.httpStatus : 500)
}
