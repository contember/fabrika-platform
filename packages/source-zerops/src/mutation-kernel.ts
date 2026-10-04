import {
	assertDeliveryPublicationIntent,
	assertDeliveryPublishedRevision,
	assertDeliverySourceDecisionBinding,
	assertDeliverySourceMutationResult,
	assertDeliverySourceOperationStatus,
	deliverySourceOperationRequestSha256,
	parseDeliveryPublishedRevision,
	parseDeliverySourceMutationResult,
	parseDeliverySourceOperationIdentity,
	sameDeliverySubject,
} from '@fabrika/control-contract'
import type {
	DeliveryPublishedRevisionDto,
	DeliverySourceMutationResultDto,
	DeliverySourceOperationIdentityDto,
	DeliverySourceOperationRequestDto,
	DeliverySourceOperationStatusDto,
} from '@fabrika/control-contract'
import { GitHubRepositoryError } from '@fabrika/github-app'
import type { GitHubBuilderRepositoryClient, GitHubFileChange, GitHubMutationBoundary, GitHubPullRequest } from '@fabrika/github-app'
import type { SourceRepositoryClientFactory } from './kernel-repository'
import {
	mutationObject,
	mutationSha,
	parseSourceMergeRequest,
	parseSourceOperationStatusRequest,
	parseSourcePublishRequest,
	parseSourcePullRequestRequest,
} from './mutation-codecs'
import type { SourceMergeRequest, SourceOperationStatusRequest, SourcePublishRequest, SourcePullRequestRequest } from './mutation-codecs'
import { parseSourceBuilderBindings, resolveSourceBuilderBinding } from './mutation-config'
import type { SourceBindingResolver, SourceBuilderBinding } from './mutation-config'
import { SourceMutationError } from './mutation-store'
import type { SourceMutationRecord, SourceMutationStore } from './mutation-store'

type MutationInput = SourcePublishRequest | SourcePullRequestRequest | SourceMergeRequest
type MutationKind = 'publish' | 'pull-request' | 'merge'

export interface SourceMutationsOptions {
	readonly repositoryClient: SourceRepositoryClientFactory
	readonly store: SourceMutationStore
	readonly bindingResolver: SourceBindingResolver
	/** Epoch seconds, matching the Delivery contract. */
	readonly now?: () => number
}

/** Composition must authenticate callers before entering this trusted mutation kernel. */
export class SourceMutations {
	private readonly now: () => number
	constructor(private readonly options: SourceMutationsOptions) {
		this.now = options.now ?? (() => Math.floor(Date.now() / 1000))
	}

