// One parser of an object-storage connection (N5 in docs/ideas/cloud-providers.md), which Control's run logs,
// Operations' payloads and an application's files read under their own variable prefix: the bucket, the endpoint, the
// region, the addressing and where the credentials come from. Today's variables keep their meaning; `_ADDRESSING` and
// `_CREDENTIALS` are new and optional. A container cloud's task holds no long-lived key: with `_CREDENTIALS=container`
// the store reads short-lived ones from the ECS container credentials endpoint and refreshes them before they expire
// (`containerCredentials`, which lives in `@fabrika/aws-signing` and is re-exported here).
// Messages name variables, never a value: a key or an endpoint may be a credential.

import {
	type AwsCredentials,
	type AwsCredentialSource,
	CONTAINER_CREDENTIALS_VARIABLE,
	type ContainerCredentialOptions,
	containerCredentials,
	isContainerCredentialsPath,
} from '@fabrika/aws-signing'

export {
	CONTAINER_CREDENTIALS_ORIGIN,
	type ContainerCredentialOptions,
	containerCredentials,
	CREDENTIAL_REFRESH_BEFORE_MS,
	CREDENTIAL_RETRY_MS,
} from '@fabrika/aws-signing'

/** Where a store's credentials come from. */
export type StorageCredentialSource =
	| { readonly kind: 'static'; readonly accessKeyId: string; readonly secretAccessKey: string }
	/** The ECS container credentials endpoint, at the path the container's environment names. */
	| { readonly kind: 'container'; readonly relativeUri: string }

export interface StorageConnection {
	readonly bucket: string
	/** Absent: the provider's default endpoint for the region (AWS S3). */
	readonly endpoint?: string
	readonly region: string
	/** `virtual` addresses `https://<bucket>.<host>`; `path` (the default, as before) `https://<host>/<bucket>`. */
	readonly addressing: 'path' | 'virtual'
	readonly credentials: StorageCredentialSource
}

export interface StorageConnectionOptions {
	/** The region a connection that names none signs for: what the caller signed for before the variable. */
	readonly defaultRegion: string
	/** Whether a static connection must name its endpoint (an application's always did). */
	readonly endpoint: 'required' | 'optional'
	/** The container's own environment, which holds the credentials endpoint's path; the process's by default. */
	readonly environment?: Readonly<Record<string, string | undefined>>
}

/** A connection the variables cannot describe; `problems` name variables only. */
export class StorageConnectionError extends Error {
	override readonly name = 'StorageConnectionError'
	constructor(readonly problems: readonly string[]) {
		super(`the object storage is not configured: ${problems.join('; ')}`)
	}
}

/** Whether `value` is a `StorageConnectionError`, read structurally: a caller in another package may hold another copy. */
export function storageConnectionProblems(value: unknown): readonly string[] | null {
	if (!(value instanceof Error) || value.name !== 'StorageConnectionError') return null
	const problems: unknown = Reflect.get(value, 'problems')
	return Array.isArray(problems) && problems.every((problem) => typeof problem === 'string') ? problems : null
}

/** A region name as S3-compatible stores spell them: `eu-central-1`, `auto`. */
const REGION = /^[a-z0-9][a-z0-9-]{0,31}$/

/**
 * The connection the variables under `prefix` (`FABRIKA_APP_STORAGE`) describe, or `undefined` when none of them is
 * set. `<prefix>_BUCKET`, `_ENDPOINT`, `_REGION`, `_ACCESS_KEY_ID` and `_SECRET_ACCESS_KEY` keep their meaning;
 * `_ADDRESSING` is `path` or `virtual`, `_CREDENTIALS` is `static` (the key pair, the default) or `container`, which
 * takes no key pair.
 */
