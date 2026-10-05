import { configurationError, GitHubRepositoryError, responseError } from './errors'
import {
	createRepositoryTreeReader,
	MAX_READ_METADATA_BYTES,
	MAX_READ_REQUESTS,
	MAX_WRITE_METADATA_REQUESTS,
	MAX_WRITE_VERIFICATION_REQUESTS,
	validateTraversalPath,
} from './repository-tree'
import type {
	GitHubBuilderRepositoryClient,
	GitHubCheckEvidence,
	GitHubCommit,
	GitHubCreateBranchInput,
	GitHubCreateCommitInput,
	GitHubCreatePullRequestInput,
	GitHubFileRead,
	GitHubMergePullRequestInput,
	GitHubMergeReconciliation,
	GitHubMutationBoundary,
	GitHubMutationDispatchGuard,
	GitHubPullRequest,
	GitHubPullRequestIdentity,
	GitHubReadRepositoryClient,
	GitHubRef,
	GitHubRequiredCheck,
	GitHubTextFile,
	GitHubTreeEntry,
	GitHubTreeListing,
	GitHubUpdateBranchInput,
} from './repository-types'
import {
	boundedArray,
	decodeBlobContent,
	decodeCommit,
	decodeName,
	decodePullRequest,
	decodeRef,
	decodeSha,
	MAX_BLOB_RESPONSE_BYTES,
	MAX_CHANGED_FILE_BYTES,
	MAX_CHANGED_FILES,
	MAX_FILE_BYTES,
	MAX_GIT_METADATA_RESPONSE_BYTES,
	MAX_READ_PATHS,
	validateAllowedPaths,
	validateBranch,
	validateFileContent,
	validateFilePath,
	validateNumber,
	validateSha,
	validateText,
} from './repository-validation'
import { createCancellation, GITHUB_ACCEPT, GITHUB_API_VERSION, readBoundedJson, type ResponseByteBudget } from './transport'
import type { GitHubAppFetch } from './types'
import { hasAsciiControl, objectField } from './validation'

interface RepositoryConfig {
	readonly owner: string
	readonly repository: string
	readonly repositoryId: number
	readonly token: string
	readonly expiresAt: number
	readonly now: () => number
	readonly apiBaseUrl: string
	readonly fetch: GitHubAppFetch
	readonly timeoutMs: number
	readonly allowedPaths: readonly string[]
}

const REPOSITORY_NOT_FOUND = Symbol('repository-not-found')

type GitHubTreeChange =
	& { readonly path: string; readonly mode: '100644'; readonly type: 'blob' }
	& (
		{ readonly content: string } | { readonly sha: null }
	)

/** Internal factory: only the App client's verified, restricted builder-token path calls this. */
export function createBuilderRepositoryClient(config: RepositoryConfig): GitHubBuilderRepositoryClient {
	return new RepositoryClient({ ...config, allowedPaths: validateAllowedPaths(config.allowedPaths) })
}

/** Expose only reads, including at runtime; the token never leaves the repository transport. */
export function createReadRepositoryClient(config: Omit<RepositoryConfig, 'allowedPaths'>): GitHubReadRepositoryClient {
	const client = new RepositoryClient({ ...config, allowedPaths: [] })
	return Object.freeze({
		readRef: client.readRef.bind(client),
		readCommit: client.readCommit.bind(client),
		readTree: client.readTree.bind(client),
		readFiles: client.readFiles.bind(client),
	})
}

class RepositoryClient implements GitHubBuilderRepositoryClient {
	readonly #config: RepositoryConfig

	constructor(config: RepositoryConfig) {
		this.#config = config
	}

	async readRef(branch: string, signal?: AbortSignal): Promise<GitHubRef | null> {
		validateBranch(branch)
		const body = await this.request(`/git/ref/heads/${encodeURIComponent(branch)}`, 'GET', undefined, signal, true)
		return body === REPOSITORY_NOT_FOUND ? null : decodeRef(body, branch)
	}

