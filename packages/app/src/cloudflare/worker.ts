// What the Worker of a contract application does the same way on either database (ADR-0065): the proxy secret it sets
// on every call to its object, the object it reaches by name, and its static answers built from the bundled artifact.
// `cloudflare.ts` (the object's SQLite) and `cloudflare-postgres.ts` (Postgres through Hyperdrive) share them.

import {
	type ApplicationObjects,
	FABRIKA_APPLICATION_JURISDICTION,
	FABRIKA_APPLICATION_LOCATION_HINT,
	FABRIKA_APPLICATION_OBJECT,
	FABRIKA_APPLICATION_OBJECTS,
	FABRIKA_PROXY_SECRET,
	parseApplicationJurisdiction,
	parseApplicationLocationHint,
	parseApplicationObjects,
} from '@fabrika/auth-core'
import { bootStatics, type WorkerSelection, workerSelection } from '../implement/boot.js'
import type { StaticRuntime } from '../implement/statics.js'
import { applicationEnvironment } from './application.js'
import { bindingAssets, bindingKeySource, method } from './bindings.js'
import { inJurisdiction } from './jurisdiction.js'
import { CLOUDFLARE_APPLICATION_BINDING, CLOUDFLARE_ASSETS_BINDING } from './names.js'

/** The environment's proxy secret, which every request the Worker forwards to its object carries. */
export function proxySecretOf(env: Readonly<Record<string, unknown>>): string {
	const secret = env[FABRIKA_PROXY_SECRET]
	if (typeof secret !== 'string' || secret === '') {
		throw new Error(`${FABRIKA_PROXY_SECRET} is not set; the application's Worker forwards nothing to its object without it`)
	}
	return secret
}

/**
 * The object of ordinary traffic and the objects an ops request may name, all in the environment's own namespace.
 * Without either variable (an older deploy) the one object is `application`.
 */
export function applicationObjects(env: Readonly<Record<string, unknown>>): ApplicationObjects {
	const object = env[FABRIKA_APPLICATION_OBJECT]
	const objects = env[FABRIKA_APPLICATION_OBJECTS]
	const parsed = parseApplicationObjects(typeof object === 'string' ? object : undefined, typeof objects === 'string' ? objects : undefined)
	if (parsed === null) {
		throw new Error(`${FABRIKA_APPLICATION_OBJECT} and ${FABRIKA_APPLICATION_OBJECTS} name no valid set of objects; a deploy writes both`)
	}
	return parsed
}

/** The object `name` of the environment's namespace (`FABRIKA_APPLICATION`), as a fetch. */
export function applicationObject(env: Readonly<Record<string, unknown>>, name: string): (request: Request) => Promise<Response> {
	const binding = env[CLOUDFLARE_APPLICATION_BINDING]
	const namespace = method(binding, 'get') === null ? null : inJurisdiction(env, binding, CLOUDFLARE_APPLICATION_BINDING)
	const idFromName = method(namespace, 'idFromName')
	const get = method(namespace, 'get')
	if (idFromName === null || get === null) {
		throw new Error(`the ${CLOUDFLARE_APPLICATION_BINDING} binding is missing; the provider binds the application's Durable Object to its Worker`)
	}
	// Cloudflare places an object near its first caller unless told; the hint counts only when the object is created. A
	// jurisdiction replaces it (ADR-0113): what Cloudflare does with a hint outside one is not documented.
	const locationHint = parseApplicationJurisdiction(env[FABRIKA_APPLICATION_JURISDICTION]) === null
		? parseApplicationLocationHint(env[FABRIKA_APPLICATION_LOCATION_HINT])
		: null
	const id = idFromName(name)
	const stub: unknown = locationHint === null ? get(id) : get(id, { locationHint })
	// Read, not tested with `in`: a stub answers `fetch` without owning the property.
	const fetchObject: unknown = typeof stub === 'object' && stub !== null ? Reflect.get(stub, 'fetch') : undefined
	if (typeof fetchObject !== 'function') {
		throw new Error(`the ${CLOUDFLARE_APPLICATION_BINDING} binding answered no object`)
	}
	return async (request) => {
		const response: unknown = await Reflect.apply(fetchObject, stub, [request])
		if (!(response instanceof Response)) {
			throw new Error("the application's object answered something that is not a Response")
		}
		return response
	}
}

/**
 * The Worker's selection for `env`, built once per environment object from the bundled artifact and shared by its
 * static answers and its relays; `null` without an artifact or with any problem in it, so every request goes to the
 * object, whose boot reports the problem.
 */
export function selectionOf(
	built: WeakMap<object, WorkerSelection | null>,
	env: Readonly<Record<string, unknown>>,
	approvedContract: string | undefined,
): WorkerSelection | null {
	const cached = built.get(env)
	if (cached !== undefined) {
		return cached
	}
	let selection: WorkerSelection | null = null
	if (approvedContract !== undefined) {
		try {
			selection = workerSelection({ approvedContract, environment: applicationEnvironment(env) })
		} catch {
			selection = null
		}
	}
	built.set(env, selection)
	return selection
}

/** The Worker's static answers for `env`, built once per environment object from its selection; `null` with any problem. */
export function staticsOf(
	built: WeakMap<object, StaticRuntime | null>,
	env: Readonly<Record<string, unknown>>,
	selection: WorkerSelection,
): StaticRuntime | null {
	const cached = built.get(env)
	if (cached !== undefined) {
		return cached
	}
	let statics: StaticRuntime | null = null
	try {
		statics = bootStatics(selection, { iam: bindingKeySource(env['IAM']), assets: bindingAssets(env[CLOUDFLARE_ASSETS_BINDING]) })
	} catch {
		statics = null
	}
	built.set(env, statics)
	return statics
}

/**
 * The isolate's one log line for each way its static answers fall back to `fallback` (`the object`, or `the application`
 * where the Worker serves it): answers stay correct, but the speed-up is gone. Fixed texts, so no value of the
 * environment or the request reaches the log.
 */
export function staticWarnings(fallback: 'the object' | 'the application'): { readonly unbuilt: () => void; readonly unserved: () => void } {
	let unbuilt = false
	let unserved = false
	return {
		unbuilt: () => {
			if (!unbuilt) {
				unbuilt = true
				console.warn(`fabrika: the Worker's static answers did not build; ${fallback} answers every request: statics_unbuilt`)
			}
		},
		unserved: () => {
			if (!unserved) {
				unserved = true
				console.warn(`fabrika: the Worker could not serve a static request and handed it to ${fallback}: static_unserved`)
			}
		},
	}
}
