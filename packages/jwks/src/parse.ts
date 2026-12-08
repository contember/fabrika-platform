import type { Jwks } from '@fabrika/auth-core'
import { z } from 'zod'

function ownFields(raw: unknown): unknown {
	if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return raw
	// Binding responses can carry prototypes; inherited fields are not part of a public key.
	const fields = Object.fromEntries(
		['kty', 'crv', 'x', 'y', 'kid', 'alg', 'use']
			.filter(field => Object.hasOwn(raw, field))
			.map(field => [field, Reflect.get(raw, field)]),
	)
	Object.setPrototypeOf(fields, null)
	return fields
}

const publicJwkSchema = z.preprocess(
	ownFields,
	z.object({
		kty: z.literal('EC'),
		crv: z.string().optional(),
		x: z.string().optional(),
		y: z.string().optional(),
		kid: z.string().optional(),
		alg: z.string().optional(),
		use: z.string().optional(),
	}).refine(key => Object.values(key).every(value => value !== undefined)),
)

/** A key of a type this release verifies nothing with (RSA, OKP, ML-DSA's `AKP`, …): an issuer may publish it beside its EC keys. */
const foreignJwkSchema = z.preprocess(ownFields, z.object({ kty: z.string().refine(kty => kty !== 'EC') }).transform(() => null))

const jwksSchema = z.preprocess(
	(body) => {
		if (typeof body !== 'object' || body === null || Array.isArray(body)) return body
		return { keys: Object.hasOwn(body, 'keys') ? Reflect.get(body, 'keys') : undefined }
	},
	z.object({ keys: z.array(z.union([publicJwkSchema, foreignJwkSchema])) }).transform(({ keys }, ctx) => {
		const usable = keys.filter(key => key !== null)
		// A set of foreign keys alone verifies nothing: an outage, never a verdict that every token is invalid.
		if (keys.length > 0 && usable.length === 0) {
			ctx.addIssue({ code: 'custom', message: 'No key of a supported kty' })
			return z.NEVER
		}
		return { keys: usable }
	}),
)

/**
 * Skip a key of another `kty`, so one new key type does not break verification everywhere. Reject the whole set when an
 * EC member, or a member without a string `kty`, cannot be represented, or when only foreign keys remain: dropping it
 * would misreport an outage as an invalid token.
 */
export function parseJwks(body: unknown): Jwks | null {
	const result = jwksSchema.safeParse(body)
	return result.success ? result.data : null
}
