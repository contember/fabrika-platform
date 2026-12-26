/**
 * The claims an identity provider's id_token must carry for a person to sign in, each with its allowed values
 * (`OIDC_REQUIRED_CLAIMS`). Empty when the installation requires none.
 */
export type OidcRequiredClaims = ReadonlyMap<string, readonly string[]>

/** The most values one claim may allow. */
export const MAX_OIDC_CLAIM_VALUES = 20

/** Claims IAM checks itself: a requirement on one would repeat that check or contradict it. */
const CHECKED_CLAIMS: ReadonlySet<string> = new Set(['sub', 'iss', 'aud', 'exp', 'email'])

/**
 * Read `OIDC_REQUIRED_CLAIMS`: a JSON object from the name of a top-level claim to one allowed value or a list of 1 to 20.
 * Unset or empty requires nothing. Anything else is refused, so a typo stops the start instead of turning the check
 * off. The error names the variable and the claim, never a value.
 */
export function parseOidcRequiredClaims(raw: string | undefined, name = 'OIDC_REQUIRED_CLAIMS'): OidcRequiredClaims {
	if (raw === undefined || raw === '') return new Map()
	const shape = `${name} must be a JSON object from claim names to a string or a list of strings, such as {"hd":"example.com"}`
	let parsed: unknown
	try {
		parsed = JSON.parse(raw)
	} catch {
		throw new Error(`${shape}; it is not JSON`)
	}
	if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error(shape)
	const required = new Map<string, readonly string[]>()
	for (const [claim, value] of Object.entries(parsed)) {
		if (claim === '') throw new Error(`${name} names a claim without a name`)
		if (CHECKED_CLAIMS.has(claim)) throw new Error(`${name} may not name ${claim}: IAM checks it on its own`)
		const values: readonly unknown[] = Array.isArray(value) ? value : [value]
		const allowed = values.filter((item): item is string => typeof item === 'string' && item !== '')
		if (values.length === 0 || values.length > MAX_OIDC_CLAIM_VALUES || allowed.length !== values.length) {
			throw new Error(`${name}: ${claim} must be a non-empty string or a list of 1 to ${MAX_OIDC_CLAIM_VALUES} of them`)
		}
		required.set(claim, allowed)
	}
	if (required.size === 0) throw new Error(`${name} names no claim; leave it unset to require none`)
	return required
}

/** One spelling of what `required` asks for: the same for two rules that admit the same tokens, however they are written. */
export function oidcClaimRule(required: OidcRequiredClaims): string {
	const claims = [...required].map(([claim, values]) => [claim, [...new Set(values)].sort()] as const)
	return JSON.stringify(claims.sort(([one], [other]) => one < other ? -1 : 1))
}
