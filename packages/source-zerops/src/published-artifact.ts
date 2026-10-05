import {
	assertDeliveryPublicationIntent,
	deliveryModelRevisionSha256,
	parseDeliveryAutomationSubject,
	parseDeliveryPublishedRevision,
} from '@fabrika/control-contract'
import type {
	DeliveryDeploySubjectDto,
	DeliveryRegistrationIdentityDto,
	DeliverySourceBindingDto,
	DeliverySourceObservationDto,
} from '@fabrika/control-contract'
import type { SqlDatabase } from '@fabrika/platform'
import type { SourceGitHubClient, SourceGitHubConnection } from './github-connection'
import { mintSourceBuilderRepositoryClient } from './github-connection'
import { GitHubMetadataClient, type GitHubMetadataFetch } from './github-metadata'
import { sourceAbortable } from './kernel-repository'
import type { SourceRepositoryClientFactory } from './kernel-repository'
import { mutationIdentifier, mutationObject, mutationSha, parseSourcePublishRequest } from './mutation-codecs'
import type { SourceBuilderBinding } from './mutation-config'
import { SourceMutationError } from './mutation-store'
import type { SourceMutationStore } from './mutation-store'
import { SourceObservations } from './observation-kernel'
import { parseSourceRevisionEnrollmentReceipt, type SqlSourceRevisionBindings } from './revision-binding'

export interface SourcePublishedArtifactRequest {
	readonly publicationOperationId: string
	readonly sourceBindingId: string
	readonly revisionId: string
	readonly subject: DeliveryDeploySubjectDto
}

export interface SourcePublishedArtifactReceipt {
	readonly sourceBindingId: string
	readonly revisionId: string
	readonly source: DeliverySourceBindingDto
	readonly registration: DeliveryRegistrationIdentityDto
	readonly commitSha: string
	readonly observation: DeliverySourceObservationDto
	readonly files: readonly { readonly path: string; readonly content: string | null }[]
}

export interface SourcePublishedArtifactPort {
	readPublishedArtifact(request: SourcePublishedArtifactRequest, signal: AbortSignal): Promise<SourcePublishedArtifactReceipt>
}

export interface SourcePublishedArtifactKernelOptions {
	readonly store: SourceMutationStore
	readonly database: SqlDatabase
	readonly revisions: SqlSourceRevisionBindings
	readonly repositoryClient: SourceRepositoryClientFactory
	/** The native credential owner supplies a repository-bound, read-only client. Paths remain kernel-owned. */
	readonly repositoryFiles: (binding: SourceBuilderBinding, signal: AbortSignal) => Promise<{
		readFile(commitSha: string, path: string, signal: AbortSignal): Promise<string | null>
	}>
}

export function createSourcePublishedRepositoryFiles(options: {
	readonly resolveGitHubClient: (binding: SourceBuilderBinding, signal: AbortSignal) => Promise<Pick<SourceGitHubClient, 'mintRepositoryToken'>>
	readonly fetch?: GitHubMetadataFetch
}): SourcePublishedArtifactKernelOptions['repositoryFiles'] {
	const metadata = new GitHubMetadataClient({ ...(options.fetch === undefined ? {} : { fetch: options.fetch }) })
	return async (binding, signal) => {
		const client = await sourceAbortable(options.resolveGitHubClient(binding, signal), signal)
		const token = await sourceAbortable(
			client.mintRepositoryToken({ installationId: binding.installationId, owner: binding.owner, repository: binding.repository, signal }),
			signal,
		)
		return {
			async readFile(commitSha, path, signal) {
				if (!binding.allowedPaths.includes(path)) throw new SourceMutationError('forbidden')
				return metadata.file({ owner: binding.owner, name: binding.repository }, commitSha, path, token.token, signal)
			},
		}
	}
}

export function parseSourcePublishedArtifactRequest(value: unknown): SourcePublishedArtifactRequest {
	const raw = mutationObject(value, ['publicationOperationId', 'sourceBindingId', 'revisionId', 'subject'])
	const subject = parseDeliveryAutomationSubject(raw['subject'])
	if (subject.kind !== 'deploy') throw new SourceMutationError('refused')
	const revisionId = mutationIdentifier(raw['revisionId'])
	if (revisionId !== subject.revision.revisionId) throw new SourceMutationError('forbidden')
	return {
		publicationOperationId: mutationIdentifier(raw['publicationOperationId']),
		sourceBindingId: mutationIdentifier(raw['sourceBindingId']),
		revisionId,
		subject,
	}
}

export function createSourcePublishedArtifactPort(options: {
	readonly store: SourceMutationStore
	readonly database: SqlDatabase
	readonly revisions: SqlSourceRevisionBindings
	readonly github: SourceGitHubConnection
	readonly metadata?: GitHubMetadataClient
}): SourcePublishedArtifactPort {
	const metadata = options.metadata ?? new GitHubMetadataClient()
	return createSourcePublishedArtifactKernel({
		store: options.store,
		database: options.database,
		revisions: options.revisions,
		repositoryClient: (binding, signal) => mintSourceBuilderRepositoryClient(options.github, binding, signal),
		async repositoryFiles(binding, signal) {
			const snapshot = options.github.snapshotV2(binding.connectionId)
			if (!snapshot || snapshot.appId !== binding.githubAppId || snapshot.credentialSha256 !== binding.credentialSha256) {
				throw new SourceMutationError('forbidden')
			}
			const token = await sourceAbortable(
				snapshot.client.mintRepositoryToken({ installationId: binding.installationId, owner: binding.owner, repository: binding.repository, signal }),
				signal,
			)
			return {
				readFile: (commitSha, path, signal) => metadata.file({ owner: binding.owner, name: binding.repository }, commitSha, path, token.token, signal),
			}
		},
	})
}