export function parseStorageConnection(
	variables: Readonly<Record<string, string | undefined>>,
	prefix: string,
	options: StorageConnectionOptions,
): StorageConnection | undefined {
	const name = (suffix: string): string => `${prefix}_${suffix}`
	const value = (suffix: string): string => variables[name(suffix)]?.trim() ?? ''
	const suffixes = ['BUCKET', 'ENDPOINT', 'REGION', 'ACCESS_KEY_ID', 'SECRET_ACCESS_KEY', 'ADDRESSING', 'CREDENTIALS']
	if (suffixes.every((suffix) => value(suffix) === '')) {
		return undefined
	}
	const problems: string[] = []
	const region = value('REGION')
	if (region !== '' && !REGION.test(region)) {
		problems.push(`${name('REGION')} is not a region name (lowercase letters, digits and hyphens)`)
	}
	const addressing = value('ADDRESSING')
	if (addressing !== '' && addressing !== 'path' && addressing !== 'virtual') {
		problems.push(`${name('ADDRESSING')} is 'path' or 'virtual'`)
	}
	const mode = value('CREDENTIALS')
	if (mode !== '' && mode !== 'static' && mode !== 'container') {
		problems.push(`${name('CREDENTIALS')} is 'static' or 'container'`)
	}
	const bucket = value('BUCKET')
	if (bucket === '') {
		problems.push(`${name('BUCKET')} is not set`)
	}
	const endpoint = value('ENDPOINT')
	if (endpoint !== '' && !isEndpoint(endpoint)) {
		problems.push(`${name('ENDPOINT')} is not an http(s) URL without credentials, a query or a fragment`)
	}
	let credentials: StorageCredentialSource | undefined
	if (mode === 'container') {
		for (const suffix of ['ACCESS_KEY_ID', 'SECRET_ACCESS_KEY']) {
			if (value(suffix) !== '') problems.push(`${name(suffix)} is set, but ${name('CREDENTIALS')} is 'container'`)
		}
		const relativeUri = (options.environment ?? process.env)[CONTAINER_CREDENTIALS_VARIABLE]?.trim() ?? ''
		if (!isContainerCredentialsPath(relativeUri)) {
			problems.push(
				`${name('CREDENTIALS')} is 'container', but ${CONTAINER_CREDENTIALS_VARIABLE} is not a path the container credentials endpoint serves`,
			)
		} else {
			credentials = { kind: 'container', relativeUri }
		}
	} else {
		const missing = ['ACCESS_KEY_ID', 'SECRET_ACCESS_KEY', ...(options.endpoint === 'required' ? ['ENDPOINT'] : [])].filter((suffix) =>
			value(suffix) === ''
		)
		for (const suffix of missing) {
			problems.push(`${name(suffix)} is not set; the platform writes every ${prefix}_* variable together`)
		}
		if (missing.length === 0) {
			credentials = { kind: 'static', accessKeyId: value('ACCESS_KEY_ID'), secretAccessKey: value('SECRET_ACCESS_KEY') }
		}
	}
	if (problems.length > 0 || credentials === undefined) {
		throw new StorageConnectionError(problems)
	}
	return {
		bucket,
		...(endpoint === '' ? {} : { endpoint }),
		region: region === '' ? options.defaultRegion : region,
		addressing: addressing === 'virtual' ? 'virtual' : 'path',
		credentials,
	}
}

/**
 * An endpoint the store may be handed as written: `http://` or `https://` spelled out (a URL parser would repair
 * `https:host`, and the client would get the original), no credentials, no query, no fragment. A path stays allowed:
 * the form of Zerops' `apiUrl`, which an application's variable references, is not recorded.
 */
function isEndpoint(value: string): boolean {
	if (!/^https?:\/\/[^/]/.test(value)) return false
	try {
		const url = new URL(value)
		return url.username === '' && url.password === '' && url.search === '' && url.hash === '' && !value.includes('#') && !value.includes('?')
	} catch {
		return false
	}
}

/** A set of credentials a store signs with; `expiresAt` (epoch ms) only for short-lived ones. */
export type StorageCredentials = AwsCredentials

/** The credentials a store signs its next request with. */
export type CredentialProvider = AwsCredentialSource

/** The credentials a connection names: its key pair as given, or the container endpoint's. */
export function credentialProvider(source: StorageCredentialSource, options: ContainerCredentialOptions = {}): CredentialProvider {
	if (source.kind === 'container') {
		return containerCredentials(source.relativeUri, options)
	}
	const fixed: StorageCredentials = { accessKeyId: source.accessKeyId, secretAccessKey: source.secretAccessKey }
	return { current: () => Promise.resolve(fixed) }
}
