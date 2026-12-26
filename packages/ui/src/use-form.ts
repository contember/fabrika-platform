import { useCallback, useRef, useState } from 'react'
import type { FieldBinding } from './Field'

/** One problem a schema found, as Standard Schema (standardschema.dev) reports it. */
export interface StandardIssue {
	readonly message: string
	readonly path?: readonly (PropertyKey | { readonly key: PropertyKey })[] | undefined
}

export type StandardResult<Output> = { readonly value: Output; readonly issues?: undefined } | { readonly issues: readonly StandardIssue[] }

/**
 * The part of a Standard Schema the form reads. A zod schema is one, so the kit validates with it without depending on
 * zod.
 */
export interface StandardSchema<Input, Output> {
	readonly '~standard': {
		readonly validate: (value: unknown) => StandardResult<Output> | Promise<StandardResult<Output>>
		readonly types?: { readonly input: Input; readonly output: Output } | undefined
	}
}

/** The fields of `V` that hold text, which a `Field` binds to an input, a select or a textarea. */
export type TextField<V> = { [K in keyof V]-?: V[K] extends string ? K : never }[keyof V] & string

/** What `form.field(name)` spreads onto a `Field`: its name, its error and the binding of its control. */
export interface FormFieldProps {
	readonly name: string
	readonly error: string | undefined
	readonly bind: FieldBinding
}

export type FormCheck<Output> = { readonly ok: true; readonly value: Output } | { readonly ok: false }

export interface FormState<Input, Output, Version = unknown> {
	/** The version of the row the fields started from: what the save sends as its `expectVersion`. */
	readonly version: Version
	/** The values the fields show, of the schema's input type. */
	readonly values: Input
	/** The first message for each refused path (`title`, `lines.0.amount`); `''` holds what concerns no field. */
	readonly errors: Readonly<Record<string, string>>
	set<K extends keyof Input>(name: K, value: Input[K]): void
	field(name: TextField<Input>): FormFieldProps
	/** Validates the values with the schema: the output, or `{ ok: false }` with `errors` shown. */
	check(): Promise<FormCheck<Output>>
	/** Back to the latest initial values and their version, with no errors: after a save, or to let go of what was typed. */
	reset(): void
}

/** The first message per dotted path; an issue without a path is the form's own, under `''`. */
function errorsOf(issues: readonly StandardIssue[]): Readonly<Record<string, string>> {
	const errors: Record<string, string> = {}
	for (const issue of issues) {
		const path = (issue.path ?? []).map((segment) => String(typeof segment === 'object' ? segment.key : segment)).join('.')
		errors[path] ??= issue.message
	}
	return errors
}

const NO_ERRORS: Readonly<Record<string, string>> = Object.freeze({})

function isPlainObject(value: unknown): value is object {
	if (typeof value !== 'object' || value === null) return false
	const prototype: unknown = Object.getPrototypeOf(value)
	return prototype === Object.prototype || prototype === null
}

/** Whether two values hold the same data: an array, a plain object and a `Date` by content, anything else by identity. */
function sameValue(left: unknown, right: unknown): boolean {
	if (Object.is(left, right)) return true
	if (left instanceof Date && right instanceof Date) return Object.is(left.getTime(), right.getTime())
	if (Array.isArray(left) && Array.isArray(right)) {
		return left.length === right.length && left.every((item, index) => sameValue(item, right[index]))
	}
	if (!isPlainObject(left) || !isPlainObject(right)) return false
	const keys = Object.keys(left)
	return keys.length === Object.keys(right).length
		&& keys.every((key) => Object.hasOwn(right, key) && sameValue(Reflect.get(left, key), Reflect.get(right, key)))
}

/**
 * The state of a form over a schema: the values its fields show, starting at `initial`, and the schema's messages by
 * field. A field binds through `<Field label="Title" {...form.field('title')}>`. Errors appear after the first check
 * and then follow every change, so a fixed field clears at once. When `initial` holds other values (the record was
 * saved or changed meanwhile), the form starts over from them. Arrays, plain objects and `Date`s compare by content; any
 * other value in `initial` (a `Map`, a function) must keep its identity across renders, or every render starts over.
 *
 * A form that edits a row says which `version` of it `initial` is. A row somebody else changed then takes nothing away: a
 * form that was edited keeps its values and `form.version`, the one it started from, so its save is refused as a conflict
 * instead of writing over what the person never saw. One that was not edited starts over from the row.
 */
export function useForm<Input extends object, Output>(
	schema: StandardSchema<Input, Output>,
	initial: NoInfer<Input>,
): FormState<Input, Output, undefined>
export function useForm<Input extends object, Output, Version>(
	schema: StandardSchema<Input, Output>,
	initial: NoInfer<Input>,
	row: { readonly version: Version },
): FormState<Input, Output, Version>
export function useForm<Input extends object, Output, Version>(
	schema: StandardSchema<Input, Output>,
	initial: NoInfer<Input>,
	row?: { readonly version: Version },
): FormState<Input, Output, Version | undefined> {
	const [values, setValues] = useState(initial)
	const [errors, setErrors] = useState(NO_ERRORS)
	const [seed, setSeed] = useState({ values: initial, version: row?.version })
	const latest = useRef(values)
	const latestSeed = useRef(seed)
	latestSeed.current = { values: initial, version: row?.version }
	const checked = useRef(false)
	// Only the newest validation sets the errors: an older asynchronous one may settle after it.
	const sequence = useRef(0)

	const validate = useCallback(async (next: Input): Promise<StandardResult<Output>> => {
		const call = ++sequence.current
		const result = await schema['~standard'].validate(next)
		if (call === sequence.current) setErrors(result.issues === undefined ? NO_ERRORS : errorsOf(result.issues))
		return result
	}, [schema])

	const startOver = useCallback((from: { readonly values: Input; readonly version: Version | undefined }) => {
		sequence.current++
		checked.current = false
		latest.current = from.values
		setSeed(from)
		setValues(from.values)
		setErrors(NO_ERRORS)
	}, [])

	// What the person typed is worth keeping, unless the row says the same by now, as after their own save.
	const edited = (): boolean =>
		Object.keys(values).some((name) => {
			const value: unknown = Reflect.get(values, name)
			return !sameValue(value, Reflect.get(seed.values, name)) && !sameValue(value, Reflect.get(initial, name))
		})
	// `initial` is usually built on every render: only other data, not a new object, starts the form over.
	const moved = !sameValue(seed.values, initial) || !sameValue(seed.version, row?.version)
	if (moved && (row === undefined || !edited())) startOver({ values: initial, version: row?.version })

	// A bound control writes text; the schema judges it, so a literal union field is checked there, not here.
	const write = useCallback((name: PropertyKey, value: unknown) => {
		const next: Input = { ...latest.current, [name]: value }
		latest.current = next
		setValues(next)
		if (checked.current) void validate(next)
	}, [validate])
	const set = useCallback(<K extends keyof Input>(name: K, value: Input[K]) => write(name, value), [write])

	const check = useCallback(async (): Promise<FormCheck<Output>> => {
		checked.current = true
		const result = await validate(latest.current)
		return result.issues === undefined ? { ok: true, value: result.value } : { ok: false }
	}, [validate])

	const reset = useCallback(() => startOver(latestSeed.current), [startOver])

	const field = (name: TextField<Input>): FormFieldProps => {
		const value = values[name]
		return {
			name,
			error: Object.hasOwn(errors, name) ? errors[name] : undefined,
			bind: { value: typeof value === 'string' ? value : '', onChange: (next) => write(name, next) },
		}
	}

	return { version: seed.version, values, errors, set, field, check, reset }
}
