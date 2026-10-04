import { deliveryModelRevisionSha256, type DeliverySourceBindingDto, type DeliveryTrustedSourceBundleDto } from '@fabrika/control-contract'
import type { SourceRepositoryClientFactory } from './kernel-repository'
import {
	mutationObject,
	parseSourceMergeRequest,
	parseSourceObservationRequest,
	parseSourceOperationStatusRequest,
	parseSourcePublishRequest,
	parseSourcePullRequestRequest,
	type SourceMergeRequest,
	type SourceObservationRequest,
	type SourceOperationStatusRequest,
	type SourcePublishRequest,
	type SourcePullRequestRequest,
} from './mutation-codecs'
import { createSourceBindingResolver, type SourceBindingResolver, type SourceBuilderBinding } from './mutation-config'
import { SourceMutations } from './mutation-kernel'
import type { SourceMutationStore } from './mutation-store'
import { SourceObservations } from './observation-kernel'
import type { SqlSourceRevisionBindings } from './revision-binding'

/** Composition supplies repository custody and live operator configuration; public requests only look up existing enrollments. */
export function createRevisionBoundSourceKernels(options: {
	readonly provider: DeliverySourceBindingDto['provider']
	readonly repositoryClient: SourceRepositoryClientFactory
	readonly store: SourceMutationStore
	readonly bindings: () => readonly SourceBuilderBinding[]
	readonly revisions: SqlSourceRevisionBindings
	readonly now?: () => number
}): { mutations: SourceMutations; observations: SourceObservations } {
	const staticResolver: SourceBindingResolver = {
		provider: options.provider,
		resolve: (source, registration) =>
			createSourceBindingResolver({ provider: options.provider, bindings: options.bindings() }).resolve(source, registration),
	}
	const resolverFor = (source: DeliverySourceBindingDto, revisionId?: string, bundle?: DeliveryTrustedSourceBundleDto, modelDigest?: string) =>
		options.revisions.resolverFor(source, revisionId, bundle, staticResolver, modelDigest)
	const base = {
		repositoryClient: options.repositoryClient,
		bindingResolver: staticResolver,
		...(options.now === undefined ? {} : { now: options.now }),
	}
	const mutations = async (source: DeliverySourceBindingDto, revisionId?: string, bundle?: DeliveryTrustedSourceBundleDto, modelDigest?: string) =>
		new SourceMutations({ ...base, store: options.store, bindingResolver: await resolverFor(source, revisionId, bundle, modelDigest) })
	class EnrolledMutations extends SourceMutations {
		override async publishRevision(raw: SourcePublishRequest, signal: AbortSignal) {
			const input = parseSourcePublishRequest(raw)
			const modelDigest = await deliveryModelRevisionSha256(input.intent.modelFiles)
			return (await mutations(input.sourceBinding, input.intent.publication.revisionId, input.trustedSourceBundle, modelDigest)).publishRevision(
				input,
				signal,
			)
		}
		override async createPullRequest(raw: SourcePullRequestRequest, signal: AbortSignal) {
			const input = parseSourcePullRequestRequest(raw)
			return (await mutations(input.sourceBinding, input.subject.revision.revisionId)).createPullRequest(input, signal)
		}
		override async mergePullRequest(raw: SourceMergeRequest, signal: AbortSignal) {
			const input = parseSourceMergeRequest(raw)
			return (await mutations(input.sourceBinding, input.subject.revision.revisionId)).mergePullRequest(input, signal)
		}
		override async status(raw: SourceOperationStatusRequest, signal: AbortSignal) {
			const input = parseSourceOperationStatusRequest(raw)
			const row = await options.store.read(input.operation.operationId)
			if (row !== null) {
				const stored = mutationObject(JSON.parse(row.intent), ['kind', 'input', 'identity', 'binding'])
				if (Reflect.get(stored, 'kind') === 'publish') {
					const publication = parseSourcePublishRequest(Reflect.get(stored, 'input'))
					const modelDigest = await deliveryModelRevisionSha256(publication.intent.modelFiles)
					return (await mutations(input.operation.source, publication.intent.publication.revisionId, publication.trustedSourceBundle, modelDigest)).status(
						input,
						signal,
					)
				}
			}
			return (await mutations(input.operation.source)).status(input, signal)
		}
	}
	class EnrolledObservations extends SourceObservations {
		override async observe(raw: SourceObservationRequest, signal: AbortSignal) {
			const input = parseSourceObservationRequest(raw)
			return new SourceObservations({ ...base, bindingResolver: await resolverFor(input.sourceBinding) }).observe(input, signal)
		}
	}
	return { mutations: new EnrolledMutations({ ...base, store: options.store }), observations: new EnrolledObservations(base) }
}
