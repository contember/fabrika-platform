// A person's state in a room (ADR-0112) as the hub reads it: by the shape the contract declares, which `roomProblems`
// keeps small enough to be checked here without a schema library or the application's own code.

import type { RoomArtifact, SchemaShape } from '@fabrika/auth-core'
import { ROOM_WIRE } from './room-protocol'

export type RoomState = Readonly<Record<string, string | number | boolean | null>>

/** A field of `expires` that is on: since when, and until when unless it is set again. */
export type Active = Readonly<Record<string, [since: number, until: number]>>

const fieldsOf = ({ state }: RoomArtifact): Readonly<Record<string, SchemaShape>> => state.type === 'object' ? state.fields : {}

/** `value` when it is a state of the room and small enough, or `null`. */
export function readState(rule: RoomArtifact, value: Readonly<Record<string, unknown>>): RoomState | null {
	const fields = fieldsOf(rule)
	if (Object.keys(value).some((field) => !Object.hasOwn(fields, field))) return null
	const state: Record<string, string | number | boolean | null> = {}
	// In the order of the contract, so the same state is the same text.
	for (const [field, shape] of Object.entries(fields)) {
		if (!Object.hasOwn(value, field)) {
			if (shape.type !== 'optional') return null
			continue
		}
		const given = value[field]
		if (!isPlain(given) || !holds(shape, given)) return null
		state[field] = given
	}
	return Buffer.byteLength(JSON.stringify(state)) > ROOM_WIRE.stateBytes ? null : state
}

/** What a person who said nothing is shown with: every boolean that has to be there is off. */
export function blankState(rule: RoomArtifact): RoomState {
	return Object.fromEntries(Object.entries(fieldsOf(rule)).filter(([, shape]) => shape.type !== 'optional').map(([field]) => [field, false]))
}

const isOn = (value: string | number | boolean | null | undefined): boolean => value !== undefined && value !== null && value !== false

/** The fields of `expires` that `state` has on; one that was on before keeps since when. */
export function activeOf(rule: RoomArtifact, state: RoomState, before: Active, now: number): Active {
	return Object.fromEntries(
		Object.entries(rule.expires ?? {}).filter(([field]) => isOn(state[field])).map(([field, seconds]) => {
			const held = before[field]
			return [field, [held !== undefined && held[1] > now ? held[0] : now, now + seconds * 1_000]]
		}),
	)
}

/** `state` without what turned off by `now`. */
export function currentState(rule: RoomArtifact, state: RoomState, active: Active, now: number): RoomState {
	const over = Object.keys(rule.expires ?? {}).filter((field) => isOn(state[field]) && (active[field]?.[1] ?? 0) <= now)
	return over.length === 0 ? state : { ...withoutFields(state, over), ...pick(blankState(rule), over) }
}

/** `state` as a person from outside is shown it: what is on, and nothing else that was said. */
export function activeState(rule: RoomArtifact, state: RoomState, fields: readonly string[]): RoomState {
	return { ...blankState(rule), ...pick(state, fields) }
}

const pick = (state: RoomState, fields: readonly string[]): RoomState =>
	Object.fromEntries(Object.entries(state).filter(([field]) => fields.includes(field)))
const withoutFields = (state: RoomState, fields: readonly string[]): RoomState =>
	Object.fromEntries(Object.entries(state).filter(([field]) => !fields.includes(field)))

const isPlain = (value: unknown): value is string | number | boolean | null =>
	value === null || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean'

function holds(shape: SchemaShape, value: string | number | boolean | null): boolean {
	switch (shape.type) {
		case 'boolean':
			return typeof value === 'boolean'
		case 'null':
			return value === null
		case 'literal':
			return value === shape.value
		case 'enum':
			return typeof value === 'string' && shape.values.includes(value)
		case 'optional':
			return holds(shape.inner, value)
		case 'nullable':
			return value === null || holds(shape.inner, value)
		case 'number': {
			if (typeof value !== 'number' || (shape.int && !Number.isSafeInteger(value))) return false
			const { min, max, exclusiveMin, exclusiveMax } = shape
			return (min === null || (exclusiveMin ? value > min : value >= min)) && (max === null || (exclusiveMax ? value < max : value <= max))
		}
		case 'string':
			return typeof value === 'string' && value.length >= (shape.minLength ?? 0) && value.length <= (shape.maxLength ?? Number.POSITIVE_INFINITY)
		default:
			return false
	}
}