	async publishRevision(raw: SourcePublishRequest, signal: AbortSignal): Promise<DeliveryPublishedRevisionDto> {
		const input = parseSourcePublishRequest(raw)
		const binding = this.authorize(input)
		if (
			input.decision.subject.kind !== 'publish' || input.publicationId !== input.intent.publication.publicationId
			|| JSON.stringify(input.decision.subject.publication) !== JSON.stringify(input.intent.publication)
		) throw new SourceMutationError('forbidden')
		try {
			await assertDeliveryPublicationIntent(input.intent, input.trustedSourceBundle)
		} catch {
			throw new SourceMutationError('forbidden')
		}
		const files: GitHubFileChange[] = []
		for (const file of [...input.intent.modelFiles, ...input.trustedSourceBundle.compiledFiles]) {
			if (!binding.allowedPaths.includes(file.path)) throw new SourceMutationError('forbidden')
			files.push({ path: file.path, content: file.content })
		}
		const identity = await this.identity('publish', input)
		return this.run('publish', input, binding, identity, signal, parseDeliveryPublishedRevision, async (client, row, worker, mutationBoundary) => {
			const publication = input.intent.publication
			const parentSha = publication.expectedHeadCommitSha ?? publication.expectedBaseCommitSha
			const baseBranch = binding.baseRef.slice('refs/heads/'.length)
			const branch = binding.ref.slice('refs/heads/'.length)
			let commitSha = row.commitSha
			if (commitSha === null) {
				if (row.state === 'unknown') throw new SourceMutationError('outcome-unknown')
				const base = await client.readRef(baseBranch, signal)
				const head = await client.readRef(branch, signal)
				if (base?.sha !== publication.expectedBaseCommitSha || (head?.sha ?? null) !== publication.expectedHeadCommitSha) {
					throw new SourceMutationError('refused')
				}
				const author = input.intent.commit.author
				const commit = await client.createCommit({
					parentSha,
					message: input.intent.commit.message,
					files,
					author: { name: author.name, email: author.email, date: new Date(author.timestamp * 1000).toISOString().replace('.000Z', 'Z') },
					signal,
					mutationBoundary,
				})
				commitSha = mutationSha(commit.sha)
				if (commit.parents.length !== 1 || commit.parents[0] !== parentSha || commit.message !== input.intent.commit.message) {
					throw new SourceMutationError('outcome-unknown')
				}
				await this.options.store.save(input.operationId, worker, 'unknown', commitSha)
			}
			const current = await client.readRef(branch, signal)
			if (current?.sha !== commitSha) {
				if (row.state === 'unknown' && row.commitSha !== null) throw new SourceMutationError('outcome-unknown')
				if (
					(current?.sha ?? null) !== publication.expectedHeadCommitSha
					|| (await client.readRef(baseBranch, signal))?.sha !== publication.expectedBaseCommitSha
				) throw new SourceMutationError('refused')
				const updated = publication.expectedHeadCommitSha === null
					? await client.createBranch({ branch, baseBranch, expectedBaseSha: publication.expectedBaseCommitSha, commitSha, signal, mutationBoundary })
					: await client.updateBranch({ branch, expectedHeadSha: publication.expectedHeadCommitSha, commitSha, signal, mutationBoundary })
				if (updated.branch !== branch || updated.sha !== commitSha) throw new SourceMutationError('outcome-unknown')
			}
			return assertDeliveryPublishedRevision(input, input.intent, input.decision.actor, {
				operationId: input.operationId,
				decisionId: input.decisionId,
				publicationId: input.publicationId,
				actor: input.decision.actor,
				intentSha256: publication.intentSha256,
				trustedConfigSha256: publication.trustedConfigSha256,
				parentCommitSha: parentSha,
				revision: {
					revisionId: publication.revisionId,
					source: publication.source,
					registration: publication.registration,
					baseCommitSha: publication.expectedBaseCommitSha,
					commitSha,
				},
			})
		})
	}

	async createPullRequest(raw: SourcePullRequestRequest, signal: AbortSignal): Promise<DeliverySourceMutationResultDto> {
		const input = parseSourcePullRequestRequest(raw)
		const binding = this.authorize(input)
		const identity = await this.identity('pull-request', input)
		return this.run(
			'pull-request',
			input,
			binding,
			identity,
			signal,
			parseDeliverySourceMutationResult,
			async (client, row, _worker, mutationBoundary) => {
				const revision = input.subject.revision
				const prIdentity = { headBranch: binding.ref.slice(11), baseBranch: binding.baseRef.slice(11), expectedHeadSha: revision.commitSha, signal }
				let pr = await client.reconcilePullRequest(prIdentity)
				if (pr === null) {
					if (row.state === 'unknown') throw new SourceMutationError('outcome-unknown')
					if (
						(await client.readRef(prIdentity.headBranch, signal))?.sha !== revision.commitSha
						|| (await client.readRef(prIdentity.baseBranch, signal))?.sha !== revision.baseCommitSha
					) throw new SourceMutationError('refused')
					pr = await client.createPullRequest({
						...prIdentity,
						expectedBaseSha: revision.baseCommitSha,
						title: input.title,
						body: input.body,
						mutationBoundary,
					})
				}
				return this.prReceipt(input, binding, pr)
			},
		)
	}

	async mergePullRequest(raw: SourceMergeRequest, signal: AbortSignal): Promise<DeliverySourceMutationResultDto> {
		const input = parseSourceMergeRequest(raw)
		const binding = this.authorize(input)
		const identity = await this.identity('merge', input)
		return this.run('merge', input, binding, identity, signal, parseDeliverySourceMutationResult, async (client, row, _worker, mutationBoundary) => {
			const { revision, pullRequest } = input.subject
			const reconciled = await client.reconcileMerge(pullRequest.number, revision.commitSha, signal)
			if (reconciled.outcome === 'merged') return this.prReceipt(input, binding, reconciled.pullRequest)
			if (row.state === 'unknown') throw new SourceMutationError('outcome-unknown')
			if (reconciled.outcome !== 'open') throw new SourceMutationError('refused')
			this.validatePr(input, binding, reconciled.pullRequest)
			const merged = await client.mergePullRequest({
				number: pullRequest.number,
				expectedHeadSha: revision.commitSha,
				expectedBaseSha: revision.baseCommitSha,
				requiredChecks: binding.requiredChecks,
				method: input.subject.method,
				signal,
				mutationBoundary,
			})
			return this.prReceipt(input, binding, merged)
		})
	}

