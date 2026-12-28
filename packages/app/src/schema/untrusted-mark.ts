// The mark of a text people outside the organization wrote (`untrusted(z.string(), 'email')`), kept as a check of the
// string that refuses nothing. Zod copies a string's checks into what each further method returns, so the mark stays on
// `untrusted(z.string(), 'email').max(200)`, where a property set on the schema would be lost.

import type { UntrustedSource } from '@fabrika/auth-core'
import { z } from 'zod/v4'

/** The strings a mark goes on: a plain string and each of its formats. */
export type TextSchema = z._ZodString

export function isText(schema: z.core.$ZodType): schema is TextSchema {
	return schema instanceof z.ZodString || schema instanceof z.ZodStringFormat
}

/** Every source by its name; a page's bundle holds this list, so it comes from no module of the contract. */
export const UNTRUSTED_SOURCE = {
	call: 'call',
	chat: 'chat',
	email: 'email',
	file: 'file',
	form: 'form',
	web: 'web',
} as const satisfies { readonly [S in UntrustedSource]: S }

export const UNTRUSTED_SOURCES: readonly UntrustedSource[] = Object.values(UNTRUSTED_SOURCE)

/** The marks made here: a check another module names the same is no mark. */
const marks = new WeakMap<object, UntrustedSource>()

export function isUntrustedSource(value: unknown): value is UntrustedSource {
	return UNTRUSTED_SOURCES.some((source) => source === value)
}

/** `schema` with the mark; the schema given stays without it. */
export function markUntrusted<S extends TextSchema>(schema: S, source: UntrustedSource): S {
	const mark: z.core.$ZodCheck<string> = { _zod: { def: { check: 'untrusted' }, check: () => undefined, onattach: [] } }
	marks.set(mark, source)
	return schema.check(mark)
}

/** The source a check marks its string with, or `null` for every other check. */
export function untrustedSourceOf(check: object): UntrustedSource | null {
	return marks.get(check) ?? null
}
