import { deliveryJsonSha256 } from './delivery-digest.js'
import {
	deliveryCommit,
	deliverySha256,
	parseDeliveryAutomationSubject,
	parseDeliveryChecks,
	parseDeliveryDecision,
	parseDeliveryDelegatedActor,
	parseDeliveryPullRequestEvidence,
	parseDeliveryRegistrationIdentity,
	parseDeliveryRequiredChecks,
	parseDeliverySourceBinding,
	sameDeliverySubject,
} from './delivery-evidence.js'
import type {
	DeliveryCheckEvidenceDto,
	DeliveryDecisionDto,
	DeliveryDelegatedActorDto,
	DeliveryMergeSubjectDto,
	DeliveryPullRequestEvidenceDto,
	DeliveryPullRequestSubjectDto,
	DeliveryRegistrationIdentityDto,
	DeliveryRequiredCheckDto,
	DeliverySourceBindingDto,
} from './delivery-evidence.js'
import { deliveryIdentifier, deliveryInteger, deliveryObject, deliveryString } from './delivery-policy.js'
import { parseDeliveryPublicationIntent, parseDeliveryPublishedRevision, parsePublishDeliveryRevisionRequest } from './delivery-publication.js'
import type { DeliveryPublicationIntentDto, DeliveryPublishedRevisionDto, PublishDeliveryRevisionRequest } from './delivery-publication.js'

/** Read through the authenticated source owner; never accepted as public authorization input. */
export interface DeliverySourceObservationDto {
	readonly source: DeliverySourceBindingDto
	readonly registration: DeliveryRegistrationIdentityDto
	readonly observedAt: number
	readonly baseCommitSha: string
	/** Fresh target-ref head, required when baseCommitSha records a merged PR's historical base. */
	readonly currentBaseCommitSha?: string
	readonly headCommitSha: string | null
	readonly requiredChecks: readonly DeliveryRequiredCheckDto[]
	readonly checks: readonly DeliveryCheckEvidenceDto[]
	readonly pullRequest: DeliveryPullRequestEvidenceDto | null
	readonly protection: {
		readonly baseCommitSha: string
		readonly headCommitSha: string | null
		readonly state: 'satisfied' | 'blocked' | 'unknown'
	}
}

export function parseDeliverySourceObservation(value: unknown): DeliverySourceObservationDto {
	const data = deliveryObject(value, [
		'source',
		'registration',
		'observedAt',
		'baseCommitSha',
		'currentBaseCommitSha',
		'headCommitSha',
		'requiredChecks',
		'checks',
		'pullRequest',
		'protection',
	])
	const source = parseDeliverySourceBinding(Reflect.get(data, 'source'))
	const registration = parseDeliveryRegistrationIdentity(Reflect.get(data, 'registration'))
	if (source.provider !== registration.provider) throw new Error('delivery source provider mismatch')
	const baseCommitSha = deliveryCommit(data, 'baseCommitSha')
	const headCommitSha = Reflect.get(data, 'headCommitSha') === null ? null : deliveryCommit(data, 'headCommitSha')
	const checks = parseDeliveryChecks(Reflect.get(data, 'checks'))
	if (checks.some((check) => check.commitSha !== headCommitSha)) throw new Error('observation check commit mismatch')
	const pullRequest = Reflect.get(data, 'pullRequest') === null ? null : parseDeliveryPullRequestEvidence(Reflect.get(data, 'pullRequest'))
	const currentBaseCommitSha = Object.hasOwn(data, 'currentBaseCommitSha') ? deliveryCommit(data, 'currentBaseCommitSha') : undefined
	if (pullRequest?.mergeCommitSha) {
		if (currentBaseCommitSha === undefined) throw new Error('merged observation requires current target commit')
	} else if (currentBaseCommitSha !== undefined && currentBaseCommitSha !== baseCommitSha) {
		throw new Error('unmerged observation target commit mismatch')
	}
	if (pullRequest !== null && (pullRequest.baseCommitSha !== baseCommitSha || pullRequest.headCommitSha !== headCommitSha)) {
		throw new Error('observation pull request commit mismatch')
	}
	const protection = deliveryObject(Reflect.get(data, 'protection'), ['baseCommitSha', 'headCommitSha', 'state'])
	const protectionBase = deliveryCommit(protection, 'baseCommitSha')
	const protectionHead = Reflect.get(protection, 'headCommitSha') === null ? null : deliveryCommit(protection, 'headCommitSha')
	const state: unknown = Reflect.get(protection, 'state')
	if (state !== 'satisfied' && state !== 'blocked' && state !== 'unknown') throw new Error('invalid observation protection state')
	if (protectionBase !== baseCommitSha || protectionHead !== headCommitSha) throw new Error('observation protection commit mismatch')
	return {
		source,
		registration,
		observedAt: deliveryInteger(data, 'observedAt'),
		baseCommitSha,
		...(currentBaseCommitSha === undefined ? {} : { currentBaseCommitSha }),
		headCommitSha,
		requiredChecks: parseDeliveryRequiredChecks(Reflect.get(data, 'requiredChecks')),
		checks,
		pullRequest,
		protection: { baseCommitSha: protectionBase, headCommitSha: protectionHead, state },
	}
}