	async readCommit(sha: string, signal?: AbortSignal): Promise<GitHubCommit> {
		validateSha(sha)
		const commit = decodeCommit(await this.request(`/git/commits/${sha}`, 'GET', undefined, signal))
		if (commit.sha !== sha) throw responseError()
		return commit
	}

	async readTree(commitSha: string, directory = '', signal?: AbortSignal): Promise<GitHubTreeListing> {
		if (directory !== '') validateTraversalPath(directory)
		const { commit, readDirectory } = await this.readSnapshot(commitSha, signal)
		const tree = await readDirectory(directory)
		if (tree === null) throw new GitHubRepositoryError('rejected')
		const prefix = directory === '' ? '' : `${directory}/`
		const entries = [...tree.values()].map((entry) => ({ ...entry, path: `${prefix}${entry.path}` }))
		if (entries.length > MAX_READ_PATHS) throw new GitHubRepositoryError('rejected')
		entries.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0)
		return { commitSha: commit.sha, treeSha: commit.treeSha, directory, entries }
	}

	async readFiles(commitSha: string, paths: readonly string[], signal?: AbortSignal): Promise<GitHubFileRead> {
		paths = [...paths]
		if (paths.length === 0 || paths.length > MAX_READ_PATHS || new Set(paths).size !== paths.length) throw configurationError()
		for (const path of paths) validateTraversalPath(path)
		const { commit, readPath, readBlob } = await this.readSnapshot(commitSha, signal)
		const selected: { path: string; sha: string; size: number }[] = []
		const missingPaths: string[] = []
		let bytes = 0
		for (const path of paths) {
			const entry = await readPath(path)
			if (entry === undefined) {
				missingPaths.push(path)
				continue
			}
			if (entry.type !== 'blob' || entry.mode !== '100644' || entry.size > MAX_FILE_BYTES) throw new GitHubRepositoryError('rejected')
			bytes += entry.size
			if (bytes > MAX_CHANGED_FILE_BYTES) throw new GitHubRepositoryError('rejected')
			selected.push({ ...entry, path })
		}
		const files: GitHubTextFile[] = []
		for (const entry of selected) {
			const body = await readBlob(entry.sha)
			const content = decodeBlobContent(body, entry.sha, entry.size)
			if (await blobSha(content) !== entry.sha) throw responseError()
			files.push({ path: entry.path, blobSha: entry.sha, size: entry.size, content })
		}
		return { commitSha: commit.sha, treeSha: commit.treeSha, files, missingPaths }
	}

	private async readSnapshot(commitSha: string, signal?: AbortSignal, verifiedCommit?: GitHubCommit, purpose: 'read' | 'write' = 'read'): Promise<{
		commit: GitHubCommit
		readDirectory: (directory: string) => Promise<ReadonlyMap<string, GitHubTreeEntry> | null>
		readPath: (path: string) => Promise<GitHubTreeEntry | undefined>
		readBlob: (sha: string) => Promise<unknown>
		readCompare: (base: string) => Promise<unknown>
	}> {
		validateSha(commitSha)
		let remainingRequests = purpose === 'write' ? MAX_WRITE_VERIFICATION_REQUESTS : MAX_READ_REQUESTS
		let remainingMetadataRequests = purpose === 'write' ? MAX_WRITE_METADATA_REQUESTS : MAX_READ_REQUESTS
		const metadataBudget: ResponseByteBudget = { remainingBytes: MAX_READ_METADATA_BYTES }
		const request = (path: string, maxBytes: number, metadata: boolean): Promise<unknown> => {
			if (remainingRequests === 0 || (metadata && (remainingMetadataRequests === 0 || metadataBudget.remainingBytes <= 0))) {
				throw new GitHubRepositoryError('rejected')
			}
			remainingRequests--
			if (metadata) remainingMetadataRequests--
			return this.request(path, 'GET', undefined, signal, false, maxBytes, undefined, metadata ? metadataBudget : undefined)
		}
		const commit = verifiedCommit ?? decodeCommit(await request(`/git/commits/${commitSha}`, 64 * 1024, true))
		if (verifiedCommit !== undefined) {
			// Charge the prior commit read conservatively, including its full response allowance.
			remainingRequests--
			remainingMetadataRequests--
			metadataBudget.remainingBytes -= 64 * 1024
		}
		if (commit.sha !== commitSha) throw responseError()
		const { readDirectory, readPath } = createRepositoryTreeReader(
			commit.treeSha,
			sha => request(`/git/trees/${sha}`, MAX_GIT_METADATA_RESPONSE_BYTES, true),
		)
		return {
			commit,
			readDirectory,
			readPath,
			readBlob: (sha) => request(`/git/blobs/${sha}`, MAX_BLOB_RESPONSE_BYTES, false),
			readCompare: (base) => request(`/compare/${base}...${commitSha}?per_page=100`, MAX_GIT_METADATA_RESPONSE_BYTES, true),
		}
	}

	async createCommit(input: GitHubCreateCommitInput): Promise<GitHubCommit> {
		input = { ...input, author: { ...input.author }, files: input.files.map((file) => ({ ...file })) }
		validateSha(input.parentSha)
		validateText(input.message, 16_384)
		validateText(input.author.name, 200)
		validateText(input.author.email, 254)
		if (hasAsciiControl(input.author.name) || !/^[^\s<>@]+@[^\s<>@]+$/.test(input.author.email)) throw configurationError()
		if (
			!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(input.author.date) || !Number.isFinite(Date.parse(input.author.date))
			|| new Date(input.author.date).toISOString().replace('.000Z', 'Z') !== input.author.date
		) throw configurationError()
		if (input.files.length === 0 || input.files.length > MAX_CHANGED_FILES) throw configurationError()
		const paths = new Set<string>()
		let bytes = 0
		const files = input.files.map((file): GitHubTreeChange => {
			validateFilePath(file.path)
			validateTraversalPath(file.path)
			if (!this.#config.allowedPaths.includes(file.path) || paths.has(file.path)) throw configurationError()
			paths.add(file.path)
			if (file.content === null) return { path: file.path, mode: '100644', type: 'blob', sha: null }
			validateFileContent(file.content)
			bytes += new TextEncoder().encode(file.content).byteLength
			if (bytes > MAX_CHANGED_FILE_BYTES) throw configurationError()
			return { path: file.path, content: file.content, mode: '100644', type: 'blob' }
		})
		if (files.some((file) => files.some((other) => other.path.startsWith(`${file.path}/`)))) throw configurationError()
		const parent = await this.readCommit(input.parentSha, input.signal)
		// Reserve the parent read and both mutations at their full response allowances.
		let remainingTreeRequests = MAX_WRITE_METADATA_REQUESTS - 3
		const metadataBudget: ResponseByteBudget = { remainingBytes: MAX_READ_METADATA_BYTES - MAX_GIT_METADATA_RESPONSE_BYTES - 2 * 64 * 1024 }
		const treeSha = await this.mutate(
			'/git/trees',
			'POST',
			{ base_tree: parent.treeSha, tree: files },
			input.signal,
			async (body) => {
				if (objectField(body, 'truncated') !== false) throw responseError()
				const sha = decodeSha(objectField(body, 'sha'))
				const tree = createRepositoryTreeReader(sha, async treeSha => {
					if (remainingTreeRequests === 0 || metadataBudget.remainingBytes <= 0) throw responseError()
					remainingTreeRequests--
					return this.request(`/git/trees/${treeSha}`, 'GET', undefined, input.signal, false, MAX_GIT_METADATA_RESPONSE_BYTES, undefined, metadataBudget)
				})
				for (const file of files) {
					const entry = await tree.readPath(file.path).catch(() => {
						// The tree already exists; failed verification must retain an unknown mutation outcome.
						throw responseError()
					})
					if ('sha' in file) {
						if (entry !== undefined) throw responseError()
						continue
					}
					if (
						entry?.type !== 'blob' || entry.mode !== file.mode || entry.size !== new TextEncoder().encode(file.content).byteLength
						|| entry.sha !== await blobSha(file.content)
					) throw responseError()
				}
				return sha
			},
			input.mutationBoundary,
			MAX_GIT_METADATA_RESPONSE_BYTES,
		)
		return this.mutate(
			'/git/commits',
			'POST',
			{
				message: input.message,
				tree: treeSha,
				parents: [parent.sha],
				author: { ...input.author },
				committer: { ...input.author },
			},
			input.signal,
			(body) => {
				const commit = decodeCommit(body)
				if (
					commit.treeSha !== treeSha || commit.parents.length !== 1 || commit.parents[0] !== parent.sha || commit.message !== input.message
				) throw responseError()
				for (const key of ['author', 'committer']) {
					const person = objectField(body, key)
					if (
						objectField(person, 'name') !== input.author.name || objectField(person, 'email') !== input.author.email
						|| objectField(person, 'date') !== input.author.date
					) {
						throw responseError()
					}
				}
				return commit
			},
			input.mutationBoundary,
		)
	}

	async createBranch(input: GitHubCreateBranchInput): Promise<GitHubRef> {
		input = { ...input }
		validateBranch(input.branch)
		validateBranch(input.baseBranch)
		validateSha(input.expectedBaseSha)
		validateSha(input.commitSha)
		if (input.branch === input.baseBranch) throw configurationError()
		if (input.commitSha !== input.expectedBaseSha) await this.requireParent(input.commitSha, input.expectedBaseSha, input.signal)
		const existing = await this.readRef(input.branch, input.signal)
		if (existing !== null) {
			if (existing.sha !== input.commitSha) throw new GitHubRepositoryError('stale')
			return existing
		}
		await this.requireRef(input.baseBranch, input.expectedBaseSha, input.signal)
		return this.mutate('/git/refs', 'POST', { ref: `refs/heads/${input.branch}`, sha: input.commitSha }, input.signal, (body) => {
			return this.matchRef(body, input.branch, input.commitSha)
		}, input.mutationBoundary)
	}

	async updateBranch(input: GitHubUpdateBranchInput): Promise<GitHubRef> {
		input = { ...input }
		validateBranch(input.branch)
		validateSha(input.expectedHeadSha)
		validateSha(input.commitSha)
		await this.requireParent(input.commitSha, input.expectedHeadSha, input.signal)
		const current = await this.readRef(input.branch, input.signal)
		if (current?.sha === input.commitSha) return current
		if (current?.sha !== input.expectedHeadSha) throw new GitHubRepositoryError('stale')
		return this.mutate(`/git/refs/heads/${encodeURIComponent(input.branch)}`, 'PATCH', { sha: input.commitSha, force: false }, input.signal, (body) => {
			return this.matchRef(body, input.branch, input.commitSha)
		}, input.mutationBoundary)
	}

	async readPullRequest(number: number, signal?: AbortSignal): Promise<GitHubPullRequest> {
		validateNumber(number)
		const pr = this.decodePr(await this.request(`/pulls/${number}`, 'GET', undefined, signal))
		if (pr.number !== number) throw responseError()
		return pr
	}

	async reconcilePullRequest(input: GitHubPullRequestIdentity): Promise<GitHubPullRequest | null> {
		input = { ...input }
		this.validatePrIdentity(input)
		const query = new URLSearchParams({ state: 'all', head: `${this.#config.owner}:${input.headBranch}`, base: input.baseBranch, per_page: '100' })
		const bodies = boundedArray(await this.request(`/pulls?${query}`, 'GET', undefined, input.signal))
		if (bodies.length === 100) throw responseError()
		const prs = bodies.map((body) => this.decodePr(body))
		if (prs.some((pr) => pr.head.branch !== input.headBranch || pr.base.branch !== input.baseBranch) || prs.length > 1) throw responseError()
		const found = prs[0]
		if (found === undefined) return null
		const pr = await this.readPullRequest(found.number, input.signal)
		this.requirePrIdentity(pr, input)
		return pr
	}

	async createPullRequest(input: GitHubCreatePullRequestInput): Promise<GitHubPullRequest> {
		input = { ...input }
		this.validatePrIdentity(input)
		validateSha(input.expectedBaseSha)
		validateText(input.title, 256)
		validateText(input.body, 16_384, true)
		const existing = await this.reconcilePullRequest(input)
		if (existing !== null) return existing
		await this.requireRef(input.headBranch, input.expectedHeadSha, input.signal)
		await this.requireRef(input.baseBranch, input.expectedBaseSha, input.signal)
		return this.mutate(
			'/pulls',
			'POST',
			{ title: input.title, body: input.body, head: input.headBranch, base: input.baseBranch },
			input.signal,
			(body) => {
				const pr = this.decodePr(body)
				this.requirePrIdentity(pr, input)
				if (pr.base.sha !== input.expectedBaseSha || pr.state !== 'open' || pr.merged || pr.draft) throw responseError()
				return pr
			},
			input.mutationBoundary,
		)
	}

	async readCheckEvidence(sha: string, signal?: AbortSignal): Promise<GitHubCheckEvidence> {
		validateSha(sha)
		const checks: GitHubCheckEvidence['checks'][number][] = []
		const statuses: GitHubCheckEvidence['statuses'][number][] = []
		for (const kind of ['checks', 'statuses']) {
			let total: number | undefined
			let received = 0
			for (let page = 1; page <= 5; page++) {
				const path = kind === 'checks'
					? `/commits/${sha}/check-runs?filter=latest&per_page=100&page=${page}`
					: `/commits/${sha}/status?per_page=100&page=${page}`
				const body = await this.request(path, 'GET', undefined, signal)
				const count = objectField(body, 'total_count')
				if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0 || count > 500 || (total !== undefined && total !== count)) {
					throw responseError()
				}
				total = count
				const entries = boundedArray(objectField(body, kind === 'checks' ? 'check_runs' : 'statuses'))
				if (kind === 'statuses' && objectField(body, 'sha') !== sha) throw responseError()
				for (const entry of entries) {
					if (kind === 'checks') {
						if (objectField(entry, 'head_sha') !== sha) throw responseError()
						const status = objectField(entry, 'status')
						const conclusion = objectField(entry, 'conclusion')
						const appId = objectField(objectField(entry, 'app'), 'id')
						if (
							(status !== 'queued' && status !== 'in_progress' && status !== 'completed' && status !== 'waiting' && status !== 'requested'
								&& status !== 'pending')
							|| typeof appId !== 'number' || !Number.isSafeInteger(appId) || appId <= 0
							|| (conclusion !== null
								&& (typeof conclusion !== 'string'
									|| !['success', 'failure', 'neutral', 'cancelled', 'skipped', 'timed_out', 'action_required', 'stale', 'startup_failure'].includes(
										conclusion,
									)))
							|| (status !== 'completed' && conclusion !== null)
						) throw responseError()
						checks.push({ name: decodeName(objectField(entry, 'name')), appId, status, conclusion })
					} else {
						const state = objectField(entry, 'state')
						if (state !== 'pending' && state !== 'success' && state !== 'failure' && state !== 'error') throw responseError()
						statuses.push({ context: decodeName(objectField(entry, 'context')), state })
					}
				}
				received += entries.length
				if (received === total) break
				if (received > total || entries.length !== 100 || page === 5) throw responseError()
			}
		}
		return { sha, checks, statuses }
	}

	async mergePullRequest(input: GitHubMergePullRequestInput): Promise<GitHubPullRequest> {
		input = { ...input, requiredChecks: input.requiredChecks.map((check) => ({ ...check })) }
		validateNumber(input.number)
		validateSha(input.expectedHeadSha)
		validateSha(input.expectedBaseSha)
		if (!['merge', 'squash', 'rebase'].includes(input.method)) throw configurationError()
		this.validateRequiredChecks(input.requiredChecks)
		const pr = await this.readPullRequest(input.number, input.signal)
		if (pr.head.sha !== input.expectedHeadSha) throw new GitHubRepositoryError('stale')
		if (pr.merged) return pr
		if (pr.base.sha !== input.expectedBaseSha) throw new GitHubRepositoryError('stale')
		if (pr.state !== 'open' || pr.draft) throw new GitHubRepositoryError('rejected')
		const evidence = await this.readCheckEvidence(input.expectedHeadSha, input.signal)
		this.requireChecks(evidence, input.requiredChecks)
		await this.requireAllowedDiff(input.expectedBaseSha, input.expectedHeadSha, input.signal)
		await this.requireRef(pr.head.branch, input.expectedHeadSha, input.signal)
		await this.requireRef(pr.base.branch, input.expectedBaseSha, input.signal)
		const mergeSha = await this.mutate(
			`/pulls/${input.number}/merge`,
			'PUT',
			{ sha: input.expectedHeadSha, merge_method: input.method },
			input.signal,
			(body) => {
				if (objectField(body, 'merged') === false) throw new GitHubRepositoryError('rejected')
				if (objectField(body, 'merged') !== true) throw responseError()
				return decodeSha(objectField(body, 'sha'))
			},
			input.mutationBoundary,
		)
		try {
			const result = await this.reconcileMerge(input.number, input.expectedHeadSha, input.signal)
			if (result.outcome !== 'merged' || result.pullRequest.mergeCommitSha !== mergeSha) throw responseError()
			return result.pullRequest
		} catch {
			throw new GitHubRepositoryError('outcome_unknown')
		}
	}

	async reconcileMerge(number: number, expectedHeadSha: string, signal?: AbortSignal): Promise<GitHubMergeReconciliation> {
		validateSha(expectedHeadSha)
		const pr = await this.readPullRequest(number, signal)
		if (pr.head.sha !== expectedHeadSha) return { outcome: 'stale', pullRequest: pr }
		if (pr.merged) {
			if (pr.mergeCommitSha === null) throw responseError()
			return { outcome: 'merged', pullRequest: pr }
		}
		return { outcome: pr.state, pullRequest: pr }
	}

	private async requireParent(sha: string, expectedParent: string, signal?: AbortSignal): Promise<void> {
		const commit = await this.readCommit(sha, signal)
		if (commit.parents.length !== 1 || commit.parents[0] !== expectedParent) throw new GitHubRepositoryError('stale')
		await this.requireAllowedDiff(expectedParent, sha, signal, commit)
	}

	private async requireAllowedDiff(base: string, head: string, signal?: AbortSignal, verifiedCommit?: GitHubCommit): Promise<void> {
		const snapshot = await this.readSnapshot(head, signal, verifiedCommit, 'write')
		const body = await snapshot.readCompare(base)
		const commits = boundedArray(objectField(body, 'commits'))
		const files = boundedArray(objectField(body, 'files'), MAX_CHANGED_FILES)
		const status = objectField(body, 'status')
		const total = objectField(body, 'total_commits')
		if (
			objectField(objectField(body, 'base_commit'), 'sha') !== base || (status !== 'ahead' && status !== 'diverged')
			|| commits.length === 0 || total !== commits.length || objectField(commits[commits.length - 1], 'sha') !== head
			|| files.length === 0
		) throw responseError()
		const paths = new Set<string>()
		const changedFiles = files.map((file) => {
			const path = objectField(file, 'filename')
			const fileStatus = objectField(file, 'status')
			if (
				typeof path !== 'string' || !this.#config.allowedPaths.includes(path) || paths.has(path)
				|| (fileStatus !== 'added' && fileStatus !== 'modified' && fileStatus !== 'removed' && fileStatus !== 'renamed')
			) {
				throw new GitHubRepositoryError('rejected')
			}
			validateFilePath(path)
			const sha = decodeSha(objectField(file, 'sha'))
			paths.add(path)
			let previousPath: string | undefined
			if (fileStatus === 'renamed') {
				const previous = objectField(file, 'previous_filename')
				if (typeof previous !== 'string' || !this.#config.allowedPaths.includes(previous) || paths.has(previous)) {
					throw new GitHubRepositoryError('rejected')
				}
				validateFilePath(previous)
				paths.add(previous)
				previousPath = previous
			}
			return { path, status: fileStatus, sha, previousPath }
		})
		for (const commit of commits) decodeSha(objectField(commit, 'sha'))
		const treeSha = decodeSha(objectField(objectField(objectField(commits[commits.length - 1], 'commit'), 'tree'), 'sha'))
		if (snapshot.commit.treeSha !== treeSha) throw responseError()
		let totalBytes = 0
		const changedBlobs = new Map<string, number>()
		for (const file of changedFiles) {
			if (file.previousPath !== undefined && await snapshot.readPath(file.previousPath) !== undefined) throw new GitHubRepositoryError('rejected')
			const entry = await snapshot.readPath(file.path)
			if (file.status === 'removed') {
				if (entry !== undefined) throw new GitHubRepositoryError('rejected')
				continue
			}
			if (
				entry?.type !== 'blob' || entry.mode !== '100644' || entry.sha !== file.sha
			) throw new GitHubRepositoryError('rejected')
			const size = entry.size
			if (size > MAX_FILE_BYTES) throw new GitHubRepositoryError('rejected')
			totalBytes += size
			if (totalBytes > MAX_CHANGED_FILE_BYTES) throw new GitHubRepositoryError('rejected')
			if (changedBlobs.has(file.sha) && changedBlobs.get(file.sha) !== size) throw responseError()
			changedBlobs.set(file.sha, size)
		}
		for (const [sha, size] of changedBlobs) {
			const body = await snapshot.readBlob(sha)
			const content = decodeBlobContent(body, sha, size)
			if (await blobSha(content) !== sha) throw responseError()
		}
	}

	private async requireRef(branch: string, expected: string, signal?: AbortSignal): Promise<void> {
		if ((await this.readRef(branch, signal))?.sha !== expected) throw new GitHubRepositoryError('stale')
	}

	private matchRef(body: unknown, branch: string, sha: string): GitHubRef {
		const ref = decodeRef(body, branch)
		if (ref.sha !== sha) throw responseError()
		return ref
	}

	private decodePr(body: unknown): GitHubPullRequest {
		return decodePullRequest(body, this.#config.owner, this.#config.repository, this.#config.repositoryId)
	}

	private validatePrIdentity(input: GitHubPullRequestIdentity): void {
		validateBranch(input.headBranch)
		validateBranch(input.baseBranch)
		validateSha(input.expectedHeadSha)
		if (input.headBranch === input.baseBranch) throw configurationError()
	}

	private requirePrIdentity(pr: GitHubPullRequest, input: GitHubPullRequestIdentity): void {
		if (pr.head.branch !== input.headBranch || pr.base.branch !== input.baseBranch || pr.head.sha !== input.expectedHeadSha) {
			throw new GitHubRepositoryError('stale')
		}
	}

	private validateRequiredChecks(required: readonly GitHubRequiredCheck[]): void {
		if (required.length > 100) throw configurationError()
		const keys = new Set<string>()
		for (const check of required) {
			if (check.kind !== 'check-run' && check.kind !== 'status') throw configurationError()
			const name = check.kind === 'check-run' ? check.name : check.context
			validateText(name, 200)
			if (hasAsciiControl(name)) throw configurationError()
			if (check.kind === 'check-run') validateNumber(check.appId)
			const key = JSON.stringify(check.kind === 'check-run' ? [check.kind, check.name, check.appId] : [check.kind, check.context])
			if (keys.has(key)) throw configurationError()
			keys.add(key)
		}
	}

	private requireChecks(evidence: GitHubCheckEvidence, required: readonly GitHubRequiredCheck[]): void {
		for (const check of required) {
			if (check.kind === 'check-run') {
				const matching = evidence.checks.filter((entry) => entry.name === check.name && entry.appId === check.appId)
				if (matching.length !== 1 || matching[0]?.status !== 'completed' || matching[0]?.conclusion !== 'success') {
					throw new GitHubRepositoryError('checks_not_passed')
				}
			} else {
				const matching = evidence.statuses.filter((entry) => entry.context === check.context)
				if (matching.length !== 1 || matching[0]?.state !== 'success') throw new GitHubRepositoryError('checks_not_passed')
			}
		}
	}

	private async mutate<T>(
		path: string,
		method: 'POST' | 'PATCH' | 'PUT',
		body: unknown,
		signal: AbortSignal | undefined,
		decode: (body: unknown) => T | Promise<T>,
		mutationBoundary?: GitHubMutationBoundary,
		maxResponseBytes?: number,
	): Promise<T> {
		const response = await this.request(path, method, body, signal, false, maxResponseBytes, mutationBoundary)
		try {
			return await decode(response)
		} catch (error) {
			if (error instanceof GitHubRepositoryError && error.code === 'rejected') throw error
			throw new GitHubRepositoryError('outcome_unknown')
		}
	}

	private async request(
		path: string,
		method: 'GET' | 'POST' | 'PATCH' | 'PUT',
		body: unknown,
		callerSignal?: AbortSignal,
		allowNotFound = false,
		maxResponseBytes?: number,
		mutationBoundary?: GitHubMutationBoundary,
		responseBudget?: ResponseByteBudget,
	): Promise<unknown> {
		const cancellation = createCancellation(callerSignal, this.#config.timeoutMs)
		let dispatched = false
		try {
			cancellation.throwIfCancelled()
			if (this.#config.expiresAt <= this.#config.now()) throw new GitHubRepositoryError('rejected')
			const headers = new Headers({
				authorization: `Bearer ${this.#config.token}`,
				accept: GITHUB_ACCEPT,
				'x-github-api-version': GITHUB_API_VERSION,
				'user-agent': 'vozka',
			})
			if (body !== undefined) headers.set('content-type', 'application/json')
			const fetch = this.#config.fetch
			const url = `${this.#config.apiBaseUrl}/repos/${this.#config.owner}/${this.#config.repository}${path}`
			const init: RequestInit = {
				method,
				headers,
				...(body === undefined ? {} : { body: JSON.stringify(body) }),
				redirect: 'error',
				signal: cancellation.signal,
			}
			cancellation.throwIfCancelled()
			if (this.#config.expiresAt <= this.#config.now()) throw new GitHubRepositoryError('rejected')
			if (method !== 'GET' && mutationBoundary !== undefined) {
				let guard: GitHubMutationDispatchGuard
				try {
					guard = await mutationBoundary.prepare()
				} catch {
					throw new GitHubRepositoryError('rejected')
				}
				cancellation.throwIfCancelled()
				if (this.#config.expiresAt <= this.#config.now()) throw new GitHubRepositoryError('rejected')
				try {
					guard.beforeDispatch()
				} catch {
					throw new GitHubRepositoryError('rejected')
				}
			}
			dispatched = true
			const response = await fetch(url, init)
			cancellation.throwIfCancelled()
			if (allowNotFound && response.status === 404) {
				void response.body?.cancel().catch(() => {})
				return REPOSITORY_NOT_FOUND
			}
			if (!response.ok) {
				void response.body?.cancel().catch(() => {})
				throw new GitHubRepositoryError(
					method !== 'GET' && (response.status >= 500 || response.status === 408) ? 'outcome_unknown' : 'rejected',
					response.status,
				)
			}
			return await readBoundedJson(response, cancellation, maxResponseBytes, responseBudget)
		} catch (error) {
			if (error instanceof GitHubRepositoryError) throw error
			if (dispatched && method !== 'GET') throw new GitHubRepositoryError('outcome_unknown')
			cancellation.throwIfCancelled()
			throw new GitHubRepositoryError('invalid_response')
		} finally {
			cancellation.dispose()
		}
	}
}

async function blobSha(content: string): Promise<string> {
	const bytes = new TextEncoder().encode(content)
	const prefix = new TextEncoder().encode(`blob ${bytes.byteLength}\0`)
	const input = new Uint8Array(prefix.byteLength + bytes.byteLength)
	input.set(prefix)
	input.set(bytes, prefix.byteLength)
	const hash = new Uint8Array(await crypto.subtle.digest('SHA-1', input))
	return Array.from(hash, (byte) => byte.toString(16).padStart(2, '0')).join('')
}
