import {
	DELIVERY_PUBLICATION_MAX_FILES,
	parseCreateDeliveryPullRequestRequest,
	parseDeliveryDecision,
	parseDeliveryDelegatedActor,
	parseDeliveryPublicationIntent,
	parseDeliveryRegistrationIdentity,
	parseDeliverySourceBinding,
	parseDeliverySourceMutationResult,
	parseDeliverySourceOperationIdentity,
	parseDeliveryTrustedSourceBundle,
	parseMergeDeliveryPullRequestRequest,
	parsePublishDeliveryRevisionRequest,
} from '@fabrika/control-contract'
import type {
	CreateDeliveryPullRequestRequest,
	DeliveryDecisionDto,
	DeliveryDelegatedActorDto,
	DeliveryPublicationIntentDto,
	DeliveryRegistrationIdentityDto,
	DeliverySourceBindingDto,
	DeliverySourceOperationIdentityDto,
	DeliveryTrustedSourceBundleDto,
	MergeDeliveryPullRequestRequest,
	PublishDeliveryRevisionRequest,
} from '@fabrika/control-contract'

export const SOURCE_PUBLISH_PATH = '/v2/builder/publish'
export const SOURCE_PULL_REQUEST_PATH = '/v2/builder/pull-request'
export const SOURCE_MERGE_PATH = '/v2/builder/merge'
export const SOURCE_MUTATION_STATUS_PATH = '/v2/builder/status'
export const SOURCE_OBSERVE_PATH = '/v2/builder/observe'
export const SOURCE_OBSERVATION_MAX_BYTES = 256 * 1024
export const SOURCE_MUTATION_MAX_BYTES = 4 * 1024 * 1024

export interface SourceMutationAuthorization {
	readonly sourceBinding: DeliverySourceBindingDto
	readonly decision: DeliveryDecisionDto
}

export interface SourcePullRequestRequest extends SourceMutationAuthorization, CreateDeliveryPullRequestRequest {}
export interface SourceMergeRequest extends SourceMutationAuthorization, MergeDeliveryPullRequestRequest {}

export interface SourcePublishRequest extends SourceMutationAuthorization, PublishDeliveryRevisionRequest {
	readonly intent: DeliveryPublicationIntentDto
	readonly trustedSourceBundle: DeliveryTrustedSourceBundleDto
}

export interface SourceOperationStatusRequest {
	readonly operation: DeliverySourceOperationIdentityDto
	readonly actor: DeliveryDelegatedActorDto
}

export interface SourceObservationRequest {
	readonly sourceBinding: DeliverySourceBindingDto
	readonly registration: DeliveryRegistrationIdentityDto
	readonly pullRequestNumber?: number
}

export function parseSourceObservationRequest(value: unknown): SourceObservationRequest {
	if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('invalid source observation request')
	const data = mutationObject(
		value,
		Reflect.has(value, 'pullRequestNumber')
			? ['sourceBinding', 'registration', 'pullRequestNumber']
			: ['sourceBinding', 'registration'],
	)
	const number = data['pullRequestNumber']
	if (number !== undefined && (typeof number !== 'number' || !Number.isSafeInteger(number) || number < 1)) throw new Error('invalid source PR number')
	return {
		sourceBinding: parseDeliverySourceBinding(data['sourceBinding']),
		registration: parseDeliveryRegistrationIdentity(data['registration']),
		...(typeof number === 'number' ? { pullRequestNumber: number } : {}),
	}
}

export function mutationObject(value: unknown, keys: readonly string[]): Record<string, unknown> {
	if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('invalid source mutation object')
	const entries = Object.entries(value)
	if (entries.length !== keys.length || entries.some(([key]) => !keys.includes(key))) throw new Error('invalid source mutation fields')
	return Object.fromEntries(entries)
}

export function mutationIdentifier(value: unknown): string {
	if (typeof value !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/.test(value)) throw new Error('invalid source mutation identifier')
	return value
}

export function mutationSha(value: unknown): string {
	if (typeof value !== 'string' || !/^[a-f0-9]{40}$/.test(value)) throw new Error('invalid source mutation SHA')
	return value
}

export function mutationText(value: unknown, maxBytes: number, allowEmpty = false): string {
	if (
		typeof value !== 'string' || (!allowEmpty && value.trim().length === 0) || value.includes('\0')
		|| new TextEncoder().encode(value).byteLength > maxBytes
		|| /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(value)
	) throw new Error('invalid source mutation text')
	return value
}

