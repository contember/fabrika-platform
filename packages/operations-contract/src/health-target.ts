/** What a health check may call and for how long: the rule Operations keeps, and Control asks a request by. */

export const DEFAULT_HEALTH_TIMEOUT_MS = 5_000
export const MAX_HEALTH_TIMEOUT_MS = 30_000
export const DEFAULT_FAILURE_THRESHOLD = 3
export const DEFAULT_RECOVERY_THRESHOLD = 2

export function resolveHealthCheckUrl(publicOrigin: string, path: string): URL {
	const origin = new URL(publicOrigin)
	if ((origin.protocol !== 'https:' && origin.protocol !== 'http:') || origin.username !== '' || origin.password !== '') {
		throw new RangeError('publicOrigin must be an HTTP origin without credentials')
	}
	if (origin.pathname !== '/' || origin.search !== '' || origin.hash !== '') {
		throw new RangeError('publicOrigin must not include a path, query, or fragment')
	}
	if (!path.startsWith('/') || path.startsWith('//') || path.includes('\\') || path.includes('#')) {
		throw new RangeError('health check path must be a same-origin relative path')
	}
	const target = new URL(path, origin)
	if (target.origin !== origin.origin || target.username !== '' || target.password !== '') {
		throw new RangeError('health check path must remain on publicOrigin')
	}
	return target
}
