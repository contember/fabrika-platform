import {
	assertGitWorkspaceTree,
	parseGitWorkspace,
	parseGitWorkspaceBinding,
	parseGitWorkspaceFiles,
	parseGitWorkspaceOperation,
	parseGitWorkspacePath,
	parseGitWorkspaceReadPath,
	parseGitWorkspaceSourceBindingRequest,
	parseGitWorkspaceSourceRequest,
} from '@fabrika/control-contract'
import type {
	GitWorkspaceBindingDto,
	GitWorkspaceDto,
	GitWorkspaceFileEditDto,
	GitWorkspaceFilesDto,
	GitWorkspaceOperationDto,
	GitWorkspaceResultDto,
	GitWorkspaceSourceAuthorityDto,
	GitWorkspaceSourceBindingRequest,
	GitWorkspaceSourcePort,
	GitWorkspaceSourceRequest,
	GitWorkspaceTreeDto,
} from '@fabrika/control-contract'
import type { GitHubBuilderRepositoryClient, GitHubMutationBoundary, GitHubReadRepositoryClient } from '@fabrika/github-app'
import type { SourceRepositoryClientFactory } from './kernel-repository'
import { mutationObject, mutationSha, mutationText } from './mutation-codecs'
import { inspectSourceBuilderBinding, parseSourceBuilderBindings, resolveSourceWorkspaceBinding } from './mutation-config'
import type { SourceBindingResolver, SourceBuilderBinding } from './mutation-config'
import { sourceMutationDigest, SourceMutationError } from './mutation-store'
import type { SourceMutationRecord, SourceMutationStore } from './mutation-store'

type Mutation = GitWorkspaceSourceRequest<'create' | 'edit' | 'pull-request'>
interface Intent {
	readonly input: Mutation
	readonly binding: SourceBuilderBinding
	readonly authorDate: string
	readonly baseSha: string
}

export interface SourceGitWorkspacesOptions {
	readonly repositoryClient: SourceRepositoryClientFactory
	readonly readRepositoryClient: (binding: SourceBuilderBinding, signal: AbortSignal) => Promise<GitHubReadRepositoryClient>
	readonly store: SourceMutationStore
	readonly bindingResolver: SourceBindingResolver
	readonly now?: () => number
}

/** Private Control authority enters here only after RPC authentication. */
export class SourceGitWorkspaces implements GitWorkspaceSourcePort {
	constructor(private readonly options: SourceGitWorkspacesOptions) {}

	async get(raw: GitWorkspaceSourceRequest<'get'>): Promise<GitWorkspaceDto> {
		const input = parseGitWorkspaceSourceRequest(raw)
		if (input.operation.kind !== 'get') throw new SourceMutationError('forbidden')
		const binding = this.authorize(input.authority)
		const { anchor, metadata } = await this.workspace(input.authority)
		const signal = AbortSignal.timeout(120_000)
		const client = await this.options.readRepositoryClient(binding, signal)
		const head = await client.readRef(binding.ref.slice(11), signal)
		if (head === null) throw new SourceMutationError('forbidden')
		await this.lineage(client, binding, anchor, head.sha, signal)
		return parseGitWorkspace({ ...metadata, headSha: head.sha })
	}

	async inspectBinding(raw: GitWorkspaceSourceBindingRequest): Promise<GitWorkspaceBindingDto> {
		const input = parseGitWorkspaceSourceBindingRequest(raw)
		const binding = inspectSourceBuilderBinding(this.options.bindingResolver, input.source, input.registration)
		const signal = AbortSignal.timeout(120_000)
		const client = await this.options.readRepositoryClient(binding, signal)
		const base = await client.readRef(binding.baseRef.slice(11), signal)
		if (base === null) throw new SourceMutationError('refused')
		return parseGitWorkspaceBinding({
			bindingId: input.bindingId,
			repository: { owner: binding.owner, name: binding.repository },
			baseRef: binding.baseRef,
			baseSha: base.sha,
			appId: binding.appId,
			env: binding.env,
			previewOrigin: null,
		})
	}

