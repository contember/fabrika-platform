// Where a deployed Worker's own bindings say its application's Durable Objects are (ADR-0113).

import { CLOUDFLARE_APPLICATION_BINDING } from '@fabrika/app/build'
import { FABRIKA_APPLICATION_JURISDICTION, parseApplicationJurisdiction } from '@fabrika/auth-core'
import { z } from 'zod'
import type { DataJurisdiction } from './data-jurisdiction'
import type { ObjectsPlace } from './runner-protocol'
import type { WorkerBinding } from './worker-ownership'

const variableSchema = z.object({ type: z.literal('plain_text'), name: z.literal(FABRIKA_APPLICATION_JURISDICTION), text: z.string() }).passthrough()

/** The jurisdiction the objects of a Worker with these bindings are in, or null for none. */
export const boundObjectJurisdiction = (bindings: readonly unknown[]): DataJurisdiction | null => {
	const [value] = bindings.flatMap((binding) => {
		const parsed = variableSchema.safeParse(binding)
		return parsed.success ? [parsed.data.text] : []
	})
	return parseApplicationJurisdiction(value)
}

/**
 * Refuse a deploy that would reach other objects than the Worker it replaces: a jurisdiction is part of an object's id,
 * so the application would open an empty database and leave its data behind. Whatever the setting says. Only a move's own
 * deploy (`movedFrom`) replaces a Worker whose objects are where the move takes them from.
 */
export const assertObjectsKept = (
	marked: ReadonlyMap<string, readonly WorkerBinding[]>,
	asked: DataJurisdiction | undefined,
	movedFrom?: ObjectsPlace,
): void => {
	for (const [script, bindings] of marked) {
		if (!bindings.some(({ type, name }) => type === 'durable_object_namespace' && name === CLOUDFLARE_APPLICATION_BINDING)) continue
		const held = boundObjectJurisdiction(bindings)
		if (held === (asked ?? null) || (movedFrom !== undefined && movedFrom === (held ?? 'none'))) continue
		const place = (jurisdiction: DataJurisdiction | null) => jurisdiction === null ? 'no jurisdiction' : `the jurisdiction \`${jurisdiction}\``
		throw new Error(
			`cloudflare: the Worker ${script} keeps its application's objects in ${place(held)}, and this deploy would look for them in ${
				place(asked ?? null)
			}, where they are empty. If the Worker's data is not this environment's, give the application another Worker name`,
		)
	}
}
