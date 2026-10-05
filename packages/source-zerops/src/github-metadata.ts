import { ZEROPS_SOURCE_DESCRIPTOR_MAX_BYTES, type ZeropsSourceRepository } from '@fabrika/provider-zerops'
import { z } from 'zod'
import { cancelled, SourceFailure } from './failure'
import { safeRepositoryPath, SOURCE_DESCRIPTOR_PATH, SOURCE_MAX_TREE_ENTRIES } from './tar'

const GITHUB_COMMIT_MAX_RESPONSE_BYTES = 1024 * 1024
const GITHUB_TREE_MAX_RESPONSE_BYTES = 7 * 1024 * 1024
const DEFAULT_TIMEOUT_MS = 30_000
const MAX_TIMEOUT_MS = 120_000
const OBJECT_ID_PATTERN = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/
const GITHUB_ACCEPT = 'application/vnd.github+json'
const GITHUB_RAW_ACCEPT = 'application/vnd.github.raw+json'
const GITHUB_API_VERSION = '2022-11-28'
const GITHUB_USER_AGENT = 'fabrika-source-zerops'

const objectIdSchema = z.string().regex(OBJECT_ID_PATTERN)
const commitSchema = z.object({
	sha: objectIdSchema,
	// Ref resolution needs only the commit; platform archive admission separately requires its tree.
	commit: z.object({ tree: z.object({ sha: objectIdSchema }) }).optional().catch(undefined),
})
const treeResponseSchema = z.object({ sha: z.string(), truncated: z.literal(false), tree: z.array(z.unknown()) })
const treeEntrySchema = z.object({
	path: z.string(),
	sha: objectIdSchema,
	size: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
}).and(z.discriminatedUnion('type', [
	z.object({ type: z.literal('tree'), mode: z.literal('040000') }),
	z.object({ type: z.literal('blob'), mode: z.enum(['100644', '100755', '120000']) }),
]))

export type GitHubMetadataFetch = (
	input: string | URL | Request,
	init?: RequestInit,
) => Promise<Response>

export type GitHubMetadataStage = 'resolve' | 'archive'

export interface GitHubMetadataClientOptions {
	apiBaseUrl?: string
	fetch?: GitHubMetadataFetch
	timeoutMs?: number
}

export class GitHubMetadataClient {
	private readonly apiBaseUrl: string
	private readonly fetchImplementation: GitHubMetadataFetch
	private readonly timeoutMs: number

	constructor(options: GitHubMetadataClientOptions = {}) {
		this.apiBaseUrl = normalizedApiBaseUrl(
			options.apiBaseUrl ?? 'https://api.github.com',
		)
		this.fetchImplementation = options.fetch ?? fetch
		const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
		if (
			!Number.isSafeInteger(timeoutMs)
			|| timeoutMs <= 0
			|| timeoutMs > MAX_TIMEOUT_MS
		) {
			throw new Error('GitHub metadata timeout is invalid')
		}
		this.timeoutMs = timeoutMs
	}

	/** Resolve a branch, tag or sha to the one exact commit the whole run is then bound to. */
	async commit(
		repository: ZeropsSourceRepository,
		ref: string,
		token: string | undefined,
		signal: AbortSignal,
		stage: GitHubMetadataStage,
	): Promise<string> {
		return (await this.readCommit(repository, ref, token, signal, stage)).sha
	}