	async status(raw: SourceOperationStatusRequest, signal: AbortSignal): Promise<DeliverySourceOperationStatusDto> {
		const input = parseSourceOperationStatusRequest(raw)
		if (
			JSON.stringify(input.actor) !== JSON.stringify(input.operation.actor) || input.operation.source.provider !== this.options.bindingResolver.provider
		) {
			throw new SourceMutationError('forbidden')
		}
		const snapshot = await this.options.store.read(input.operation.operationId)
		if (snapshot === null) return { ...input.operation, state: 'not-found' }
		const stored = this.stored(snapshot)
		try {
			assertDeliverySourceOperationStatus(input.operation, { ...stored.identity, state: 'pending' })
		} catch {
			throw new SourceMutationError('conflict')
		}
		const binding = this.configuredBinding(stored.input)
		if (snapshot.state === 'complete') return this.completed(stored.kind, stored.identity, snapshot.receipt)
		if (snapshot.state === 'refused') return { ...stored.identity, state: 'failed', failureCode: 'refused' }
		if (snapshot.workerId !== null) return { ...stored.identity, state: 'pending' }
		const worker = crypto.randomUUID()
		const row = await this.options.store.claim(snapshot.operationId, worker)
		try {
			if (row.state === 'intent') {
				if (stored.input.decision.expiresAt <= this.now()) {
					await this.options.store.save(row.operationId, worker, 'refused', row.commitSha)
					return { ...stored.identity, state: 'failed', failureCode: 'decision-expired' }
				}
				return { ...stored.identity, state: 'pending' }
			}
			const client = await this.repositoryClient(binding, signal)
			let receipt: DeliveryPublishedRevisionDto | DeliverySourceMutationResultDto | null = null
			if (stored.kind === 'publish') {
				const publicationInput = parseSourcePublishRequest(stored.input)
				const publication = publicationInput.intent.publication
				if (row.commitSha !== null && (await client.readRef(binding.ref.slice(11), signal))?.sha === row.commitSha) {
					receipt = assertDeliveryPublishedRevision(publicationInput, publicationInput.intent, input.actor, {
						operationId: row.operationId,
						decisionId: publicationInput.decisionId,
						publicationId: publication.publicationId,
						actor: input.actor,
						intentSha256: publication.intentSha256,
						trustedConfigSha256: publication.trustedConfigSha256,
						parentCommitSha: publication.expectedHeadCommitSha ?? publication.expectedBaseCommitSha,
						revision: {
							revisionId: publication.revisionId,
							source: publication.source,
							registration: publication.registration,
							baseCommitSha: publication.expectedBaseCommitSha,
							commitSha: row.commitSha,
						},
					})
				}
			} else if (stored.kind === 'pull-request') {
				const prInput = parseSourcePullRequestRequest(stored.input)
				const pr = await client.reconcilePullRequest({
					headBranch: binding.ref.slice(11),
					baseBranch: binding.baseRef.slice(11),
					expectedHeadSha: prInput.subject.revision.commitSha,
					signal,
				})
				if (pr !== null) receipt = this.prReceipt(prInput, binding, pr)
			} else {
				const mergeInput = parseSourceMergeRequest(stored.input)
				const reconciled = await client.reconcileMerge(mergeInput.subject.pullRequest.number, mergeInput.subject.revision.commitSha, signal)
				if (reconciled.outcome === 'merged') receipt = this.prReceipt(mergeInput, binding, reconciled.pullRequest)
			}
			if (receipt !== null) {
				await this.options.store.save(row.operationId, worker, 'complete', row.commitSha, receipt)
				return this.completed(stored.kind, stored.identity, JSON.stringify(receipt))
			}
			return { ...stored.identity, state: row.state === 'unknown' ? 'indeterminate' : 'pending' }
		} catch {
			throw new SourceMutationError(row.state === 'unknown' ? 'outcome-unknown' : 'unavailable')
		} finally {
			await this.releaseWorker(row.operationId, worker)
		}
	}

	private authorize(input: MutationInput): SourceBuilderBinding {
		const binding = this.configuredBinding(input)
		try {
			assertDeliverySourceDecisionBinding(input.sourceBinding, input.decision, input.decisionId)
		} catch {
			throw new SourceMutationError('forbidden')
		}
		const matches = 'intent' in input
			? sameDeliverySubject({ kind: 'publish', publication: input.intent.publication }, input.decision.subject)
			: sameDeliverySubject(input.subject, input.decision.subject)
		if (!matches) throw new SourceMutationError('forbidden')
		if (input.decision.createdAt > this.now() || input.decision.expiresAt <= this.now()) throw new SourceMutationError('forbidden')
		return binding
	}

