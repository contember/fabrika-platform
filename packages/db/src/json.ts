// JSON columns at the layer's boundary: `jsonb` on Postgres, a column declared `JSONB` on SQLite (the column list's
// `json`). A write takes a JSON value, checked and serialized here, and binds its text as one parameter: Postgres reads
// an untyped text parameter into `jsonb`, SQLite stores the text. A read answers the parsed value: `Bun.SQL` decodes
// `jsonb` itself, and `sqliteJson` parses SQLite's text. JS `null` is SQL NULL in both directions, so a top-level JSON
// `null` written by `ctx.sql` reads as `null` too. A JSON column is never compared, ordered, grouped or aggregated by
// the layer; a path condition is `ctx.sql`'s (`->>`). A column the policy declares a zod schema for (`json`) is checked
// against it: a write's value is parsed before it is serialized, and every value a read answers is parsed again.

import { z } from 'zod/v4'
import { hasOwn, isArray, OBJECT_PROTOTYPE, ownDescriptor, ownNames, ownSymbols, parseList, prototypeOf } from './builtins'
import { QueryRefusedError } from './errors'

const stringify = JSON.stringify
const parse = JSON.parse
const isFinite = Number.isFinite

/** A JSON value: what `JSON.parse` answers. An object member that is `undefined` is left out, as `JSON.stringify` does. */
export type JsonValue = string | number | boolean | null | readonly JsonValue[] | { readonly [key: string]: JsonValue | undefined }

/** What a JSON column takes: a JSON value other than a top-level `null`, which the layer writes as SQL NULL. */
export type JsonColumnValue = Exclude<JsonValue, null>

/** The zod schema a table policy declares for a JSON column (`json: { <column>: schema }`); its output is JSON. */
export type JsonSchema = z.core.$ZodType

/**
 * What a failed parse says of the value: the first issue's code, and the type it expected. No path, message or key: a
 * key or a message can quote the value, as a row error of `ctx.sql` never does.
 */
function issueText(error: z.core.$ZodError): string {
	const [issue] = error.issues
	if (issue === undefined) {
		return 'refused'
	}
	return issue.code === 'invalid_type' ? `${issue.code}, expected ${issue.expected}` : issue.code
}

/**
 * The text a column with a declared schema binds for a written value, or `null` (SQL NULL) where the schema answers
 * `null`. The value is first read as `jsonInput` reads any JSON column's (plain data only, so no getter, `toJSON` or
 * class instance reaches the schema), then parsed, and the schema's output is what is stored. A value the schema
 * refuses, and an output the schema would refuse on read, are `invalid_value` before anything is sent.
 */
export function schemaInput(schema: JsonSchema, value: unknown, where: string): string | null {
	const parsed = z.safeParse(schema, parse(jsonInput(value, where)))
	if (!parsed.success) {
		throw new QueryRefusedError('invalid_value', `${where} does not match its JSON schema (${issueText(parsed.error)})`)
	}
	if (parsed.data === null) {
		return null
	}
	const text = jsonInput(parsed.data, where)
	if (!z.safeParse(schema, parse(text)).success) {
		throw new QueryRefusedError('invalid_value', `${where}: its JSON schema refuses its own output, which every read parses again`)
	}
	return text
}

/**
 * A read value of a column with a declared schema, parsed by it: a stored value the schema refuses (written by
 * `ctx.sql`, a migration, or before the schema tightened) is `unexpected_row`, so no handler sees it.
 */
export function schemaOutput(schema: JsonSchema, value: unknown, where: string): unknown {
	const parsed = z.safeParse(schema, value)
	if (!parsed.success) {
		throw new QueryRefusedError('unexpected_row', `${where} came back in a shape its JSON schema refuses (${issueText(parsed.error)})`)
	}
	return parsed.data
}

/** How deep a written value may nest; deeper is refused, and so is a value that contains itself. */
export const MAX_JSON_DEPTH = 64

