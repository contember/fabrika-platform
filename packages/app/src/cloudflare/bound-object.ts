// A named object of a namespace the platform bound to the application's Worker, in the environment's data jurisdiction
// (ADR-0113). Every call of an object of ordinary traffic or of the live connections comes through here.

import {
	FABRIKA_APPLICATION_JURISDICTION,
	FABRIKA_APPLICATION_LOCATION_HINT,
	parseApplicationJurisdiction,
	parseApplicationLocationHint,
} from '@fabrika/auth-core'
import { method } from './bindings.js'
import { inJurisdiction } from './jurisdiction.js'

/** The object `name` of the namespace bound as `binding`, as a fetch. */
export function boundObject(env: Readonly<Record<string, unknown>>, binding: string, name: string): (request: Request) => Promise<Response> {
	const namespace = env[binding]
	return objectOf(env, method(namespace, 'get') === null ? null : inJurisdiction(env, namespace, binding), binding, name)
}

/**
 * The object `name` a move into the data jurisdiction left outside it (ADR-0113 §5), or `null` while the environment
 * keeps its objects outside one: that object may be the one of ordinary traffic, and nothing may reach it this way.
 */
export function objectLeftOutside(
	env: Readonly<Record<string, unknown>>,
	binding: string,
	name: string,
): ((request: Request) => Promise<Response>) | null {
	return parseApplicationJurisdiction(env[FABRIKA_APPLICATION_JURISDICTION]) === null ? null : objectOf(env, env[binding], binding, name)
}

function objectOf(
	env: Readonly<Record<string, unknown>>,
	within: unknown,
	binding: string,
	name: string,
): (request: Request) => Promise<Response> {
	const idFromName = method(within, 'idFromName')
	const get = method(within, 'get')
	if (idFromName === null || get === null) {
		throw new Error(`the ${binding} binding is missing; the provider binds the application's Durable Objects to its Worker`)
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
