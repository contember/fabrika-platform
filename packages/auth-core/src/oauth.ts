/** OAuth 2.1 primitives shared by IAM (issuer), the proxy (enforcement) and resource servers (verification). */

/** RFC 8707 resources are byte-exact; plain HTTP is reserved for loopback development. */
export function isOAuthResourceUri(value: unknown): value is string {
	if (!isUriText(value)) return false
	try {
		const url = new URL(value)
		const local = url.hostname === 'localhost' || url.hostname.endsWith('.localhost') || url.hostname === '127.0.0.1' || url.hostname === '[::1]'
		return (url.protocol === 'https:' || (url.protocol === 'http:' && local)) && !uriAuthority(value).includes('@') && !value.includes('#')
	} catch {
		return false
	}
}

/** Client ID Metadata Document identifier: HTTPS, explicit path, no userinfo, fragment or dot segments. */
export function isCimdClientId(value: unknown): value is string {
	if (!isUriText(value) || value.includes('#') || uriAuthority(value).includes('@')) return false
	try {
		const url = new URL(value)
		const authorityAndPath = value.slice(value.indexOf('://') + 3).split(/[?#]/)[0] ?? ''
		const pathStart = authorityAndPath.indexOf('/')
		if (url.protocol !== 'https:' || pathStart === -1) return false
		const segments = authorityAndPath.slice(pathStart).split('/').map((segment) => segment.replace(/%2e/gi, '.'))
		return !segments.some((segment) => segment === '.' || segment === '..')
	} catch {
		return false
	}
}

/**
 * The client id of every installation's own command-line client: a public client IAM knows without a metadata document.
 * It is the one client id that is not a CIMD URL.
 */
export const OAUTH_CLI_CLIENT_ID = 'fabrika-cli'

/** The public device client an agent obtains an application grant with (ADR-0090). It is never served Control's resources. */
export const AGENT_CLIENT_ID = 'agent-cli'

/** A client id a token or revocation request may name: a CIMD document's URL, or one of the two built-in clients. */
export function isOAuthClientId(value: unknown): value is string {
	return value === OAUTH_CLI_CLIENT_ID || value === AGENT_CLIENT_ID || isCimdClientId(value)
}

/** The longest single scope token. */
export const MAX_OAUTH_SCOPE_LENGTH = 200

/** RFC 6749 scope-token syntax; duplicates and empty sets are refused. */
export function parseOAuthScopes(value: unknown): string[] | null {
	if (!Array.isArray(value) || value.length === 0 || value.length > 64) return null
	const scopes: string[] = []
	for (const item of value) {
		if (
			typeof item !== 'string' || item.length === 0 || item.length > MAX_OAUTH_SCOPE_LENGTH || !/^[\x21\x23-\x5b\x5d-\x7e]+$/.test(item)
			|| scopes.includes(item)
		) {
			return null
		}
		scopes.push(item)
	}
	return scopes
}

/** A scope dimension type, or a value of one, as a parameterized scope token carries it (`deploy:alpha`, `read:project=a`). */
export function isScopeParameterText(value: unknown): value is string {
	return typeof value === 'string' && value.length <= 100 && /^[A-Za-z0-9][A-Za-z0-9._@-]*$/.test(value)
}

function isUriText(value: unknown): value is string {
	return typeof value === 'string' && value.length > 0 && value.length <= 2048 && !/[\s\\<>"{}|^`]/.test(value)
		&& !/%(?![A-Fa-f0-9]{2})/.test(value) && /^https?:\/\/[^/?#]+(?:[/?#]|$)/i.test(value)
}

function uriAuthority(value: string): string {
	return value.split('://')[1]?.split(/[/?#]/)[0] ?? ''
}