	async listFiles(raw: GitWorkspaceSourceRequest<'list-files'>): Promise<GitWorkspaceTreeDto> {
		const input = parseGitWorkspaceSourceRequest(raw)
		if (input.operation.kind !== 'list-files') throw new SourceMutationError('forbidden')
		const binding = this.authorize(input.authority)
		const { anchor } = await this.workspace(input.authority)
		const signal = AbortSignal.timeout(120_000)
		const client = await this.options.readRepositoryClient(binding, signal)
		await this.lineage(client, binding, anchor, input.operation.request.commitSha, signal)
		const directory = input.operation.request.directory
		if (directory !== undefined && !this.readable(binding, directory, true)) throw new SourceMutationError('forbidden')
		const listing = await client.readTree(input.operation.request.commitSha, directory ?? '', signal)
		return assertGitWorkspaceTree(input.operation.request, {
			workspaceId: input.authority.workspaceId,
			commitSha: listing.commitSha,
			entries: listing.entries.filter(entry => this.readable(binding, entry.path, entry.type === 'tree')).map(entry => ({
				path: entry.path,
				kind: entry.type === 'tree' ? 'directory' : entry.type === 'blob' && entry.mode === '100644' ? 'file' : 'unsupported',
			})),
		})
	}

	create(input: GitWorkspaceSourceRequest<'create'>): Promise<GitWorkspaceOperationDto> {
		return this.mutate(input)
	}

	edit(input: GitWorkspaceSourceRequest<'edit'>): Promise<GitWorkspaceOperationDto> {
		return this.mutate(input)
	}

	pullRequest(input: GitWorkspaceSourceRequest<'pull-request'>): Promise<GitWorkspaceOperationDto> {
		return this.mutate(input)
	}

	async readFiles(raw: GitWorkspaceSourceRequest<'read-files'>): Promise<GitWorkspaceFilesDto> {
		const input = parseGitWorkspaceSourceRequest(raw)
		if (input.operation.kind !== 'read-files') throw new SourceMutationError('forbidden')
		const binding = this.authorize(input.authority)
		const { anchor } = await this.workspace(input.authority)
		for (const path of input.operation.request.paths) if (!this.readable(binding, path, false)) throw new SourceMutationError('forbidden')
		const signal = AbortSignal.timeout(120_000)
		const client = await this.options.readRepositoryClient(binding, signal)
		await this.lineage(client, binding, anchor, input.operation.request.commitSha, signal)
		const read = await client.readFiles(input.operation.request.commitSha, input.operation.request.paths, signal)
		if (read.commitSha !== input.operation.request.commitSha) throw new SourceMutationError('unavailable')
		const files = input.operation.request.paths.map(path => {
			const file = read.files.find(file => file.path === path)
			if (file === undefined && !read.missingPaths.includes(path)) throw new SourceMutationError('unavailable')
			return { path, content: file?.content ?? null }
		})
		return parseGitWorkspaceFiles({ workspaceId: input.authority.workspaceId, commitSha: read.commitSha, files })
	}

	async status(raw: GitWorkspaceSourceRequest<'status'>): Promise<GitWorkspaceOperationDto> {
		const input = parseGitWorkspaceSourceRequest(raw)
		if (input.operation.kind !== 'status') throw new SourceMutationError('forbidden')
		this.authorize(input.authority)
		let row = await this.options.store.read(operationKey(input.operation.request.operationId))
		if (row === null) row = await this.options.store.read(createKey(input.authority.workspaceId))
		if (row === null) return { ...input.operation.request, state: 'not-found' }
		const intent = this.stored(row)
		if (!same(intent.input.authority, input.authority)) throw new SourceMutationError('conflict')
		if (intent.input.operation.request.operationId !== input.operation.request.operationId) return { ...input.operation.request, state: 'not-found' }
		return this.resume(row, intent, true)
	}

	private authorize(authority: GitWorkspaceSourceAuthorityDto): SourceBuilderBinding {
		if (authority.workingRef !== `refs/heads/workspaces/${authority.workspaceId}`) throw new SourceMutationError('forbidden')
		return resolveSourceWorkspaceBinding(this.options.bindingResolver, authority.workspaceId, authority.source, authority.registration)
	}

	private allowedPath(binding: SourceBuilderBinding, path: string): void {
		parseGitWorkspacePath(path)
		if (!binding.allowedPaths.includes(path) && !binding.workspaceWritableDirectories?.some(directory => path.startsWith(`${directory}/`))) {
			throw new SourceMutationError('forbidden')
		}
	}

