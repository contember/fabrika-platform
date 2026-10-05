import { z } from 'zod'
import { builderBindingSchema, configuredBindings } from '../bindings'

export const configuredOriginSchema = z.string().min(1).max(2_048).refine((value) => {
	try {
		const url = new URL(value)
		const literalHost = z.hostname().safeParse(url.hostname).success || url.hostname === '[::1]'
		return (url.protocol === 'http:' || url.protocol === 'https:')
			&& (value === url.origin || value === `${url.origin}/`)
			&& url.username === '' && url.password === '' && literalHost
	} catch {
		return false
	}
}, 'Configure a literal canonical HTTP(S) origin').transform((value) => new URL(value).origin)

export const configuredBindingsJsonSchema = z.string().min(2).max(256_000).transform((value, context) => {
	try {
		const json: unknown = JSON.parse(value)
		return configuredBindings(z.array(builderBindingSchema).max(100).parse(json))
	} catch {
		context.addIssue({ code: 'custom', message: 'Configure a strict JSON array of unique operator-owned builder bindings' })
		return z.NEVER
	}
})
