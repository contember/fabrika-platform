// The data jurisdiction of the environment's Durable Objects (ADR-0113). It is part of an object's id: one name is
// another object, with another database, in each jurisdiction. So a value this release cannot honour stops the
// application instead of opening an empty database or one outside.

import { FABRIKA_APPLICATION_JURISDICTION, parseApplicationJurisdiction } from '@fabrika/auth-core'
import { method } from './bindings.js'

/** `namespace` (the binding `binding`), narrowed to the jurisdiction the platform wrote, or as it is without one. */
export function inJurisdiction(env: Readonly<Record<string, unknown>>, namespace: unknown, binding: string): unknown {
	const jurisdiction = parseApplicationJurisdiction(env[FABRIKA_APPLICATION_JURISDICTION])
	if (jurisdiction === null) {
		return namespace
	}
	const narrow = method(namespace, 'jurisdiction')
	if (narrow === null) {
		throw new Error(`the ${binding} binding takes no jurisdiction, and this environment keeps its data in \`${jurisdiction}\``)
	}
	return narrow(jurisdiction)
}

/** The jurisdiction in the id of the object that runs; absent where the runtime has none. */
function objectJurisdiction(state: object): unknown {
	const id: unknown = Reflect.get(state, 'id')
	return typeof id === 'object' && id !== null ? Reflect.get(id, 'jurisdiction') : undefined
}

/** Refuses to run an object that lies elsewhere than the platform says, whoever asked for it. */
export function assertObjectJurisdiction(env: Readonly<Record<string, unknown>>, state: object): void {
	const expected = parseApplicationJurisdiction(env[FABRIKA_APPLICATION_JURISDICTION])
	const actual = objectJurisdiction(state) ?? null
	if (actual !== expected) {
		throw new Error(
			`this object is in the jurisdiction ${String(actual ?? 'none')}, and ${FABRIKA_APPLICATION_JURISDICTION} says ${
				expected ?? 'none'
			}; it does not start`,
		)
	}
}
