// `untrusted(schema, source)`: a text people outside the organization wrote, in a procedure's output. The endpoint's own
// answer does not change; a tool of the procedure answers the text as `{ untrusted: '<source>', text }`, so a model reads
// it as content and not as an instruction (ADR-0109).

import type { UntrustedSource } from '@fabrika/auth-core'
import { DataSchema } from './data-schema'
import { SchemaRefusal } from './replay'
import { isText, isUntrustedSource, markUntrusted, type TextSchema, UNTRUSTED_SOURCES } from './untrusted-mark'

export type { UntrustedSource } from '@fabrika/auth-core'

/**
 * A text of an output that came from outside: `brief: untrusted(z.string(), 'email')`. A string only; a list of texts is
 * `z.array(untrusted(z.string(), 'chat'))`, and an optional one `z.optional(untrusted(z.string(), 'form'))`.
 */
export function untrusted<S extends TextSchema>(schema: DataSchema<S>, source: UntrustedSource): DataSchema<S>
export function untrusted<S extends TextSchema>(schema: S, source: UntrustedSource): S
export function untrusted(schema: DataSchema<TextSchema> | TextSchema, source: UntrustedSource): DataSchema<TextSchema> | TextSchema {
	if (!isUntrustedSource(source)) {
		throw new SchemaRefusal(`untrusted() with ${JSON.stringify(source)}, which is no source of a text`, `one of ${UNTRUSTED_SOURCES.join(', ')}`)
	}
	if (schema instanceof DataSchema) {
		return new DataSchema<TextSchema>('untrusted', false, schema, [source])
	}
	if (!isText(schema)) {
		throw new SchemaRefusal('untrusted() marks a text', "untrusted(z.string(), 'email'), and z.array(untrusted(z.string(), 'email')) for a list")
	}
	return markUntrusted(schema, source)
}