export function assertDeliverySourceObservation(
	source: DeliverySourceBindingDto,
	registration: DeliveryRegistrationIdentityDto,
	value: unknown,
	pullRequestNumber?: number,
): DeliverySourceObservationDto {
	const observation = parseDeliverySourceObservation(value)
	if (JSON.stringify(observation.source) !== JSON.stringify(parseDeliverySourceBinding(source))) throw new Error('observation source binding mismatch')
	if (JSON.stringify(observation.registration) !== JSON.stringify(parseDeliveryRegistrationIdentity(registration))) {
		throw new Error('observation registration mismatch')
	}
	if (
		pullRequestNumber !== undefined
		&& (!Number.isSafeInteger(pullRequestNumber) || pullRequestNumber < 1 || observation.pullRequest?.number !== pullRequestNumber)
	) {
		throw new Error('observation pull request identity mismatch')
	}
	return observation
}

/** A satisfied snapshot supplements GitHub's final merge precondition; it is not a merge authorization. */
export function assertDeliverySourceMergeObservation(value: DeliverySourceObservationDto): void {
	const observation = parseDeliverySourceObservation(value)
	if (observation.headCommitSha === null || observation.pullRequest === null || observation.pullRequest.mergeCommitSha !== null) {
		throw new Error('merge observation requires an unmerged pull request')
	}
	if (observation.protection.state !== 'satisfied') throw new Error('merge observation protection not satisfied')
	for (const required of observation.requiredChecks) {
		const evidence = observation.checks.filter((check) => JSON.stringify(check.identity) === JSON.stringify(required))
		if (evidence.length === 0 || evidence.some((check) => check.conclusion !== 'success')) {
			throw new Error('merge observation required check not satisfied')
		}
	}
}

/** Control authorizes the persisted binding and decision before invoking the credential-custody port. */
export interface CreateDeliveryPullRequestRequest {
	/** Stable idempotency identity for this effect, bound to the source, revision and delegated actor. */
	readonly operationId: string
	readonly decisionId: string
	readonly subject: DeliveryPullRequestSubjectDto
	readonly title: string
	readonly body: string
}

export interface MergeDeliveryPullRequestRequest {
	readonly operationId: string
	readonly decisionId: string
	readonly subject: DeliveryMergeSubjectDto
}

export interface DeliverySourceMutationResultDto {
	readonly operationId: string
	readonly revisionId: string
	readonly pullRequest: DeliveryPullRequestEvidenceDto
}

export interface GetDeliverySourceOperationRequest {
	readonly operationId: string
}

export interface DeliverySourceOperationIdentityDto {
	readonly operationId: string
	readonly source: DeliverySourceBindingDto
	readonly actor: DeliveryDelegatedActorDto
	/** Digest of the complete immutable custody request; excludes credentials and AbortSignal. */
	readonly requestSha256: string
}

export type DeliverySourceOperationRequestDto =
	| { readonly kind: 'publish'; readonly request: PublishDeliveryRevisionRequest; readonly intent: DeliveryPublicationIntentDto }
	| { readonly kind: 'pull-request'; readonly request: CreateDeliveryPullRequestRequest }
	| { readonly kind: 'merge'; readonly request: MergeDeliveryPullRequestRequest }

