// One parameter of a URL or of a native form, read by its field's schema: a string as it is, a number, a boolean and
// `null` only in their canonical spelling, so one value has one URL. The runtime reads a request with it, and the build
// asks it whether a URL holds what a tool may send.

import type { SchemaShape, StringShape } from '@fabrika/auth-core'

/** A parameter's value as `shape` reads it; a value no alternative spells canonically stays text, for the schema to refuse. */
export function scalarOf(shape: SchemaShape, value: string): unknown {
	switch (shape.type) {
		case 'optional':
			return scalarOf(shape.inner, value)
		case 'nullable':
			return value === 'null' && !readsText(shape.inner) ? null : scalarOf(shape.inner, value)
		case 'number':
			return canonicalNumber(value) ?? value
		case 'boolean':
			return value === 'true' ? true : value === 'false' ? false : value
		case 'null':
			return value === 'null' ? null : value
		case 'literal':
			return typeof shape.value === 'string' ? value : scalarOf(literalShape(shape.value), value)
		case 'union':
			for (const option of shape.options) {
				const read = scalarOf(option, value)
				if (read !== value || readsText(option)) return read
			}
			return value
		default:
			return value
	}
}

function literalShape(value: number | boolean | null): SchemaShape {
	if (value === null) return { type: 'null' }
	if (typeof value === 'boolean') return { type: 'boolean' }
	return { type: 'number', int: false, min: null, exclusiveMin: false, max: null, exclusiveMax: false, multipleOf: null }
}

/** Whether the shape reads text as itself, so `null` and `true` stay strings there. */
function readsText(shape: SchemaShape): boolean {
	switch (shape.type) {
		case 'string':
		case 'enum':
			return true
		case 'literal':
			return typeof shape.value === 'string'
		case 'optional':
		case 'nullable':
			return readsText(shape.inner)
		case 'union':
			return shape.options.some(readsText)
		default:
			return false
	}
}

/** `value` as a number when it is that number's canonical spelling (`1.5`, `-3`, never `01`, `1e3` or `+2`). */
function canonicalNumber(value: string): number | null {
	const number = Number(value)
	return value !== '' && Number.isFinite(number) && String(number) === value ? number : null
}

/**
 * A value `shape` takes that comes back from its own text as another one, or `undefined` when there is none: `null` for a
 * text, a number beside a text. One sample stands for each option, which is all `scalarOf` tells apart.
 */
export function misreadScalar(shape: SchemaShape): string | number | boolean | null | undefined {
	return samplesOf(shape).find((value) => scalarOf(shape, String(value)) !== value)
}

/** One value of each kind the shape takes; for a free text, the texts it takes that another kind spells. */
function samplesOf(shape: SchemaShape): (string | number | boolean | null)[] {
	switch (shape.type) {
		case 'string':
			return [...NUMBERS, 'true', 'false', 'null'].filter((text) => admits(shape, text))
		case 'enum':
			return [...shape.values]
		case 'literal':
			return [shape.value]
		case 'number':
			return [1]
		case 'boolean':
			return [true, false]
		case 'null':
			return [null]
		case 'optional':
			return samplesOf(shape.inner)
		case 'nullable':
			return [null, ...samplesOf(shape.inner)]
		case 'union':
			return shape.options.flatMap(samplesOf)
		default:
			return []
	}
}

/**
 * Texts that spell a number, one of every length a whole number has, for a schema that refuses `1` and takes `150`. A
 * pattern can take a number that is not among them; the proxy refuses that text when a tool is called with it.
 */
const NUMBERS = [...Array.from({ length: 21 }, (_, zeros) => String(10 ** zeros)), '0', '-1', '1.5', '2026']

/** Whether the text schema takes a text another kind spells. No format takes one. */
function admits({ format, minLength, maxLength, pattern, startsWith, endsWith, includes }: StringShape, text: string): boolean {
	return format === null && text.length >= (minLength ?? 0) && text.length <= (maxLength ?? text.length)
		&& (pattern === null || new RegExp(pattern).test(text))
		&& text.startsWith(startsWith ?? '') && text.endsWith(endsWith ?? '') && text.includes(includes ?? '')
}
