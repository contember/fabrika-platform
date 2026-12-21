// Reading a `px_` credential off a request: the bearer header and the session cookie.

/** Read the token out of an `Authorization: Bearer <token>` header. Null when absent/non-bearer. */
export function readBearer(header: string | null): string | null {
	if (header === null) {
		return null
	}
	const match = /^Bearer\s+(.+)$/i.exec(header.trim())
	return match ? (match[1]?.trim() ?? null) : null
}

// One credential (RFC 9110 §11.4): an auth-scheme, whitespace, and a token68. A comma-joined list never matches.
const SINGLE_CREDENTIAL = /^([!#$%&'*+.^_`|~0-9A-Za-z-]+)[ \t]+([A-Za-z0-9._~+/-]+=*)$/
const BASE64 = /^[A-Za-z0-9+/]+=*$/

/**
 * Whether an `Authorization` value may carry a platform key: a credential (or its scheme) that starts with the key
 * prefix, a Basic user or password that does, or a value this check cannot read as exactly one credential. Such a value
 * is never forwarded to an application, whatever its row says: a key sent to a webhook URL by mistake must not reach
 * application code. A key is read only from the start (IAM, `readBearer`), so a long bearer that holds the prefix
 * elsewhere still passes.
 */
export function carriesPlatformKey(header: string, keyPrefix: string): boolean {
	const credential = SINGLE_CREDENTIAL.exec(header.trim())
	const scheme = credential?.[1]
	const payload = credential?.[2]
	if (scheme === undefined || payload === undefined) {
		// Several credentials, or none readable: a lenient reader downstream may still find a key in one.
		return true
	}
	if (scheme.startsWith(keyPrefix) || payload.startsWith(keyPrefix)) {
		return true
	}
	if (scheme.toLowerCase() !== 'basic') {
		return false
	}
	if (!BASE64.test(payload)) {
		return true
	}
	try {
		const decoded = atob(payload)
		const separator = decoded.indexOf(':')
		return separator < 0 || decoded.startsWith(keyPrefix) || decoded.slice(separator + 1).startsWith(keyPrefix)
	} catch {
		// Not canonical base64: a lenient decoder downstream may still read a key out of it.
		return true
	}
}

/** Read a single cookie value out of a raw `Cookie` header. Null when absent or malformed. */
export function readCookie(header: string | null, name: string): string | null {
	if (!header) {
		return null
	}
	for (const part of header.split(';')) {
		const eq = part.indexOf('=')
		if (eq !== -1 && part.slice(0, eq).trim() === name) {
			const value = part.slice(eq + 1).trim()
			return value === '' ? null : value
		}
	}
	return null
}
