// Where a tool's output holds texts marked `untrusted()`, read from the schema: the artifact keeps the places beside the
// tool (ADR-0109), so the mark changes no schema shape, no row and no export.

import { elementMarks, type UntrustedMarks } from '@fabrika/auth-core'
import { z } from 'zod/v4'
import { zodSchemaOf } from '../schema/data-schema'
import { SchemaRefusal } from '../schema/replay'
import { untrustedSourceOf } from '../schema/untrusted-mark'
import type { Schema } from './define'
import type { Problems } from './problems'

/** The kind of the tool's procedure and where its problems go. */
interface Reading {
	readonly kind: 'query' | 'mutation'
	readonly problems: Problems
}

/** The marks of `schema`, or `null` where it holds none, or where the replay refuses it, which `describeSchema` reports. */
export function untrustedMarks(schema: Schema, where: string, reading: Reading): UntrustedMarks | null {
	try {
		return marksOf(schema, where, reading)
	} catch (error) {
		if (error instanceof SchemaRefusal) return null
		throw error
	}
}

function marksOf(described: Schema | z.core.$ZodType, where: string, reading: Reading): UntrustedMarks | null {
	const schema: z.core.$ZodType = zodSchemaOf(described)
	const inside = (inner: z.core.$ZodType) => marksOf(inner, where, reading)
	if (schema instanceof z.core.$ZodString || schema instanceof z.core.$ZodStringFormat) {
		const source = (schema._zod.def.checks ?? []).map(untrustedSourceOf).filter((mark) => mark !== null).at(-1)
		return source === undefined ? null : { source }
	}
	if (schema instanceof z.core.$ZodArray) {
		return ofArray([], inside(schema._zod.def.element))
	}
	if (schema instanceof z.core.$ZodTuple) {
		const rest = schema._zod.def.rest
		return ofArray(schema._zod.def.items.map(inside), rest === null ? null : inside(rest))
	}
	if (schema instanceof z.core.$ZodRecord) {
		if (inside(schema._zod.def.keyType) !== null) {
			reading.problems.add(
				where,
				"a record's key is marked untrusted(), and a tool's result labels no key (allowed: a list of objects that hold the text)",
			)
		}
		const { keyType, valueType } = schema._zod.def
		const values = inside(valueType)
		// A record of an enum holds the fields the enum names and no other.
		if (keyType instanceof z.core.$ZodEnum) return withFields([...keyType._zod.values].map((name) => [String(name), values]))
		return values === null ? null : { values }
	}
	if (schema instanceof z.core.$ZodObject) {
		return withFields(Object.entries(schema._zod.def.shape).map(([name, field]) => [name, marksOf(field, `${where}.${name}`, reading)]))
	}
	if (schema instanceof z.core.$ZodUnion) {
		return schema._zod.def.options.map(inside).reduce(merged, null)
	}
	if (schema instanceof z.core.$ZodDefault && reading.kind === 'mutation') {
		// The answer a receipt keeps is read by this schema again, and a value the default filled in may read as another.
		reading.problems.add(where, 'a default in the answer of a mutation that is a tool (allowed: a field the handler fills, or z.optional())')
	}
	if (schema instanceof z.core.$ZodOptional || schema instanceof z.core.$ZodDefault || schema instanceof z.core.$ZodNullable) {
		return inside(schema._zod.def.innerType)
	}
	return null
}

/** The marks of an array whose first elements hold `elements`, by position, and every later one `items`. */
function ofArray(elements: readonly (UntrustedMarks | null)[], items: UntrustedMarks | null): UntrustedMarks | null {
	const named = items === null ? elements.slice(0, elements.map((element) => element !== null).lastIndexOf(true) + 1) : elements
	if (named.length === 0 && items === null) return null
	return { ...(named.length === 0 ? {} : { elements: named }), ...(items === null ? {} : { items }) }
}

function withFields(fields: readonly (readonly [name: string, marks: UntrustedMarks | null])[], rest: UntrustedMarks = {}): UntrustedMarks | null {
	const marked = fields.filter((field): field is readonly [string, UntrustedMarks] => field[1] !== null)
	const marks = marked.length === 0 ? rest : { ...rest, fields: Object.fromEntries(marked) }
	return Object.keys(marks).length === 0 ? null : marks
}

/**
 * The marks of two options of a union, which one JSON value may be either of. A text either option marks is marked: which
 * option an answer is, is not known where the labels are put on, and a label too many costs less than one too few.
 */
function merged(a: UntrustedMarks | null, b: UntrustedMarks | null): UntrustedMarks | null {
	if (a === null || b === null) return a ?? b
	const source = a.source === undefined || b.source === undefined || a.source === b.source ? a.source ?? b.source : 'mixed'
	const positions = Math.max(a.elements?.length ?? 0, b.elements?.length ?? 0)
	const array = ofArray(
		Array.from({ length: positions }, (_, position) => merged(elementMarks(a, position), elementMarks(b, position))),
		merged(a.items ?? null, b.items ?? null),
	)
	const values = merged(a.values ?? null, b.values ?? null)
	const names = [...new Set([...Object.keys(a.fields ?? {}), ...Object.keys(b.fields ?? {})])]
	// A field one option names may be any field of another option's record.
	const fields = names.map((name) => [name, [fieldOf(a, name), fieldOf(b, name), values].reduce(merged, null)] as const)
	return withFields(fields, {
		...(source === undefined ? {} : { source }),
		...array,
		...(values === null ? {} : { values }),
	})
}

function fieldOf(marks: UntrustedMarks, name: string): UntrustedMarks | null {
	return marks.fields !== undefined && Object.hasOwn(marks.fields, name) ? marks.fields[name] ?? null : null
}
