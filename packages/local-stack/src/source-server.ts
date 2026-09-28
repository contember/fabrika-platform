/**
 * The local stack's composition root for the source service. It assembles the production runtime —
 * `createSourceRuntime`, the same credentials, the same fixed GitHub and Zerops upload origins — and
 * changes only the transport underneath: `api.github.com` and `codeload.github.com` reach the GitHub
 * double, and the Zerops upload host reaches the Zerops emulator. This is not an operator setting;
 * production composes source through `source-zerops/src/server.ts`, which has no way to name another
 * origin (ADR-0029).
 */
import {
	createSourceRuntime,
	serveSourceRuntime,
	type SourceRuntime,
	type SourceRuntimeOptions,
	type SourceUploadFetch,
} from '@fabrika/source-zerops'
import { GITHUB_API_ORIGIN, GITHUB_CODELOAD_ORIGIN, GITHUB_DOUBLE_CODELOAD_PREFIX } from './github-double/double'
import { ZEROPS_UPLOAD_ORIGIN, ZEROPS_UPLOAD_PATH } from './zerops-emulator'

const LOCAL_ORIGINS: LocalSourceOrigins = {
	githubDouble: 'http://github-double:3000',
	zeropsEmulator: 'http://zerops-emulator:3000',
}

export interface LocalSourceOrigins {
	readonly githubDouble: string
	readonly zeropsEmulator: string
}

export type GitHubDoubleFetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>

/** Map GitHub's two origins onto the double and refuse any other destination. */
export function githubDoubleTransport(doubleOrigin: string, transport: GitHubDoubleFetch = fetch): GitHubDoubleFetch {
	const prefixes = new Map([[GITHUB_API_ORIGIN, ''], [GITHUB_CODELOAD_ORIGIN, GITHUB_DOUBLE_CODELOAD_PREFIX]])
	return (input, init) => {
		const url = new URL(input instanceof Request ? input.url : input)
		const prefix = prefixes.get(url.origin)
		if (prefix === undefined) return Promise.reject(new Error('the local source reaches only the GitHub double'))
		const routed = new URL(`${prefix}${url.pathname}${url.search}`, doubleOrigin)
		return input instanceof Request ? transport(new Request(routed, input), init) : transport(routed, init)
	}
}

/** Map the Zerops upload endpoint onto the emulator and refuse any other destination. */
export function zeropsUploadTransport(emulatorOrigin: string, transport: SourceUploadFetch = fetch): SourceUploadFetch {
	return (input, init) => {
		const url = new URL(input instanceof Request ? input.url : input)
		if (url.origin !== ZEROPS_UPLOAD_ORIGIN || url.pathname !== ZEROPS_UPLOAD_PATH) {
			return Promise.reject(new Error('the local source uploads only to the Zerops emulator'))
		}
		const routed = new URL(`${url.pathname}${url.search}`, emulatorOrigin)
		return input instanceof Request ? transport(new Request(routed, input), init) : transport(routed, init)
	}
}

export type LocalSourceRuntimeOptions = Omit<
	SourceRuntimeOptions,
	'githubFetch' | 'metadataFetch' | 'downloadFetch' | 'uploadFetch' | 'createGitHubClient' | 'repository'
>

export function createLocalSourceRuntime(origins: LocalSourceOrigins, options: LocalSourceRuntimeOptions = {}): Promise<SourceRuntime> {
	const github = githubDoubleTransport(origins.githubDouble)
	return createSourceRuntime({
		...options,
		githubFetch: github,
		metadataFetch: github,
		downloadFetch: github,
		uploadFetch: zeropsUploadTransport(origins.zeropsEmulator),
	})
}

if (import.meta.main) {
	createLocalSourceRuntime(LOCAL_ORIGINS).then(serveSourceRuntime).catch(() => {
		console.error('fabrika local source failed to start')
		process.exit(1)
	})
}
