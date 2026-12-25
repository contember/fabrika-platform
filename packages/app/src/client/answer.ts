// Reads an answer with the output schema its reader was built with. A page stays open across a deploy, so the server
// that answers it may hold a newer contract: the fields the page's schema does not declare are left out, and the same
// strict schema judges the rest. The server's side is untouched: it is strict both ways.

import { z } from 'zod/v4'
// By name: `z.core` as a value puts all of zod on the page, its messages in every language with it.
import { $ZodArray, $ZodDefault, $ZodDiscriminatedUnion, $ZodNullable, $ZodObject, $ZodOptional, $ZodRecord, $ZodTuple } from 'zod/v4/core'

/**
 * `answer` as `schema` parses it, without the fields it does not declare. It is the reader's own value, changed in place.
 * The caller reports no issue, so the application's zod error map, which would see the refused values, is not asked.
 */
export function readAnswer(schema: z.core.$ZodType, answer: unknown): z.ZodSafeParseResult<unknown> {
	leaveOutUndeclared(schema, answer)
	return z.safeParse(schema, answer, { error: () => 'refused' })
}

/** Deletes, at any depth, each field of an object that the schema reading the object does not declare. */
function leaveOutUndeclared(schema: z.core.$ZodType, value: unknown): void {
	if (typeof value !== 'object' || value === null) {
		return
	}
	const reading = readingOf(schema)
	if (reading === null) {
		return
	}
	if ('discriminator' in reading) {
		const branch = reading.branches.get(Reflect.get(value, reading.discriminator))
		if (branch !== undefined) {
			leaveOutUndeclared(branch, value)
		}
		return
	}
	for (const name of Object.keys(value)) {
		const declared = reading.parts.get(name) ?? reading.rest
		if (declared !== null) {
			leaveOutUndeclared(declared, Reflect.get(value, name))
		} else if (reading.object && !Array.isArray(value)) {
			Reflect.deleteProperty(value, name)
		}
	}
}

/** How a schema reads the keys of an object or the items of an array. */
interface PartsReading {
	/** An object's fields by name, a tuple's items by index. */
	readonly parts: ReadonlyMap<string, z.core.$ZodType>
	/** An array's items, a tuple's further ones and a record's values: a record's key is data, so it is never left out. */
	readonly rest: z.core.$ZodType | null
	readonly object: boolean
}

/** A discriminated union: the branch of each value of its discriminator, as zod itself picks it. */
interface BranchReading {
	readonly discriminator: string
	readonly branches: ReadonlyMap<unknown, z.core.$ZodType>
}

/** Kept per schema: an answer of many rows reads each of its schemas as many times. */
const readings = new WeakMap<z.core.$ZodType, PartsReading | BranchReading | null>()

function readingOf(schema: z.core.$ZodType): PartsReading | BranchReading | null {
	const kept = readings.get(schema)
	if (kept !== undefined) {
		return kept
	}
	const reading = findReading(schema)
	readings.set(schema, reading)
	return reading
}

/**
 * `null` for a scalar, and for a plain union: nothing on the wire tells a field added to one of its branches from a new
 * branch, or from another branch's new enum value, so nothing is left out in it and the strict schema refuses the answer.
 */
function findReading(schema: z.core.$ZodType): PartsReading | BranchReading | null {
	if (schema instanceof $ZodOptional || schema instanceof $ZodNullable || schema instanceof $ZodDefault) {
		return readingOf(schema._zod.def.innerType)
	}
	if (schema instanceof $ZodDiscriminatedUnion) {
		const { discriminator, options } = schema._zod.def
		const named = options.flatMap((option) => [...(option._zod.propValues?.[discriminator] ?? [])].map((value) => [value, option] as const))
		return { discriminator, branches: new Map<unknown, z.core.$ZodType>(named) }
	}
	if (schema instanceof $ZodObject) {
		return { parts: new Map(Object.entries(schema._zod.def.shape)), rest: null, object: true }
	}
	if (schema instanceof $ZodTuple) {
		const { items, rest } = schema._zod.def
		return { parts: new Map(items.map((item, index) => [String(index), item])), rest, object: false }
	}
	if (schema instanceof $ZodArray) {
		return { parts: new Map(), rest: schema._zod.def.element, object: false }
	}
	return schema instanceof $ZodRecord ? { parts: new Map(), rest: schema._zod.def.valueType, object: false } : null
}