	/** Git trees retain gitlinks even when export attributes hide .gitmodules from the tarball. */
	async validatePlatformTree(repository: ZeropsSourceRepository, commitSha: string, signal: AbortSignal): Promise<void> {
		if (!OBJECT_ID_PATTERN.test(commitSha)) throw rejected('archive')
		const commit = await this.readCommit(repository, commitSha, undefined, signal, 'archive')
		if (commit.sha !== commitSha) throw new SourceFailure('commit_mismatch', 'archive', false, 409)
		if (commit.treeSha === undefined) throw rejected('archive')
		const parsed = await this.requestJson(
			`${prefix(repository)}/git/trees/${commit.treeSha}?recursive=1`,
			undefined,
			signal,
			'archive',
			GITHUB_TREE_MAX_RESPONSE_BYTES,
		)
		const result = treeResponseSchema.safeParse(parsed)
		if (!result.success || result.data.sha !== commit.treeSha) {
			throw rejected('archive')
		}
		const entries = result.data.tree
		if (entries.length > SOURCE_MAX_TREE_ENTRIES) throw new SourceFailure('archive_rejected', 'archive', false, 413)
		const paths = new Map<string, 'blob' | 'tree'>()
		for (const entry of entries) {
			const result = treeEntrySchema.safeParse(entry)
			if (!result.success) throw rejected('archive')
			const { path, type } = result.data
			if (!safeRepositoryPath(path) || paths.has(path)) throw rejected('archive')
			paths.set(path, type)
		}
		for (const path of paths.keys()) {
			const separator = path.lastIndexOf('/')
			if (separator !== -1 && paths.get(path.slice(0, separator)) !== 'tree') throw rejected('archive')
		}
	}

	private async readCommit(
		repository: ZeropsSourceRepository,
		ref: string,
		token: string | undefined,
		signal: AbortSignal,
		stage: GitHubMetadataStage,
	): Promise<{ sha: string; treeSha: string | undefined }> {
		const parsed = await this.requestJson(
			`${prefix(repository)}/commits/${encodeURIComponent(ref)}`,
			token,
			signal,
			stage,
			GITHUB_COMMIT_MAX_RESPONSE_BYTES,
		)
		const result = commitSchema.safeParse(parsed)
		if (!result.success) throw rejected(stage)
		return { sha: result.data.sha, treeSha: result.data.commit?.tree.sha }
	}

	private async requestJson(
		path: string,
		token: string | undefined,
		signal: AbortSignal,
		stage: GitHubMetadataStage,
		maximumBytes: number,
	): Promise<unknown> {
		const body = await this.request(
			path,
			GITHUB_ACCEPT,
			token,
			signal,
			stage,
			maximumBytes,
			() => new SourceFailure('archive_rejected', stage, false, 413),
		)
		try {
			return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body))
		} catch {
			throw rejected(stage)
		}
	}

	/** Read the repository-root descriptor at an exact commit, bounded, without any other repository content. */
	async descriptor(
		repository: ZeropsSourceRepository,
		commitSha: string,
		token: string | undefined,
		signal: AbortSignal,
		stage: GitHubMetadataStage,
	): Promise<Uint8Array> {
		return await this.request(
			`${prefix(repository)}/contents/${SOURCE_DESCRIPTOR_PATH}?ref=${encodeURIComponent(commitSha)}`,
			GITHUB_RAW_ACCEPT,
			token,
			signal,
			stage,
			ZEROPS_SOURCE_DESCRIPTOR_MAX_BYTES,
			() => new SourceFailure('archive_rejected', stage, false, 422),
			() => new SourceFailure('descriptor_missing', stage, false, 422),
		)
	}
	async file(repository: ZeropsSourceRepository, commitSha: string, path: string, token: string, signal: AbortSignal): Promise<string | null> {
		if (!OBJECT_ID_PATTERN.test(commitSha) || !safeRepositoryPath(path)) throw rejected('archive')
		try {
			const bytes = await this.request(
				`${prefix(repository)}/contents/${path.split('/').map(encodeURIComponent).join('/')}?ref=${commitSha}`,
				GITHUB_RAW_ACCEPT,
				token,
				signal,
				'archive',
				256 * 1024,
				() => new SourceFailure('archive_rejected', 'archive', false, 413),
				() => new SourceFailure('descriptor_missing', 'archive', false, 404),
			)
			return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
		} catch (error) {
			if (error instanceof SourceFailure && error.code === 'descriptor_missing') return null
			throw error
		}
	}

	private async request(
		path: string,
		accept: string,
		token: string | undefined,
		callerSignal: AbortSignal,
		stage: GitHubMetadataStage,
		maximumBytes: number,
		tooLarge: () => SourceFailure,
		notFound: () => SourceFailure = () => new SourceFailure('ref_not_found', stage, false, 404),
	): Promise<Uint8Array> {
		const timeout = AbortSignal.timeout(this.timeoutMs)
		const controller = linkedController(callerSignal, timeout)
		try {
			const headers = new Headers({
				accept,
				'user-agent': GITHUB_USER_AGENT,
				'x-github-api-version': GITHUB_API_VERSION,
			})
			if (token !== undefined) headers.set('authorization', `Bearer ${token}`)
			let response: Response
			try {
				response = await this.fetchImplementation(`${this.apiBaseUrl}${path}`, {
					headers,
					redirect: 'error',
					signal: controller.signal,
				})
			} catch {
				if (callerSignal.aborted) throw cancelled(stage)
				throw new SourceFailure(
					'internal',
					stage,
					true,
					timeout.aborted ? 504 : 502,
				)
			}
			if (callerSignal.aborted) throw cancelled(stage)
			if (timeout.aborted) {
				throw new SourceFailure('internal', stage, true, 504)
			}
			if (!response.ok) {
				await response.body?.cancel().catch(() => {})
				if (response.status === 404) throw notFound()
				throw new SourceFailure('internal', stage, response.status >= 500, 502)
			}
			return await readBounded(
				response,
				maximumBytes,
				controller,
				callerSignal,
				timeout,
				stage,
				tooLarge,
			)
		} finally {
			controller.abort()
		}
	}
}