	private readable(binding: SourceBuilderBinding, path: string, directory: boolean): boolean {
		try {
			parseGitWorkspaceReadPath(path)
		} catch {
			return false
		}
		return binding.allowedPaths.includes(path) || (directory && binding.allowedPaths.some(file => file.startsWith(`${path}/`)))
			|| (binding.workspaceWritableDirectories?.some(root =>
				path.startsWith(`${root}/`) || (directory && (path === root || root.startsWith(`${path}/`)))
			) ?? false)
	}

	private async workspace(authority: GitWorkspaceSourceAuthorityDto): Promise<{ anchor: string; metadata: GitWorkspaceDto }> {
		const row = await this.options.store.read(createKey(authority.workspaceId))
		if (row === null || row.state !== 'complete') throw new SourceMutationError('forbidden')
		const created = this.stored(row).input
		if (created.operation.kind !== 'create') throw new SourceMutationError('unavailable')
		if (!same({ ...created.authority, actor: authority.actor }, authority) || created.authority.actor.principalId !== authority.actor.principalId) {
			throw new SourceMutationError('forbidden')
		}
		if (row.receipt === null) throw new SourceMutationError('unavailable')
		const raw: unknown = JSON.parse(row.receipt)
		const receipt = parseGitWorkspaceOperation(raw)
		if (
			receipt.state !== 'completed' || receipt.result.kind !== 'create' || receipt.workspaceId !== authority.workspaceId
			|| receipt.result.workspace.headSha !== created.operation.request.expectedHeadSha
		) throw new SourceMutationError('unavailable')
		return { anchor: created.operation.request.expectedHeadSha, metadata: receipt.result.workspace }
	}

	private async lineage(
		client: Pick<GitHubReadRepositoryClient, 'readRef' | 'readCommit'>,
		binding: SourceBuilderBinding,
		anchor: string,
		sha: string,
		signal: AbortSignal,
	): Promise<void> {
		let cursor = (await client.readRef(binding.ref.slice(11), signal))?.sha
		let found = false
		// Bound traversal and reject rewritten/unrelated branches rather than reading an arbitrary repository SHA.
		for (let count = 0; cursor !== undefined && count < 1000; count++) {
			if (cursor === sha) found = true
			if (cursor === anchor) {
				if (found) return
				break
			}
			const commit = await client.readCommit(cursor, signal)
			if (commit.sha !== cursor || commit.parents.length !== 1) break
			cursor = commit.parents[0]
		}
		throw new SourceMutationError('forbidden')
	}

	private async mutate(raw: Mutation): Promise<GitWorkspaceOperationDto> {
		const parsed = parseGitWorkspaceSourceRequest(raw)
		const operation = parsed.operation
		if (operation.kind !== 'create' && operation.kind !== 'edit' && operation.kind !== 'pull-request') throw new SourceMutationError('forbidden')
		const input: Mutation = { authority: parsed.authority, operation }
		const binding = this.authorize(input.authority)
		if (operation.kind === 'edit') { for (const file of operation.request.files) this.allowedPath(binding, file.path) }
		if (operation.kind !== 'create') await this.workspace(input.authority)
		const key = operation.kind === 'create' ? createKey(input.authority.workspaceId) : operationKey(operation.request.operationId)
		const existing = await this.options.store.read(key)
		if (existing !== null) {
			const intent = this.stored(existing)
			if (!same(intent.input, input)) throw new SourceMutationError('conflict')
			return this.resume(existing, intent, false)
		}
		const signal = AbortSignal.timeout(120_000)
		const client = await this.options.readRepositoryClient(binding, signal)
		const base = await client.readRef(binding.baseRef.slice(11), signal)
		if (base === null) throw new SourceMutationError('refused')
		const intent: Intent = {
			input,
			binding,
			baseSha: mutationSha(base.sha),
			authorDate: new Date((this.options.now?.() ?? Math.floor(Date.now() / 1000)) * 1000).toISOString().replace('.000Z', 'Z'),
		}
		const row = await this.options.store.reserve(key, `repository:${binding.repositoryId}`, intent)
		return this.resume(row, intent, false)
	}

