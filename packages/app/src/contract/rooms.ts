// The rooms of the live connection and who sees who is online (ADR-0112): what a contract may declare. The contract
// build and the parser of an artifact share these rules, and the hub reads a state by the shape they let through.

import type { ContractArtifact, RoomArtifact, SchemaShape } from '@fabrika/auth-core'

export const ROOM_LIMITS = {
	rooms: 32,
	fields: 16,
	/** The longest a field stays on without being set again. */
	expiresSeconds: 60,
} as const

export const ROOM_ALLOWED =
	"rooms: { <name>: { on: '<dimension>', action: '<action>', state: z.strictObject({ … }), expires?: { <field>: <seconds> }, showToExternal?: 'never' | 'active' } }"

export const ONLINE_ALLOWED = "online: { action: '<action>' }"

const FIELD_ALLOWED = 'a boolean, an enum, a literal, a number, or a string with min and max alone'

/** The vocabulary's, declared or built. */
interface Names {
	readonly actions: Readonly<Record<string, unknown>>
	readonly dimensions: Readonly<Record<string, unknown>>
}

/** What is wrong with the rooms and `online` of an artifact, by where it is wrong. */
export function roomProblems(
	contract: Pick<ContractArtifact, 'rooms' | 'online'> & Names,
): readonly (readonly [string, string])[] {
	const { rooms = {}, online } = contract
	const problems: (readonly [string, string])[] = []
	if (Object.keys(rooms).length > ROOM_LIMITS.rooms) problems.push(['rooms', `declares more than ${ROOM_LIMITS.rooms} rooms`])
	for (const [name, room] of Object.entries(rooms)) {
		for (const problem of problemsOf(room, contract)) problems.push([`room '${name}'`, problem])
	}
	if (online !== undefined && !Object.hasOwn(contract.actions, online.action)) {
		problems.push(['online', `'${online.action}' is not an action of the contract`])
	}
	return problems
}

function problemsOf(room: RoomArtifact, { actions, dimensions }: Names): string[] {
	const problems: string[] = []
	if (!Object.hasOwn(dimensions, room.on)) problems.push(`'${room.on}' is not a dimension of the contract`)
	if (!Object.hasOwn(actions, room.action)) problems.push(`'${room.action}' is not an action of the contract`)
	if (room.state.type !== 'object') return [...problems, 'state is not an object (allowed: z.strictObject({ … }))']
	const { fields } = room.state
	if (Object.keys(fields).length > ROOM_LIMITS.fields) problems.push(`state has more than ${ROOM_LIMITS.fields} fields`)
	for (const [field, shape] of Object.entries(fields)) {
		const plain = shape.type === 'optional' ? shape.inner : shape
		if (!isChecked(plain)) problems.push(`state.${field} is none that the hub checks (allowed: ${FIELD_ALLOWED})`)
		// Whoever joins has said nothing yet, and the others are shown them all the same.
		else if (shape.type !== 'optional' && shape.type !== 'boolean') {
			problems.push(`state.${field} has no value when a person joins (allowed: .optional(), or a boolean, which starts as false)`)
		}
	}
	const expires = Object.entries(room.expires ?? {})
	for (const [field, seconds] of expires) {
		if (!Object.hasOwn(fields, field)) problems.push(`expires.${field} is no field of the state`)
		if (!Number.isInteger(seconds) || seconds < 1 || seconds > ROOM_LIMITS.expiresSeconds) {
			problems.push(`expires.${field} is not a whole number of seconds from 1 to ${ROOM_LIMITS.expiresSeconds}`)
		}
	}
	if (room.showToExternal === 'active' && expires.length === 0) {
		problems.push("showToExternal: 'active' shows whoever has a field of expires on, and there is none")
	}
	return problems
}

function isChecked(shape: SchemaShape): boolean {
	switch (shape.type) {
		case 'boolean':
		case 'null':
		case 'literal':
		case 'enum':
			return true
		case 'number':
			return shape.multipleOf === null
		case 'string':
			return [shape.format, shape.pattern, shape.startsWith, shape.endsWith, shape.includes].every((rule) => rule === null)
		case 'nullable':
			return isChecked(shape.inner)
		default:
			return false
	}
}