	private configuredBinding(input: MutationInput): SourceBuilderBinding {
		const coordinates = 'intent' in input ? input.intent.publication : input.subject.revision
		const source = input.sourceBinding
		if (
			source.provider !== this.options.bindingResolver.provider || coordinates.source.provider !== this.options.bindingResolver.provider
			|| coordinates.registration.provider !== this.options.bindingResolver.provider
			|| JSON.stringify(source) !== JSON.stringify(coordinates.source)
		) throw new SourceMutationError('forbidden')
		return resolveSourceBuilderBinding(this.options.bindingResolver, source, coordinates.registration)
	}

	private async repositoryClient(binding: SourceBuilderBinding, signal: AbortSignal): Promise<GitHubBuilderRepositoryClient> {
		return this.options.repositoryClient(binding, signal)
	}

	private async identity(kind: MutationKind, input: MutationInput): Promise<DeliverySourceOperationIdentityDto> {
		let request: DeliverySourceOperationRequestDto
		if (kind === 'publish' && 'intent' in input) {
			request = {
				kind,
				request: { operationId: input.operationId, decisionId: input.decisionId, publicationId: input.publicationId },
				intent: input.intent,
			}
		} else if (kind === 'pull-request' && 'title' in input) {
			request = {
				kind,
				request: { operationId: input.operationId, decisionId: input.decisionId, subject: input.subject, title: input.title, body: input.body },
			}
		} else if (kind === 'merge' && 'subject' in input && input.subject.kind === 'merge') {
			request = { kind, request: { operationId: input.operationId, decisionId: input.decisionId, subject: input.subject } }
		} else throw new SourceMutationError('forbidden')
		return {
			operationId: input.operationId,
			source: input.sourceBinding,
			actor: input.decision.actor,
			requestSha256: await deliverySourceOperationRequestSha256(request, input.sourceBinding, input.decision.actor),
		}
	}

	private async run<T>(
		kind: MutationKind,
		input: MutationInput,
		binding: SourceBuilderBinding,
		identity: DeliverySourceOperationIdentityDto,
		signal: AbortSignal,
		parse: (value: unknown) => T,
		effect: (client: GitHubBuilderRepositoryClient, row: SourceMutationRecord, worker: string, boundary: GitHubMutationBoundary) => Promise<T>,
	): Promise<T> {
		if (signal.aborted) throw new SourceMutationError('unavailable')
		let snapshot: SourceMutationRecord
		try {
			snapshot = await this.options.store.reserve(input.operationId, `repository:${binding.repositoryId}`, { kind, input, identity, binding })
		} catch (error) {
			throw new SourceMutationError(error instanceof SourceMutationError ? error.code : 'unavailable')
		}
		if (snapshot.state === 'complete') return parse(this.receipt(snapshot.receipt))
		if (snapshot.state === 'refused') throw new SourceMutationError('refused')
		const worker = crypto.randomUUID()
		let row: SourceMutationRecord
		try {
			row = await this.options.store.claim(input.operationId, worker)
		} catch (error) {
			throw new SourceMutationError(error instanceof SourceMutationError ? error.code : 'unavailable')
		}
		let mutationFetchStarted = false
		let persistenceFailed = false
		let boundaryFailure: SourceMutationError['code'] | undefined
		const authorizeDispatch = (): void => {
			try {
				if (JSON.stringify(this.authorize(input)) !== JSON.stringify(binding)) throw new SourceMutationError('forbidden')
			} catch {
				boundaryFailure = 'forbidden'
				throw new SourceMutationError('forbidden')
			}
		}
		const boundary: GitHubMutationBoundary = {
			prepare: async () => {
				if (row.state === 'unknown') {
					boundaryFailure = 'outcome-unknown'
					throw new SourceMutationError('outcome-unknown')
				}
				authorizeDispatch()
				try {
					await this.options.store.prepareDispatch(input.operationId, worker)
				} catch (error) {
					persistenceFailed = true
					boundaryFailure = error instanceof SourceMutationError && error.code === 'conflict' ? 'conflict' : 'unavailable'
					throw new SourceMutationError(boundaryFailure)
				}
				return {
					beforeDispatch: () => {
						authorizeDispatch()
						mutationFetchStarted = true
						return undefined
					},
				}
			},
		}
		try {
			const client = await this.repositoryClient(binding, signal)
			authorizeDispatch()
			const result = await effect(client, row, worker, boundary)
			const current = await this.options.store.read(input.operationId)
			await this.options.store.save(input.operationId, worker, 'complete', current?.commitSha ?? row.commitSha, result)
			return result
		} catch (error) {
			if (row.state === 'intent' && !mutationFetchStarted && !persistenceFailed) {
				try {
					const current = await this.options.store.read(input.operationId)
					if (current === null || current.workerId !== worker) throw new SourceMutationError('conflict')
					await this.options.store.save(input.operationId, worker, 'refused', current.commitSha)
				} catch {
					throw new SourceMutationError('outcome-unknown')
				}
				throw new SourceMutationError(
					boundaryFailure ?? (error instanceof SourceMutationError ? error.code : error instanceof GitHubRepositoryError ? 'refused' : 'unavailable'),
				)
			}
			throw new SourceMutationError('outcome-unknown')
		} finally {
			await this.releaseWorker(input.operationId, worker)
		}
	}