export async function deliverySourceOperationRequestSha256(
	value: DeliverySourceOperationRequestDto,
	source: DeliverySourceBindingDto,
	actor: DeliveryDelegatedActorDto,
): Promise<string> {
	const binding = parseDeliverySourceBinding(source)
	const attribution = parseDeliveryDelegatedActor(actor)
	if (value.kind === 'publish') {
		const request = parsePublishDeliveryRevisionRequest(value.request)
		const intent = parseDeliveryPublicationIntent(value.intent)
		if (request.publicationId !== intent.publication.publicationId || JSON.stringify(binding) !== JSON.stringify(intent.publication.source)) {
			throw new Error('source publication request binding mismatch')
		}
		return deliveryJsonSha256({ kind: value.kind, request, intent, source: binding, actor: attribution })
	}
	const request = value.kind === 'pull-request'
		? parseCreateDeliveryPullRequestRequest(value.request)
		: parseMergeDeliveryPullRequestRequest(value.request)
	if (JSON.stringify(binding) !== JSON.stringify(request.subject.revision.source)) throw new Error('source operation request binding mismatch')
	return deliveryJsonSha256({ kind: value.kind, request, source: binding, actor: attribution })
}

export type DeliverySourceOperationStatusDto =
	& DeliverySourceOperationIdentityDto
	& (
		| { readonly state: 'not-found' | 'pending' | 'indeterminate' }
		| { readonly state: 'failed'; readonly failureCode: string }
		| { readonly state: 'completed'; readonly operation: 'publish'; readonly result: DeliveryPublishedRevisionDto }
		| { readonly state: 'completed'; readonly operation: 'pull-request' | 'merge'; readonly result: DeliverySourceMutationResultDto }
	)

export function parseGetDeliverySourceOperationRequest(value: unknown): GetDeliverySourceOperationRequest {
	const data = deliveryObject(value, ['operationId'])
	return { operationId: deliveryIdentifier(data, 'operationId') }
}

export function parseDeliverySourceOperationIdentity(value: unknown): DeliverySourceOperationIdentityDto {
	const data = deliveryObject(value, ['operationId', 'source', 'actor', 'requestSha256'])
	return {
		operationId: deliveryIdentifier(data, 'operationId'),
		source: parseDeliverySourceBinding(Reflect.get(data, 'source')),
		actor: parseDeliveryDelegatedActor(Reflect.get(data, 'actor')),
		requestSha256: deliverySha256(data, 'requestSha256'),
	}
}

export function parseDeliverySourceOperationStatus(value: unknown): DeliverySourceOperationStatusDto {
	const data = deliveryObject(value, ['operationId', 'source', 'actor', 'requestSha256', 'state', 'operation', 'result', 'failureCode'])
	const identity = parseDeliverySourceOperationIdentity({
		operationId: Reflect.get(data, 'operationId'),
		source: Reflect.get(data, 'source'),
		actor: Reflect.get(data, 'actor'),
		requestSha256: Reflect.get(data, 'requestSha256'),
	})
	const state: unknown = Reflect.get(data, 'state')
	if (state === 'not-found' || state === 'pending' || state === 'indeterminate') {
		deliveryObject(data, ['operationId', 'source', 'actor', 'requestSha256', 'state'])
		return { ...identity, state }
	}
	if (state === 'failed') {
		deliveryObject(data, ['operationId', 'source', 'actor', 'requestSha256', 'state', 'failureCode'])
		return { ...identity, state, failureCode: deliveryIdentifier(data, 'failureCode') }
	}
	if (state !== 'completed') throw new Error('invalid source operation status')
	deliveryObject(data, ['operationId', 'source', 'actor', 'requestSha256', 'state', 'operation', 'result'])
	const operation: unknown = Reflect.get(data, 'operation')
	if (operation === 'publish') {
		const result = parseDeliveryPublishedRevision(Reflect.get(data, 'result'))
		if (
			result.operationId !== identity.operationId || JSON.stringify(result.revision.source) !== JSON.stringify(identity.source)
			|| JSON.stringify(result.actor) !== JSON.stringify(identity.actor)
		) throw new Error('source operation receipt identity mismatch')
		return { ...identity, state, operation, result }
	}
	if (operation === 'pull-request' || operation === 'merge') {
		const result = parseDeliverySourceMutationResult(Reflect.get(data, 'result'))
		if (result.operationId !== identity.operationId) throw new Error('source operation receipt identity mismatch')
		if ((operation === 'merge') !== (result.pullRequest.mergeCommitSha !== null)) throw new Error('source operation receipt merge state mismatch')
		return { ...identity, state, operation, result }
	}
	throw new Error('invalid source operation kind')
}