function refusal(where: string, detail: string): QueryRefusedError {
	return new QueryRefusedError('invalid_value', `${where} takes a JSON value (${detail})`)
}

/** Half of a surrogate pair, which Postgres refuses in `jsonb` text and SQLite would store. */
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/
const NUL = String.fromCharCode(0)

function text(value: string, where: string): string {
	if (value.includes(NUL) || LONE_SURROGATE.test(value)) {
		throw refusal(where, 'a string or key holds no NUL character and no lone surrogate')
	}
	return stringify(value)
}

function written(value: unknown, where: string, depth: number): string {
	if (typeof value === 'string') {
		return text(value, where)
	}
	if (value === null || typeof value === 'boolean') {
		return stringify(value)
	}
	if (typeof value === 'number') {
		if (!isFinite(value)) {
			throw refusal(where, 'a number is finite')
		}
		return stringify(value)
	}
	if (typeof value !== 'object') {
		throw refusal(where, `${typeof value} is not JSON`)
	}
	if (depth >= MAX_JSON_DEPTH) {
		throw refusal(where, `nested at most ${MAX_JSON_DEPTH} deep, and never containing itself`)
	}
	if (isArray(value)) {
		const items = parseList(value, (item) => {
			if (item === undefined) {
				throw refusal(where, 'an array holds no undefined')
			}
			return written(item, where, depth + 1)
		})
		if (items === undefined) {
			throw refusal(where, 'an array is a plain array without holes or accessors')
		}
		let serialized = '['
		for (let index = 0; index < items.length; index++) {
			serialized += `${index === 0 ? '' : ','}${items[index] ?? ''}`
		}
		return `${serialized}]`
	}
	const prototype: unknown = prototypeOf(value)
	if (prototype !== OBJECT_PROTOTYPE && prototype !== null) {
		throw refusal(where, 'an object is a plain object, not an instance of a class such as a Date or a Map')
	}
	if (ownSymbols(value).length > 0) {
		throw refusal(where, 'an object has string keys only')
	}
	const keys = ownNames(value)
	let serialized = '{'
	let first = true
	for (let index = 0; index < keys.length; index++) {
		const key = keys[index] ?? ''
		const descriptor = ownDescriptor(value, key)
		if (descriptor === undefined || !hasOwn(descriptor, 'value')) {
			throw refusal(where, `${key} is an accessor`)
		}
		const member: unknown = descriptor.value
		if (member === undefined) {
			continue
		}
		serialized += `${first ? '' : ','}${text(key, where)}:${written(member, where, depth + 1)}`
		first = false
	}
	return `${serialized}}`
}

/**
 * A written JSON column value as the text the layer binds: plain objects and arrays, strings, finite numbers, booleans
 * and nested `null`, read through own data properties only, so no `toJSON`, getter or method of the value runs.
 */
export function jsonInput(value: unknown, where: string): string {
	return written(value, where, 0)
}

/** Whether `value` is one a JSON column takes: a JSON value `jsonInput` serializes, other than `null`. */
export function isJsonColumnValue(value: unknown): value is JsonColumnValue {
	if (value === null) {
		return false
	}
	try {
		written(value, '', 0)
		return true
	} catch {
		return false
	}
}

/**
 * A SQLite JSON column's stored value as Postgres's driver answers `jsonb`: its text parsed. A `JSONB` column has
 * NUMERIC affinity, so a written number comes back as a number, which is that JSON value already.
 */
export function sqliteJson(value: unknown, where: string): unknown {
	if (typeof value === 'number') {
		return value
	}
	if (typeof value === 'string') {
		try {
			return parse(value)
		} catch {
			// Fall through: the text is not JSON, which no write of the layer stores.
		}
	}
	throw new QueryRefusedError('unexpected_row', `${where} came back as something other than JSON text, the form a JSON column is stored in on SQLite`)
}