	private stored(row: SourceMutationRecord): Intent {
		const raw: unknown = JSON.parse(row.intent)
		const data = mutationObject(raw, ['input', 'binding', 'authorDate', 'baseSha'])
		const parsed = parseGitWorkspaceSourceRequest(Reflect.get(data, 'input'))
		const operation = parsed.operation
		if (operation.kind !== 'create' && operation.kind !== 'edit' && operation.kind !== 'pull-request') throw new SourceMutationError('unavailable')
		const binding = parseSourceBuilderBindings([Reflect.get(data, 'binding')])[0]
		if (binding === undefined || !same(binding, this.authorize(parsed.authority))) throw new SourceMutationError('conflict')
		const authorDate = mutationText(Reflect.get(data, 'authorDate'), 32)
		if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(authorDate) || !Number.isFinite(Date.parse(authorDate))) throw new SourceMutationError('unavailable')
		return { input: { authority: parsed.authority, operation }, binding, authorDate, baseSha: mutationSha(Reflect.get(data, 'baseSha')) }
	}

	private async resume(snapshot: SourceMutationRecord, intent: Intent, readOnly: boolean): Promise<GitWorkspaceOperationDto> {
		const identity = { workspaceId: intent.input.authority.workspaceId, operationId: intent.input.operation.request.operationId }
		if (snapshot.state === 'complete') {
			if (snapshot.receipt === null) throw new SourceMutationError('unavailable')
			const raw: unknown = JSON.parse(snapshot.receipt)
			const receipt = parseGitWorkspaceOperation(raw)
			if (receipt.workspaceId !== identity.workspaceId || receipt.operationId !== identity.operationId) throw new SourceMutationError('unavailable')
			return receipt
		}
		if (snapshot.state === 'refused') return { ...identity, state: 'failed', failureCode: 'refused' }
		if (snapshot.workerId !== null) return { ...identity, state: 'running' }
		if (readOnly && snapshot.state === 'intent') return { ...identity, state: 'pending' }
		const worker = crypto.randomUUID()
		const row = await this.options.store.claim(snapshot.operationId, worker)
		const signal = AbortSignal.timeout(120_000)
		let dispatched = row.state === 'unknown'
		const authorize = () => {
			if (!same(this.authorize(intent.input.authority), intent.binding)) throw new SourceMutationError('forbidden')
		}
		const boundary: GitHubMutationBoundary = {
			prepare: async () => {
				if (readOnly || row.state === 'unknown') throw new SourceMutationError('outcome-unknown')
				authorize()
				// Persist uncertainty before the transport can send; a failed write is never evidence of no effect.
				dispatched = true
				await this.options.store.prepareDispatch(row.operationId, worker)
				return {
					beforeDispatch: () => {
						authorize()
					},
				}
			},
		}
		try {
			authorize()
			const allowedPaths = intent.input.operation.kind === 'edit'
				? intent.input.operation.request.files.map(file => file.path)
				: intent.binding.allowedPaths
			const client = await this.options.repositoryClient({ ...intent.binding, allowedPaths }, signal)
			const result = await this.effect(client, row, worker, intent, boundary, signal)
			if (result === null) return { ...identity, state: 'indeterminate' }
			const receipt = parseGitWorkspaceOperation({ ...identity, state: 'completed', result })
			const current = await this.options.store.read(row.operationId)
			await this.options.store.save(row.operationId, worker, 'complete', current?.commitSha ?? row.commitSha, receipt)
			return receipt
		} catch {
			if (dispatched) return { ...identity, state: 'indeterminate' }
			await this.options.store.save(row.operationId, worker, 'refused', row.commitSha)
			return { ...identity, state: 'failed', failureCode: 'refused' }
		} finally {
			await this.options.store.release(row.operationId, worker)
		}
	}

	private async effect(
		client: GitHubBuilderRepositoryClient,
		row: SourceMutationRecord,
		worker: string,
		intent: Intent,
		mutationBoundary: GitHubMutationBoundary,
		signal: AbortSignal,
	): Promise<GitWorkspaceResultDto | null> {
		const { authority, operation } = intent.input
		const { binding } = intent
		const branch = binding.ref.slice(11), baseBranch = binding.baseRef.slice(11)
		const expected = operation.request.expectedHeadSha
		const current = await client.readRef(branch, signal)
		if (operation.kind === 'create') {
			if (current === null) {
				if (row.state === 'unknown') return null
				if (intent.baseSha !== expected || (await client.readRef(baseBranch, signal))?.sha !== expected) throw new SourceMutationError('refused')
				const created = await client.createBranch({ branch, baseBranch, expectedBaseSha: expected, commitSha: expected, signal, mutationBoundary })
				if (created.sha !== expected || created.branch !== branch) throw new SourceMutationError('outcome-unknown')
			} else if (row.state !== 'unknown' || current.sha !== expected) throw new SourceMutationError('refused')
			return {
				kind: 'create',
				workspace: {
					id: authority.workspaceId,
					bindingId: authority.bindingId,
					ownerId: authority.actor.principalId,
					repository: { owner: binding.owner, name: binding.repository },
					baseRef: binding.baseRef,
					workingRef: binding.ref,
					appId: binding.appId,
					env: binding.env,
					previewOrigin: null,
					headSha: expected,
				},
			}
		}
		const { anchor } = await this.workspace(authority)
		if (operation.kind === 'edit') {
			let commitSha = row.commitSha
			if (commitSha === null) {
				if (row.state === 'unknown') return null
				if (current?.sha !== expected) throw new SourceMutationError('refused')
				await this.lineage(client, binding, anchor, expected, signal)
				const reader = await this.options.readRepositoryClient(binding, signal)
				const changes: GitWorkspaceFileEditDto[] = []
				for (const file of operation.request.files) {
					const existing = await reader.readFiles(expected, [file.path], signal)
					if (existing.commitSha !== expected) throw new SourceMutationError('unavailable')
					const previous = existing.files.find(previous => previous.path === file.path)
					if (previous === undefined && !existing.missingPaths.includes(file.path)) throw new SourceMutationError('unavailable')
					if (file.kind === 'put' ? previous?.content !== file.content : previous !== undefined) changes.push(file)
				}
				if ((await client.readRef(branch, signal))?.sha !== expected) throw new SourceMutationError('refused')
				if (changes.length === 0) return { kind: 'edit', headSha: expected }
				const commit = await client.createCommit({
					parentSha: expected,
					message: operation.request.message,
					files: changes.map(file => ({ path: file.path, content: file.kind === 'put' ? file.content : null })),
					author: { name: 'Fabrika workspace', email: 'workspace@fabrika.invalid', date: intent.authorDate },
					signal,
					mutationBoundary,
				})
				if (commit.parents.length !== 1 || commit.parents[0] !== expected || commit.message !== operation.request.message) {
					throw new SourceMutationError('outcome-unknown')
				}
				commitSha = mutationSha(commit.sha)
				await this.options.store.save(row.operationId, worker, 'unknown', commitSha)
			}
			if ((await client.readRef(branch, signal))?.sha !== commitSha) {
				if (row.state === 'unknown') return null
				const updated = await client.updateBranch({ branch, expectedHeadSha: expected, commitSha, signal, mutationBoundary })
				if (updated.sha !== commitSha || updated.branch !== branch) throw new SourceMutationError('outcome-unknown')
			}
			await this.lineage(client, binding, anchor, commitSha, signal)
			return { kind: 'edit', headSha: commitSha }
		}
		const prIdentity = { headBranch: branch, baseBranch, expectedHeadSha: expected, signal }
		if (row.state === 'intent') {
			if (current?.sha !== expected || (await client.readRef(baseBranch, signal))?.sha !== intent.baseSha) throw new SourceMutationError('refused')
			await this.lineage(client, binding, anchor, expected, signal)
		}
		let pr = await client.reconcilePullRequest(prIdentity)
		if (pr === null) {
			if (row.state === 'unknown') return null
			if (current?.sha !== expected || (await client.readRef(baseBranch, signal))?.sha !== intent.baseSha) throw new SourceMutationError('refused')
			await this.lineage(client, binding, anchor, expected, signal)
			pr = await client.createPullRequest({
				...prIdentity,
				expectedBaseSha: intent.baseSha,
				title: operation.request.title,
				body: operation.request.body,
				mutationBoundary,
			})
		}
		if (
			pr.head.sha !== expected || pr.head.branch !== branch || pr.base.branch !== baseBranch || pr.draft || pr.merged
			|| pr.state !== 'open'
		) {
			throw new SourceMutationError('refused')
		}
		return { kind: 'pull-request', number: pr.number, url: pr.url, headSha: expected }
	}
}

function same(left: unknown, right: unknown): boolean {
	return sourceMutationDigest(left) === sourceMutationDigest(right)
}

function createKey(workspaceId: string): string {
	return `workspace-create:${sourceMutationDigest(workspaceId)}`
}

function operationKey(operationId: string): string {
	return `workspace-operation:${sourceMutationDigest(operationId)}`
}