export function mutationFilePath(value: unknown): string {
	const path = mutationText(value, 500)
	if (
		!/^[A-Za-z0-9_.\-/]+$/.test(path)
		|| path.split('/').some((part) => ['', '.', '..', '.git'].includes(part.toLowerCase()))
		|| path.toLowerCase() === '.github' || path.toLowerCase() === '.github/workflows' || path.toLowerCase().startsWith('.github/workflows/')
	) throw new Error('invalid source file path')
	return path
}

export function mutationHasAsciiControl(value: string): boolean {
	return [...value].some((character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127)
}

export function parseSourcePullRequestRequest(value: unknown): SourcePullRequestRequest {
	const data = mutationObject(value, ['operationId', 'decisionId', 'subject', 'title', 'body', 'sourceBinding', 'decision'])
	mutationText(data['title'], 256)
	mutationText(data['body'], 16_384, true)
	const input = {
		...parseCreateDeliveryPullRequestRequest({
			operationId: data['operationId'],
			decisionId: data['decisionId'],
			subject: data['subject'],
			title: data['title'],
			body: data['body'],
		}),
		sourceBinding: parseDeliverySourceBinding(data['sourceBinding']),
		decision: parseDeliveryDecision(data['decision']),
	}
	mutationSha(input.subject.revision.commitSha)
	mutationSha(input.subject.revision.baseCommitSha)
	return input
}

export function parseSourceMergeRequest(value: unknown): SourceMergeRequest {
	const data = mutationObject(value, ['operationId', 'decisionId', 'subject', 'sourceBinding', 'decision'])
	const input = {
		...parseMergeDeliveryPullRequestRequest({ operationId: data['operationId'], decisionId: data['decisionId'], subject: data['subject'] }),
		sourceBinding: parseDeliverySourceBinding(data['sourceBinding']),
		decision: parseDeliveryDecision(data['decision']),
	}
	mutationSha(input.subject.revision.commitSha)
	mutationSha(input.subject.revision.baseCommitSha)
	return input
}

export function parseSourcePublishRequest(value: unknown): SourcePublishRequest {
	const data = mutationObject(value, ['operationId', 'decisionId', 'publicationId', 'sourceBinding', 'decision', 'intent', 'trustedSourceBundle'])
	const input = {
		...parsePublishDeliveryRevisionRequest({ operationId: data['operationId'], decisionId: data['decisionId'], publicationId: data['publicationId'] }),
		sourceBinding: parseDeliverySourceBinding(data['sourceBinding']),
		decision: parseDeliveryDecision(data['decision']),
		intent: parseDeliveryPublicationIntent(data['intent']),
		trustedSourceBundle: parseDeliveryTrustedSourceBundle(data['trustedSourceBundle']),
	}
	assertSupportedPublication(input)
	return input
}

function assertSupportedPublication(input: SourcePublishRequest): void {
	const { publication, commit } = input.intent
	mutationSha(publication.expectedBaseCommitSha)
	if (publication.expectedHeadCommitSha !== null) mutationSha(publication.expectedHeadCommitSha)
	mutationText(commit.message, 16_384)
	mutationText(commit.author.name, 200)
	mutationText(commit.author.email, 254)
	if (
		JSON.stringify(commit.author) !== JSON.stringify(commit.committer)
		|| mutationHasAsciiControl(commit.author.name)
		|| !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.000Z$/.test(new Date(commit.author.timestamp * 1000).toISOString())
	) {
		throw new Error('unsupported source commit identity')
	}
	const files = [...input.intent.modelFiles, ...input.trustedSourceBundle.compiledFiles]
	if (files.length === 0 || files.length > DELIVERY_PUBLICATION_MAX_FILES || new Set(files.map((file) => file.path)).size !== files.length) {
		throw new Error('unsupported source file count')
	}
	let totalBytes = 0
	for (const file of files) {
		mutationFilePath(file.path)
		if (file.content === null) continue
		mutationText(file.content, 64 * 1024, true)
		for (const character of file.content) {
			const code = character.charCodeAt(0)
			if ((code < 32 && ![9, 10, 13].includes(code)) || code === 127) throw new Error('unsupported source file content')
		}
		totalBytes += new TextEncoder().encode(file.content).byteLength
	}
	if (totalBytes > 256 * 1024 || files.some((file) => files.some((other) => other.path.startsWith(`${file.path}/`)))) {
		throw new Error('unsupported source file bundle')
	}
}

export function parseSourceOperationStatusRequest(value: unknown): SourceOperationStatusRequest {
	const data = mutationObject(value, ['operation', 'actor'])
	return { operation: parseDeliverySourceOperationIdentity(data['operation']), actor: parseDeliveryDelegatedActor(data['actor']) }
}

export { parseDeliverySourceMutationResult }