export function assertDeliverySourceOperationStatus(expected: DeliverySourceOperationIdentityDto, value: unknown): DeliverySourceOperationStatusDto {
	const status = parseDeliverySourceOperationStatus(value)
	const identity = parseDeliverySourceOperationIdentity(expected)
	if (
		status.operationId !== identity.operationId || status.requestSha256 !== identity.requestSha256
		|| JSON.stringify(status.source) !== JSON.stringify(identity.source) || JSON.stringify(status.actor) !== JSON.stringify(identity.actor)
	) {
		throw new Error('source operation recovery identity mismatch')
	}
	return status
}

/** The generic custody binding must exactly match the provider-specific source in trusted evidence. */
export function assertDeliverySourceDecisionBinding(source: DeliverySourceBindingDto, decision: DeliveryDecisionDto, decisionId: string): void {
	const subject = parseDeliveryDecision(decision).subject
	const identity = subject.kind === 'publish' ? subject.publication : subject.revision
	if (decision.decisionId !== decisionId || decision.outcome !== 'allowed') throw new Error('source mutation decision mismatch')
	if (JSON.stringify(parseDeliverySourceBinding(source)) !== JSON.stringify(identity.source)) throw new Error('source mutation binding mismatch')
}

export function assertDeliverySourceMutationDecision(
	request: CreateDeliveryPullRequestRequest | MergeDeliveryPullRequestRequest,
	source: DeliverySourceBindingDto,
	decision: DeliveryDecisionDto,
): void {
	assertDeliverySourceDecisionBinding(source, decision, request.decisionId)
	if (!sameDeliverySubject(request.subject, decision.subject)) throw new Error('source mutation decision subject mismatch')
}

export function parseCreateDeliveryPullRequestRequest(value: unknown): CreateDeliveryPullRequestRequest {
	const data = deliveryObject(value, ['operationId', 'decisionId', 'subject', 'title', 'body'])
	const subject = parseDeliveryAutomationSubject(Reflect.get(data, 'subject'))
	if (subject.kind !== 'pull-request') throw new Error('pull request subject required')
	const { baseRef, ref } = subject.revision.source
	if (!ref.startsWith('refs/heads/')) {
		throw new Error('pull request requires concrete branch refs')
	}
	if (baseRef === ref) throw new Error('pull request branches must differ')
	const body: unknown = Reflect.get(data, 'body')
	if (typeof body !== 'string' || body.length > 65536 || body.includes('\u0000')) throw new Error('invalid pull request body')
	return {
		operationId: deliveryIdentifier(data, 'operationId'),
		decisionId: deliveryIdentifier(data, 'decisionId'),
		subject,
		title: deliveryString(data, 'title', 256),
		body,
	}
}

export function parseMergeDeliveryPullRequestRequest(value: unknown): MergeDeliveryPullRequestRequest {
	const data = deliveryObject(value, ['operationId', 'decisionId', 'subject'])
	const subject = parseDeliveryAutomationSubject(Reflect.get(data, 'subject'))
	if (subject.kind !== 'merge') throw new Error('merge subject required')
	return {
		operationId: deliveryIdentifier(data, 'operationId'),
		decisionId: deliveryIdentifier(data, 'decisionId'),
		subject,
	}
}

export function parseDeliverySourceMutationResult(value: unknown): DeliverySourceMutationResultDto {
	const data = deliveryObject(value, ['operationId', 'revisionId', 'pullRequest'])
	return {
		operationId: deliveryIdentifier(data, 'operationId'),
		revisionId: deliveryIdentifier(data, 'revisionId'),
		pullRequest: parseDeliveryPullRequestEvidence(Reflect.get(data, 'pullRequest')),
	}
}

/** Refuse an upstream receipt that names another operation, revision, PR or commit chain. */
export function assertDeliverySourceMutationResult(
	request: CreateDeliveryPullRequestRequest | MergeDeliveryPullRequestRequest,
	value: unknown,
): DeliverySourceMutationResultDto {
	const result = parseDeliverySourceMutationResult(value)
	const { revision } = request.subject
	if (result.operationId !== request.operationId || result.revisionId !== revision.revisionId) throw new Error('source mutation identity mismatch')
	if (result.pullRequest.headCommitSha !== revision.commitSha || result.pullRequest.baseCommitSha !== revision.baseCommitSha) {
		throw new Error('source mutation commit mismatch')
	}
	if (request.subject.kind === 'merge') {
		if (result.pullRequest.number !== request.subject.pullRequest.number || result.pullRequest.mergeCommitSha === null) {
			throw new Error('source mutation merge receipt mismatch')
		}
	} else if (result.pullRequest.mergeCommitSha !== null) {
		throw new Error('source mutation PR already merged')
	}
	return result
}
