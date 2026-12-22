// ── Why these variables are named `FABRIKA_ZEROPS_*` ───────────────────────────────────────────────
//
// They used to be `ZEROPS_*`, which reads better and is unusable. Zerops RESERVES that prefix for its
// own generated variables and refuses to store any custom one:
//
//   400 userDataZeropsPrefixForbidden
//   Custom env variables with 'ZEROPS_' prefix are forbidden.
//
// So the control plane could not be configured on the one platform whose name those variables carried —
// the env API rejects the write, and there is no other channel for a per-installation secret (ADR-0004
// forbids project-level env, and a committed `zerops.yaml` must not carry values). Verified live.
//
// `FABRIKA_ZEROPS_*` is the only name these carry (ADR-0024, ADR-0024). The Cloudflare composition and
// the local stack read the same code and are not subject to the platform's reservation, so one name
// works everywhere.

import type { ControlProvider } from '@fabrika/provider-contract'
import {
	createZeropsControlProvider,
	decodeZeropsNamespaceProxySource,
	isZeropsUploadDestination,
	ZEROPS_SOURCE_DESCRIPTOR_MAX_BYTES,
	type ZeropsNamespaceProxySource,
	type ZeropsNamespacePublicAccess,
	type ZeropsSourcePort,
	ZeropsSourceRateLimitedError,
} from '@fabrika/provider-zerops'
import type { BunProviderComposition, GitHubSourceSeams } from '../bun/runtime'
import type { Env } from '../env'
import { gitHubAppClientFactory, vaultGitHubCredentials } from '../github/connections/credentials'
import { createGitHubSource, SourceRateLimited } from '../github/source'
import type { CommitSource } from '../github/source/commit-files'
import { controlPublicOrigin } from '../iam'
import { ZEROPS_MAIL_REMEDY } from '../mail-transport'
import { OLDER_PROXY_READERS } from './older-proxies'

const required = (source: Record<string, string | undefined>, name: string): string => {
	const value = source[name]
	if (value === undefined || value.trim() === '') {
		throw new Error(`${name} is required by the Zerops provider`)
	}
	return value
}

export interface ZeropsNamespaceProcessConfig {
	readonly clientId: string
	readonly proxySource: ZeropsNamespaceProxySource
	readonly iamUrl: string
	readonly iamKey: string
	readonly installationProjectId?: string
	readonly installationPublicAccess?: ZeropsNamespacePublicAccess
}

/** Read the installation-specific namespace inputs without hiding any behind provider defaults. */
export const zeropsNamespaceProcessConfig = (
	source: Record<string, string | undefined>,
): ZeropsNamespaceProcessConfig => ({
	clientId: required(source, 'FABRIKA_ZEROPS_CLIENT_ID'),
	proxySource: readProxySource(required(source, 'FABRIKA_ZEROPS_PROXY_SOURCE_JSON')),
	iamUrl: required(source, 'FABRIKA_ZEROPS_PROXY_IAM_URL'),
	iamKey: required(source, 'FABRIKA_ZEROPS_PROXY_IAM_KEY'),
	// Optional: an installation gets it on its next `platform deploy`, and Control must still start before that.
	...((): { installationProjectId?: string } => {
		const installationProjectId = source['FABRIKA_ZEROPS_PLATFORM_PROJECT_ID']
		return installationProjectId === undefined || installationProjectId === '' ? {} : { installationProjectId }
	})(),
	...((): { installationPublicAccess?: ZeropsNamespacePublicAccess } => {
		const installationPublicAccess = publicAccessOf(controlPublicOrigin(source))
		return installationPublicAccess === undefined ? {} : { installationPublicAccess }
	})(),
})

/** How the installation is reached: `platform install` gives Control a generated `.zerops.app` host or the operator's own. */
function publicAccessOf(origin: string | undefined): ZeropsNamespacePublicAccess | undefined {
	if (origin === undefined) return undefined
	return ZEROPS_APP_SUBDOMAIN.test(new URL(origin).hostname) ? 'zerops-subdomain' : 'custom-domain'
}

function readProxySource(raw: string): ZeropsNamespaceProxySource {
	try {
		const value: unknown = JSON.parse(raw)
		return decodeZeropsNamespaceProxySource(value)
	} catch {
		throw new Error(
			'FABRIKA_ZEROPS_PROXY_SOURCE_JSON must contain a valid immutable proxy source; upgrade the installation configuration before starting Control',
		)
	}
}