export function createSourcePublishedArtifactKernel(options: SourcePublishedArtifactKernelOptions): SourcePublishedArtifactPort {
	return {
		async readPublishedArtifact(raw, signal) {
			try {
				const request = parseSourcePublishedArtifactRequest(raw)
				const row = await options.store.read(request.publicationOperationId)
				if (row?.state !== 'complete' || row.receipt === null) throw new SourceMutationError('unavailable')
				const intent = mutationObject(JSON.parse(row.intent), ['kind', 'input', 'identity', 'binding'])
				if (intent['kind'] !== 'publish') throw new SourceMutationError('forbidden')
				const publication = parseSourcePublishRequest(intent['input']), receipt = parseDeliveryPublishedRevision(JSON.parse(row.receipt))
				await assertDeliveryPublicationIntent(publication.intent, publication.trustedSourceBundle)
				const enrollmentRow = await options.database.prepare('SELECT receipt_json FROM source_revision_bindings WHERE enrollment_id = ?')
					.bind(`${request.sourceBindingId}:${request.revisionId}`).first<unknown>()
				const enrollmentRaw = mutationObject(enrollmentRow, ['receipt_json']), text = enrollmentRaw['receipt_json']
				if (typeof text !== 'string') throw new SourceMutationError('forbidden')
				const enrollment = parseSourceRevisionEnrollmentReceipt(JSON.parse(text))
				if (
					enrollment.sourceBindingId !== request.sourceBindingId || enrollment.revisionId !== request.revisionId
					|| JSON.stringify(enrollment.source) !== JSON.stringify(publication.sourceBinding)
					|| JSON.stringify(enrollment.registration) !== JSON.stringify(publication.intent.publication.registration)
				) throw new SourceMutationError('forbidden')
				if (
					publication.operationId !== request.publicationOperationId
					|| publication.intent.publication.revisionId !== request.revisionId || publication.trustedSourceBundle.bundleId !== request.revisionId
					|| JSON.stringify(request.subject.revision.source) !== JSON.stringify(publication.sourceBinding)
					|| JSON.stringify(request.subject.revision.registration) !== JSON.stringify(publication.intent.publication.registration)
					|| JSON.stringify(receipt.revision) !== JSON.stringify(request.subject.revision)
					|| row.commitSha !== receipt.revision.commitSha || receipt.operationId !== publication.operationId
					|| receipt.publicationId !== publication.publicationId || receipt.intentSha256 !== publication.intent.publication.intentSha256
					|| receipt.trustedConfigSha256 !== publication.intent.publication.trustedConfigSha256
				) throw new SourceMutationError('forbidden')
				const modelDigest = await deliveryModelRevisionSha256(publication.intent.modelFiles)
				const resolver = await options.revisions.resolverFor(
					publication.sourceBinding,
					request.revisionId,
					publication.trustedSourceBundle,
					undefined,
					modelDigest,
				)
				const binding = resolver.resolve(publication.sourceBinding, publication.intent.publication.registration)
				const observations = new SourceObservations({ bindingResolver: resolver, repositoryClient: options.repositoryClient })
				const observationRequest = {
					sourceBinding: publication.sourceBinding,
					registration: publication.intent.publication.registration,
					pullRequestNumber: request.subject.pullRequest.number,
				}
				const observed = await observations.observe(observationRequest, signal)
				const matches = (observation: DeliverySourceObservationDto) =>
					observation.currentBaseCommitSha === request.subject.expectedCommitSha
					&& observation.headCommitSha === receipt.revision.commitSha
					&& JSON.stringify(observation.pullRequest) === JSON.stringify(request.subject.pullRequest)
				if (!matches(observed)) throw new SourceMutationError('conflict')
				const repository = await sourceAbortable(options.repositoryFiles(binding, signal), signal)
				const commitSha = mutationSha(request.subject.expectedCommitSha), files: { path: string; content: string | null }[] = []
				for (const expected of [...publication.intent.modelFiles, ...publication.trustedSourceBundle.compiledFiles]) {
					resolver.resolve(publication.sourceBinding, publication.intent.publication.registration)
					if (!binding.allowedPaths.includes(expected.path)) throw new SourceMutationError('forbidden')
					const content = await sourceAbortable(repository.readFile(commitSha, expected.path, signal), signal)
					if (content !== expected.content) throw new SourceMutationError('conflict')
					files.push({ path: expected.path, content })
				}
				const current = await observations.observe(observationRequest, signal)
				if (!matches(current)) throw new SourceMutationError('conflict')
				signal.throwIfAborted()
				return {
					sourceBindingId: request.sourceBindingId,
					revisionId: request.revisionId,
					source: publication.sourceBinding,
					registration: publication.intent.publication.registration,
					commitSha,
					observation: current,
					files,
				}
			} catch (error) {
				throw error instanceof SourceMutationError ? error : new SourceMutationError('refused')
			}
		},
	}
}