function prefix(repository: ZeropsSourceRepository): string {
	return `/repos/${encodeURIComponent(repository.owner)}/${encodeURIComponent(repository.name)}`
}

async function readBounded(
	response: Response,
	maximumBytes: number,
	controller: AbortController,
	callerSignal: AbortSignal,
	timeout: AbortSignal,
	stage: GitHubMetadataStage,
	tooLarge: () => SourceFailure,
): Promise<Uint8Array> {
	const contentLength = response.headers.get('content-length')
	if (
		contentLength !== null
		&& /^\d+$/.test(contentLength)
		&& Number(contentLength) > maximumBytes
	) {
		controller.abort()
		throw tooLarge()
	}
	const reader = response.body?.getReader()
	if (reader === undefined) throw rejected(stage)
	const chunks: Uint8Array[] = []
	let total = 0
	try {
		while (true) {
			const result = await readNext(reader, callerSignal, timeout, stage)
			if (result.done) break
			total += result.value.byteLength
			if (total > maximumBytes) {
				controller.abort()
				throw tooLarge()
			}
			chunks.push(result.value)
		}
	} finally {
		reader.releaseLock()
	}
	if (callerSignal.aborted) throw cancelled(stage)
	if (timeout.aborted) throw new SourceFailure('internal', stage, true, 504)
	const bytes = new Uint8Array(total)
	let offset = 0
	for (const chunk of chunks) {
		bytes.set(chunk, offset)
		offset += chunk.byteLength
	}
	return bytes
}

async function readNext(
	reader: ReadableStreamDefaultReader<Uint8Array>,
	callerSignal: AbortSignal,
	timeout: AbortSignal,
	stage: GitHubMetadataStage,
) {
	try {
		return await reader.read()
	} catch {
		if (callerSignal.aborted) throw cancelled(stage)
		throw new SourceFailure('internal', stage, true, timeout.aborted ? 504 : 502)
	}
}

function normalizedApiBaseUrl(value: string): string {
	let url: URL
	try {
		url = new URL(value)
	} catch {
		throw new Error('GitHub metadata API URL is invalid')
	}
	if (
		(url.protocol !== 'https:'
			&& url.hostname !== '127.0.0.1'
			&& url.hostname !== 'localhost')
		|| url.username !== ''
		|| url.password !== ''
		|| url.search !== ''
		|| url.hash !== ''
	) {
		throw new Error('GitHub metadata API URL is invalid')
	}
	return url.href.replace(/\/$/, '')
}

function linkedController(...signals: AbortSignal[]): AbortController {
	const controller = new AbortController()
	for (const signal of signals) {
		if (signal.aborted) controller.abort()
		else {
			signal.addEventListener('abort', () => controller.abort(), {
				once: true,
				signal: controller.signal,
			})
		}
	}
	return controller
}

function rejected(stage: GitHubMetadataStage): SourceFailure {
	return new SourceFailure('archive_rejected', stage, false, 422)
}
