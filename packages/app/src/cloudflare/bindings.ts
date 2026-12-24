// The Worker bindings a contract application's object boots with, each read structurally: IAM's application
// entrypoint, the SPA's Workers Assets and the owners' proxy Workers.

import { DecodedIamMembership, DecodedIamTerminals } from '@fabrika/auth'
import {
	FABRIKA_APPLICATION_LOCATION_HINT,
	FABRIKA_PROXY_SECRET,
	type IamMembershipRpc,
	type IamTerminalRpc,
	type Jwks,
	type MintFromKeyResult,
	parseApplicationLocationHint,
} from '@fabrika/auth-core'
import { parseJwks } from '@fabrika/jwks'
import { z } from 'zod/v4'
import { BootError } from '../implement/boot.js'
import { CONNECT_BINDING_PREFIX, type ConnectFetch } from '../implement/connect.js'
import type { SpaAssets } from '../implement/dispatch.js'
import type { IamKeySource } from '../implement/hop.js'
import type { WorkloadTokenSource } from '../implement/workload.js'
import { isPageRoute } from '../spa-fallback.js'

/**
 * The method `name` of a binding, bound to it, or `null` when it has none. Read, never tested with `in`: a service
 * binding stub may answer a method without owning the property (Lopata's has no `has` trap).
 */
export function method(target: unknown, name: string): ((...args: unknown[]) => unknown) | null {
	if (typeof target !== 'object' || target === null) {
		return null
	}
	const found: unknown = Reflect.get(target, name)
	return typeof found === 'function' ? (...args) => Reflect.apply(found, target, args) : null
}

/** The environment's proxy secret, which every request to an object of the application carries. */
export function proxySecretOf(env: Readonly<Record<string, unknown>>): string {
	const secret = env[FABRIKA_PROXY_SECRET]
	if (typeof secret !== 'string' || secret === '') {
		throw new Error(`${FABRIKA_PROXY_SECRET} is not set; the application's Worker forwards nothing to its object without it`)
	}
	return secret
}

/** The object `name` of the namespace bound as `binding`, as a fetch. */
export function boundObject(env: Readonly<Record<string, unknown>>, binding: string, name: string): (request: Request) => Promise<Response> {
	const namespace = env[binding]
	const idFromName = method(namespace, 'idFromName')
	const get = method(namespace, 'get')
	if (idFromName === null || get === null) {
		throw new Error(`the ${binding} binding is missing; the provider binds the application's Durable Objects to its Worker`)
	}
	// Cloudflare places an object near its first caller unless told; the hint counts only when the object is created.
	const locationHint = parseApplicationLocationHint(env[FABRIKA_APPLICATION_LOCATION_HINT])
	const id = idFromName(name)
	const stub: unknown = locationHint === null ? get(id) : get(id, { locationHint })
	// Read, not tested with `in`: a stub answers `fetch` without owning the property.
	const fetchObject: unknown = typeof stub === 'object' && stub !== null ? Reflect.get(stub, 'fetch') : undefined
	if (typeof fetchObject !== 'function') {
		throw new Error(`the ${binding} binding answered no object`)
	}
	return async (request) => {
		const response: unknown = await Reflect.apply(fetchObject, stub, [request])
		if (!(response instanceof Response)) {
			throw new Error("the application's object answered something that is not a Response")
		}
		return response
	}
}

export function bindingKeySource(binding: unknown): IamKeySource {
	const getJwks = method(binding, 'getJwks')
	if (getJwks === null) {
		throw new BootError(['the IAM binding is missing (env.IAM); the platform binds it to every application Worker'])
	}
	return {
		async getJwks() {
			const jwks = parseJwks(await getJwks())
			if (jwks === null) {
				throw new Error('IAM returned no usable key set')
			}
			return jwks
		},
	}
}

/** How long a key set fetched ahead waits for the verification it was fetched for; past that, that one fetches its own. */
export const JWKS_PREFETCH_HOLD_MS = 10_000

/**
 * IAM's key set as one object instance asks for it: concurrent calls share the one under way, and a cold start may
 * start it ahead. Never shared by two instances or a stateless Worker's requests: in workerd a call another context
 * started may never settle in this one.
 */
export interface InstanceKeySource extends IamKeySource {
	/**
	 * Starts a call whose answer the next `getJwks` within `JWKS_PREFETCH_HOLD_MS` takes; one that failed is no answer,
	 * and that `getJwks` calls again. The verifier's own cache and rotation rules apply to the answer as to any other.
	 */
	prefetch(): void
}

export function instanceKeySource(source: IamKeySource): InstanceKeySource {
	let ahead: { readonly answer: Promise<Jwks>; readonly at: number } | null = null
	let underWay: Promise<Jwks> | null = null
	const held = (): Promise<Jwks> | null => (ahead !== null && Date.now() - ahead.at < JWKS_PREFETCH_HOLD_MS ? ahead.answer : null)
	return {
		prefetch() {
			if (held() !== null) {
				return
			}
			const answer = source.getJwks()
			// Its failure belongs to the call that takes it, which calls again; one nobody takes is dropped.
			answer.catch(() => {})
			ahead = { answer, at: Date.now() }
		},
		getJwks() {
			if (underWay !== null) {
				return underWay
			}
			const answer = held()
			ahead = null
			const call = answer === null ? source.getJwks() : answer.catch(() => source.getJwks())
			underWay = call
			const done = () => {
				if (underWay === call) {
					underWay = null
				}
			}
			call.then(done, done)
			return call
		},
	}
}

