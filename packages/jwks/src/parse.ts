import { type Jwks, tokenKeyAlg } from '@fabrika/auth-core'
import { z } from 'zod'

function ownFields(raw: unknown): unknown {
	if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return raw
	// Binding responses can carry prototypes; inherited fields are not part of a public key.
	const fields = Object.fromEntries(
		['kty', 'crv', 'x', 'y', 'n', 'e', 'kid', 'alg', 'use']
			.filter(field => Object.hasOwn(raw, field))
			.map(field => [field, Reflect.get(raw, field)]),
	)
	Object.setPrototypeOf(fields, null)
	return fields
}

const ecJwkSchema = z.preprocess(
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

/** An RSA key no token may be signed with (`tokenKeyAlg`) is skipped like a foreign one. */
const rsaJwkSchema = z.preprocess(
	ownFields,
	z.object({
		kty: z.literal('RSA'),
		n: z.string().optional(),
		e: z.string().optional(),
		kid: z.string().optional(),
		alg: z.string().optional(),
		use: z.string().optional(),
	}).refine(key => Object.values(key).every(value => value !== undefined)).transform(key => tokenKeyAlg(key) === null ? null : key),
)

/** A key of a type this release verifies nothing with (OKP, ML-DSA's `AKP`, …): an issuer may publish it beside the keys it signs with. */
const foreignJwkSchema = z.preprocess(
	ownFields,
	z.object({ kty: z.string().refine(kty => kty !== 'EC' && kty !== 'RSA') }).transform(() => null),
)

const jwksSchema = z.preprocess(
	(body) => {
		if (typeof body !== 'object' || body === null || Array.isArray(body)) return body
		return { keys: Object.hasOwn(body, 'keys') ? Reflect.get(body, 'keys') : undefined }
	},
	z.object({ keys: z.array(z.union([ecJwkSchema, rsaJwkSchema, foreignJwkSchema])) }).transform(({ keys }, ctx) => {
		const usable = keys.filter(key => key !== null)
		// A set of skipped keys alone verifies nothing: an outage, never a verdict that every token is invalid.
		if (keys.length > 0 && usable.length === 0) {
			ctx.addIssue({ code: 'custom', message: 'No key a token may be signed with' })
			return z.NEVER
		}
		return { keys: usable }
	}),
)

/**
 * Skip a key of another `kty` and an RSA key no token may be signed with, so one new key does not break verification
 * everywhere. Reject the whole set when an EC or RSA member, or a member without a string `kty`, cannot be represented,
 * or when only skipped keys remain: dropping it would misreport an outage as an invalid token.
 */
export function parseJwks(body: unknown): Jwks | null {
	const result = jwksSchema.safeParse(body)
	return result.success ? result.data : null
}