	private async releaseWorker(operationId: string, worker: string): Promise<void> {
		try {
			await this.options.store.release(operationId, worker)
		} catch {
			throw new SourceMutationError('outcome-unknown')
		}
	}

	private validatePr(input: SourcePullRequestRequest | SourceMergeRequest, binding: SourceBuilderBinding, pr: GitHubPullRequest): void {
		if (
			pr.head.branch !== binding.ref.slice(11) || pr.base.branch !== binding.baseRef.slice(11) || pr.draft
			|| pr.head.sha !== input.subject.revision.commitSha || pr.base.sha !== input.subject.revision.baseCommitSha
		) throw new SourceMutationError('refused')
		if ('pullRequest' in input.subject && input.subject.pullRequest.number !== pr.number) throw new SourceMutationError('refused')
	}

	private prReceipt(
		input: SourcePullRequestRequest | SourceMergeRequest,
		binding: SourceBuilderBinding,
		pr: GitHubPullRequest,
	): DeliverySourceMutationResultDto {
		this.validatePr(input, binding, pr)
		if (input.subject.kind === 'pull-request' ? pr.state !== 'open' || pr.merged : !pr.merged || pr.state !== 'closed') {
			throw new SourceMutationError('refused')
		}
		return assertDeliverySourceMutationResult(input, {
			operationId: input.operationId,
			revisionId: input.subject.revision.revisionId,
			pullRequest: { number: pr.number, baseCommitSha: pr.base.sha, headCommitSha: pr.head.sha, mergeCommitSha: pr.merged ? pr.mergeCommitSha : null },
		})
	}

	private receipt(value: string | null): unknown {
		if (value === null) throw new SourceMutationError('unavailable')
		const parsed: unknown = JSON.parse(value)
		return parsed
	}

	private stored(row: SourceMutationRecord): { kind: MutationKind; input: MutationInput; identity: DeliverySourceOperationIdentityDto } {
		const value: unknown = JSON.parse(row.intent)
		const data = mutationObject(value, ['kind', 'input', 'identity', 'binding'])
		const persistedBindings = parseSourceBuilderBindings([data['binding']])
		const persistedBinding = persistedBindings[0]
		const identity = parseDeliverySourceOperationIdentity(data['identity'])
		let stored: { kind: MutationKind; input: MutationInput; identity: DeliverySourceOperationIdentityDto }
		if (data['kind'] === 'publish') stored = { kind: 'publish', input: parseSourcePublishRequest(data['input']), identity }
		else if (data['kind'] === 'pull-request') stored = { kind: 'pull-request', input: parseSourcePullRequestRequest(data['input']), identity }
		else if (data['kind'] === 'merge') stored = { kind: 'merge', input: parseSourceMergeRequest(data['input']), identity }
		else throw new SourceMutationError('unavailable')
		try {
			if (persistedBinding === undefined || JSON.stringify(this.configuredBinding(stored.input)) !== JSON.stringify(persistedBinding)) {
				throw new SourceMutationError('conflict')
			}
		} catch {
			throw new SourceMutationError('conflict')
		}
		return stored
	}

	private completed(kind: MutationKind, identity: DeliverySourceOperationIdentityDto, serialized: string | null): DeliverySourceOperationStatusDto {
		if (kind === 'publish') {
			return { ...identity, state: 'completed', operation: kind, result: parseDeliveryPublishedRevision(this.receipt(serialized)) }
		}
		return { ...identity, state: 'completed', operation: kind, result: parseDeliverySourceMutationResult(this.receipt(serialized)) }
	}
}