/**
 * IAM's membership operations on the `IAM` binding (`PropustkaApplication`), every answer decoded like the HTTP
 * transport's. A binding without them is no membership transport, and `boot` refuses a contract that needs one.
 */
export function bindingMembership(binding: unknown): IamMembershipRpc | undefined {
	const methods = ['requestDelegation', 'createScope', 'assignMember', 'revokeMember', 'listMembers', 'issueLink', 'revokeLink'] as const
	if (!methods.every((name) => method(binding, name) !== null)) {
		return undefined
	}
	return new DecodedIamMembership(async (name, input) => {
		const call = method(binding, name)
		if (call === null) {
			throw new Error(`the IAM binding has no ${name}`)
		}
		return await call(input)
	})
}

/** The identifications at a terminal over the IAM binding, when its entrypoint serves them (ADR-0067). */
export function bindingTerminals(binding: unknown): IamTerminalRpc | undefined {
	const methods = ['inspectIdentification', 'assertIdentity', 'cancelIdentification'] as const
	if (!methods.every((name) => method(binding, name) !== null)) {
		return undefined
	}
	return new DecodedIamTerminals(async (name, input) => {
		const call = method(binding, name)
		if (call === null) {
			throw new Error(`the IAM binding has no ${name}`)
		}
		return await call(input)
	})
}

const mintFromKeyResultSchema = z.union([
	z.strictObject({ ok: z.literal(true), token: z.string().min(1), expiresAt: z.number() }),
	z.strictObject({ ok: z.literal(false), reason: z.enum(['invalid_key', 'unknown_principal', 'disabled', 'token_too_large']) }),
])

/**
 * IAM's token exchange on the `IAM` binding (`mintFromKey`), for the keys of the jobs, webhooks and public procedures.
 * An answer that is not IAM's decided outcome throws: "IAM could not be asked".
 */
export function bindingWorkloadTokens(binding: unknown): WorkloadTokenSource | undefined {
	if (method(binding, 'mintFromKey') === null) {
		return undefined
	}
	return {
		async exchange(input): Promise<MintFromKeyResult> {
			const mint = method(binding, 'mintFromKey')
			if (mint === null) {
				throw new Error('the IAM binding has no mintFromKey')
			}
			const parsed = mintFromKeyResultSchema.safeParse(await mint({ app: input.app, key: input.key, requestId: crypto.randomUUID() }))
			if (!parsed.success) {
				throw new Error('IAM answered the workload token exchange with something that is not its outcome')
			}
			return parsed.data
		},
	}
}

/**
 * The SPA and link mounts' files from the Workers Assets binding, whose directory mirrors the request paths: the mount
 * `/admin` reads `admin/…` of it, the root mount the rest (the Cloudflare deploy stages each mount's `dir` there). A page
 * route that names no file (`isPageRoute`) gets the mount's `index.html`, as `diskAssets` serves it: Workers Assets
 * answers `<prefix>/` with it. A missing asset stays 404.
 */
export function bindingAssets(binding: unknown): SpaAssets | undefined {
	const fetchAsset = method(binding, 'fetch')
	if (fetchAsset === null) {
		return undefined
	}
	const fetched = async (request: Request): Promise<Response> => {
		const response: unknown = await fetchAsset(request)
		if (!(response instanceof Response)) {
			throw new Error('the ASSETS binding answered something that is not a Response')
		}
		return response
	}
	return {
		async serve(mount, request) {
			const response = await fetched(request)
			if (response.status !== 404 || !isPageRoute(request)) {
				return response
			}
			const index = new URL(request.url)
			index.pathname = mount.prefix === '/' ? '/' : `${mount.prefix}/`
			index.search = ''
			if (index.pathname === new URL(request.url).pathname) {
				return response
			}
			await response.body?.cancel()
			return await fetched(new Request(index, { method: request.method, headers: request.headers }))
		},
	}
}

/**
 * The service bindings to owners' proxy Workers (`FABRIKA_CONNECT_<IMPORT>`), which `captureEnvironment` keeps from
 * the application because no `FABRIKA_*` value reaches it. A binding routes by itself: the URL it is called with
 * carries the owner's host, which the proxy Worker selects the application by.
 */
export function connectBindings(env: Readonly<Record<string, unknown>>): Record<string, ConnectFetch> {
	const bindings: Record<string, ConnectFetch> = {}
	for (const [name, binding] of Object.entries(env)) {
		// Read, not tested with `in`: a binding stub may answer `fetch` without owning the property (Lopata's does not).
		const fetchOwner: unknown = name.startsWith(CONNECT_BINDING_PREFIX) && typeof binding === 'object' && binding !== null
			? Reflect.get(binding, 'fetch')
			: undefined
		if (typeof fetchOwner === 'function') {
			bindings[name] = async (request) => {
				const response: unknown = await Reflect.apply(fetchOwner, binding, [request])
				if (!(response instanceof Response)) {
					throw new Error(`the ${name} binding answered something that is not a Response`)
				}
				return response
			}
		}
	}
	return bindings
}