/**
 * Control's in-process source: keys from the vault, the repository-root `zerops.yaml` as the descriptor. The provider's
 * port and a run's snapshot read share one archive reader. A rate limit leaves the port as the provider's own error,
 * which keeps a namespace mutation retryable.
 */
export function zeropsGitHubSources(env: Env, seams: GitHubSourceSeams = {}): { readonly port: ZeropsSourcePort; readonly commits: CommitSource } {
	const source = createGitHubSource({
		credentials: vaultGitHubCredentials(env, { createClient: gitHubAppClientFactory(seams.githubAppFetch) }),
		descriptor: { path: 'zerops.yaml', maxBytes: ZEROPS_SOURCE_DESCRIPTOR_MAX_BYTES },
		isUploadDestination: isZeropsUploadDestination,
		isSandboxUploadDestination: isZeropsSandboxFileDestination,
		...(seams.metadataFetch === undefined ? {} : { metadataFetch: seams.metadataFetch }),
		...(seams.downloadFetch === undefined ? {} : { downloadFetch: seams.downloadFetch }),
		...(seams.uploadFetch === undefined ? {} : { uploadFetch: seams.uploadFetch }),
	})
	return {
		port: {
			resolve: (input) => providerRateLimit(() => source.resolve(input)),
			upload: (input) => providerRateLimit(() => source.upload(input)),
		},
		commits: source.commits,
	}
}

const SANDBOX_FILE_PATH = /^\/api\/rest\/sandbox\/[a-z0-9]{1,32}\/file$/
const ZEROPS_APP_SUBDOMAIN = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+zerops\.app$/
const SANDBOX_FILE_QUERY = /^\?path=[^&#]+$/

/**
 * A dev sandbox's file endpoint on the sandbox host's public `.zerops.app` subdomain, the one place a source upload's bearer
 * may go: `https://<host>/api/rest/sandbox/<id>/file?path=<absolute path>`, written exactly as the URL parser would.
 */
export const isZeropsSandboxFileDestination = (value: string): boolean => {
	let url: URL
	try {
		url = new URL(value)
	} catch {
		return false
	}
	// The parser rewrites case, a default port, empty userinfo, dot segments and whitespace; any such form is refused.
	if (url.href !== value || value.includes('#')) return false
	const path = url.searchParams.get('path')
	return url.protocol === 'https:'
		&& ZEROPS_APP_SUBDOMAIN.test(url.hostname)
		&& url.username === ''
		&& url.password === ''
		&& url.port === ''
		&& SANDBOX_FILE_PATH.test(url.pathname)
		&& SANDBOX_FILE_QUERY.test(url.search)
		&& path !== null
		&& path.startsWith('/')
}

async function providerRateLimit<T>(operation: () => Promise<T>): Promise<T> {
	try {
		return await operation()
	} catch (error) {
		if (error instanceof SourceRateLimited) throw new ZeropsSourceRateLimitedError(error.message)
		throw error
	}
}

/** Compose the only provider available in the process installation. */
export function zeropsControlProvider(
	source: Record<string, string | undefined>,
	sourcePort: ZeropsSourcePort,
): ControlProvider {
	const namespaces = zeropsNamespaceProcessConfig(source)
	return createZeropsControlProvider({
		accessToken: required(source, 'FABRIKA_ZEROPS_ACCESS_TOKEN'),
		source: sourcePort,
		...((): { apiBaseUrl?: string } => {
			const apiBaseUrl = source['FABRIKA_ZEROPS_API_BASE_URL']
			return apiBaseUrl === undefined ? {} : { apiBaseUrl }
		})(),
		namespaces: { ...namespaces, olderProxies: OLDER_PROXY_READERS },
	})
}

/** The Zerops installation's provider, over the in-process GitHub source, for the Bun host. */
export const zeropsComposition: BunProviderComposition = {
	mailRemedy: ZEROPS_MAIL_REMEDY,
	compose: (env, source, seams) => {
		const github = zeropsGitHubSources(env, seams)
		return { provider: zeropsControlProvider(source, github.port), commits: github.commits }
	},
}
