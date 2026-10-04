import { deliveryJsonSha256 } from './delivery-digest.js'
import {
	deliveryCommit,
	deliverySha256,
	parseDeliveryDecision,
	parseDeliveryDelegatedActor,
	parseDeliveryPublicationIdentity,
	parseDeliveryRegistrationIdentity,
	parseDeliveryRevision,
	parseDeliverySourceBinding,
	sameDeliverySubject,
} from './delivery-evidence.js'
import type {
	DeliveryDecisionDto,
	DeliveryDelegatedActorDto,
	DeliveryPublicationIdentityDto,
	DeliveryRegistrationIdentityDto,
	DeliveryRevisionDto,
	DeliverySourceBindingDto,
} from './delivery-evidence.js'
import { deliveryIdentifier, deliveryInteger, deliveryObject, deliveryString, deliveryVersion } from './delivery-policy.js'

export const DELIVERY_PUBLICATION_MAX_FILES = 256
export const DELIVERY_PUBLICATION_MAX_FILE_BYTES = 65536
export const DELIVERY_PUBLICATION_MAX_TOTAL_BYTES = 262144
export const DELIVERY_COMPILER_MAX_REQUEST_BYTES = 65536 + 8192

export interface CreateDeliveryPublicationRequest {
	readonly operationId: string
	readonly sourceBindingId: string
	readonly revisionId: string
	/** Full immutable builder revision identity (plan and files), verified by Control's trusted resolver. */
	readonly revisionDigest: string
	readonly modelFiles: readonly DeliveryModelFileChangeDto[]
	readonly commitMessage: string
}

export interface DeliveryPublicationDto {
	readonly operationId: string
	readonly revisionDigest: string
	readonly publication: DeliveryPublicationIdentityDto
}

export function parseCreateDeliveryPublicationRequest(value: unknown): CreateDeliveryPublicationRequest {
	const data = deliveryObject(value, ['operationId', 'sourceBindingId', 'revisionId', 'revisionDigest', 'modelFiles', 'commitMessage'])
	return {
		operationId: deliveryIdentifier(data, 'operationId'),
		sourceBindingId: deliveryIdentifier(data, 'sourceBindingId'),
		revisionId: deliveryIdentifier(data, 'revisionId'),
		revisionDigest: deliverySha256(data, 'revisionDigest'),
		modelFiles: parseFiles(Reflect.get(data, 'modelFiles')),
		commitMessage: parseCommitMessage(Reflect.get(data, 'commitMessage')),
	}
}

export function parseDeliveryPublication(value: unknown): DeliveryPublicationDto {
	const data = deliveryObject(value, ['operationId', 'revisionDigest', 'publication'])
	return {
		operationId: deliveryIdentifier(data, 'operationId'),
		revisionDigest: deliverySha256(data, 'revisionDigest'),
		publication: parseDeliveryPublicationIdentity(Reflect.get(data, 'publication')),
	}
}

/** Input digest for idempotency binding; it cannot reconstruct the full builder revision digest. */
export async function deliveryModelRevisionSha256(modelFiles: readonly DeliveryModelFileChangeDto[]): Promise<string> {
	return deliveryJsonSha256(parseFiles(modelFiles))
}

export interface DeliverySourceFileDto {
	readonly path: string
	readonly content: string
}

export interface DeliveryModelFileChangeDto {
	readonly path: string
	readonly content: string | null
}

export interface DeliveryCommitIdentityDto {
	readonly name: string
	readonly email: string
	readonly timestamp: number
}

export interface DeliveryCommitMetadataDto {
	readonly message: string
	readonly author: DeliveryCommitIdentityDto
	readonly committer: DeliveryCommitIdentityDto
}

/** Constructed by Control from the model output and persisted immutable intent. */
export interface DeliveryPublicationIntentDto {
	readonly publication: DeliveryPublicationIdentityDto
	readonly modelFiles: readonly DeliveryModelFileChangeDto[]
	readonly commit: DeliveryCommitMetadataDto
}

/** Trusted compiler output and its exact model-write allowlist; never accepted on public RPC. */
export interface DeliveryTrustedSourceBundleDto {
	readonly version: 1
	readonly bundleId: string
	readonly source: DeliverySourceBindingDto
	readonly registration: DeliveryRegistrationIdentityDto
	readonly modelPaths: readonly string[]
	readonly compiledFiles: readonly DeliverySourceFileDto[]
	readonly sha256: string
}

/** Reference to a Control-owned immutable publication, not a client-supplied file/allowlist bundle. */
export interface PublishDeliveryRevisionRequest {
	readonly operationId: string
	readonly decisionId: string
	readonly publicationId: string
}

export interface DeliveryPublishedRevisionDto {
	readonly operationId: string
	readonly decisionId: string
	readonly publicationId: string
	readonly actor: DeliveryDelegatedActorDto
	readonly intentSha256: string
	readonly trustedConfigSha256: string
	readonly parentCommitSha: string
	readonly revision: DeliveryRevisionDto
}

export function parsePublishDeliveryRevisionRequest(value: unknown): PublishDeliveryRevisionRequest {
	const data = deliveryObject(value, ['operationId', 'decisionId', 'publicationId'])
	return {
		operationId: deliveryIdentifier(data, 'operationId'),
		decisionId: deliveryIdentifier(data, 'decisionId'),
		publicationId: deliveryIdentifier(data, 'publicationId'),
	}
}

/** Bind the custody input to trusted evidence; current policy/time checks are still required. */
export function assertDeliveryPublicationDecision(
	request: PublishDeliveryRevisionRequest,
	intent: DeliveryPublicationIntentDto,
	source: DeliverySourceBindingDto,
	value: DeliveryDecisionDto,
): void {
	const decision = parseDeliveryDecision(value)
	const publication = parseDeliveryPublicationIntent(intent).publication
	if (request.decisionId !== decision.decisionId || request.publicationId !== publication.publicationId || decision.outcome !== 'allowed') {
		throw new Error('publication decision identity mismatch')
	}
	if (!sameDeliverySubject(decision.subject, { kind: 'publish', publication })) throw new Error('publication decision intent mismatch')
	if (JSON.stringify(parseDeliverySourceBinding(source)) !== JSON.stringify(publication.source)) {
		throw new Error('publication decision source mismatch')
	}
}

export function parseDeliveryPublicationIntent(value: unknown): DeliveryPublicationIntentDto {
	const data = deliveryObject(value, ['publication', 'modelFiles', 'commit'])
	const commit = deliveryObject(Reflect.get(data, 'commit'), ['message', 'author', 'committer'])
	const message = parseCommitMessage(Reflect.get(commit, 'message'))
	return {
		publication: parseDeliveryPublicationIdentity(Reflect.get(data, 'publication')),
		modelFiles: parseFiles(Reflect.get(data, 'modelFiles')),
		commit: {
			message,
			author: parseCommitIdentity(Reflect.get(commit, 'author')),
			committer: parseCommitIdentity(Reflect.get(commit, 'committer')),
		},
	}
}

export function parseDeliveryTrustedSourceBundle(value: unknown): DeliveryTrustedSourceBundleDto {
	const data = deliveryObject(value, ['version', 'bundleId', 'source', 'registration', 'modelPaths', 'compiledFiles', 'sha256'])
	deliveryVersion(data)
	const paths: unknown = Reflect.get(data, 'modelPaths')
	if (!Array.isArray(paths) || paths.length > DELIVERY_PUBLICATION_MAX_FILES) throw new Error('invalid model allowlist')
	const modelPaths = paths.map((path: unknown) => parsePath(path)).sort()
	assertDistinctFilePaths(modelPaths)
	const compiledFiles = parseFiles(Reflect.get(data, 'compiledFiles')).map((file): DeliverySourceFileDto => {
		if (file.content === null) throw new Error('compiled source cannot delete files')
		return { path: file.path, content: file.content }
	})
	if (modelPaths.some((path) => compiledFiles.some((file) => pathsCollide(path, file.path)))) {
		throw new Error('model allowlist overlaps trusted compiled source')
	}
	const source = parseDeliverySourceBinding(Reflect.get(data, 'source'))
	const registration = parseDeliveryRegistrationIdentity(Reflect.get(data, 'registration'))
	if (source.provider !== registration.provider) throw new Error('delivery source provider mismatch')
	return {
		version: 1,
		bundleId: deliveryIdentifier(data, 'bundleId'),
		source,
		registration,
		modelPaths,
		compiledFiles,
		sha256: deliverySha256(data, 'sha256'),
	}
}

/** SHA-256 of the canonical parsed bundle, excluding its sha256 field. */
export async function deliveryTrustedSourceBundleSha256(value: DeliveryTrustedSourceBundleDto): Promise<string> {
	const { sha256: _sha256, ...bundle } = parseDeliveryTrustedSourceBundle(value)
	return deliveryJsonSha256(bundle)
}

/** The digest excludes only intentSha256; source, registration, files and commit metadata are included. */
export async function deliveryPublicationIntentSha256(value: DeliveryPublicationIntentDto): Promise<string> {
	const intent = parseDeliveryPublicationIntent(value)
	const { intentSha256: _intentSha256, ...publication } = intent.publication
	return deliveryJsonSha256({ publication, modelFiles: intent.modelFiles, commit: intent.commit })
}

/** The bundle must come from trusted custody storage/authenticated Control, not the model/client. */
export async function assertDeliveryPublicationIntent(
	value: DeliveryPublicationIntentDto,
	trustedValue: DeliveryTrustedSourceBundleDto,
): Promise<DeliveryPublicationIntentDto> {
	const intent = parseDeliveryPublicationIntent(value)
	const bundle = parseDeliveryTrustedSourceBundle(trustedValue)
	if (JSON.stringify(intent.publication.source) !== JSON.stringify(bundle.source)) throw new Error('publication source binding mismatch')
	if (JSON.stringify(intent.publication.registration) !== JSON.stringify(bundle.registration)) throw new Error('publication registration mismatch')
	if (bundle.sha256 !== intent.publication.trustedConfigSha256 || await deliveryTrustedSourceBundleSha256(bundle) !== bundle.sha256) {
		throw new Error('publication trusted config digest mismatch')
	}
	if (await deliveryPublicationIntentSha256(intent) !== intent.publication.intentSha256) throw new Error('publication intent digest mismatch')
	if (intent.modelFiles.some((file) => !bundle.modelPaths.includes(file.path))) throw new Error('publication model path is not authorized')
	assertDistinctFilePaths([...intent.modelFiles, ...bundle.compiledFiles].map((file) => file.path))
	assertFileBudget([...intent.modelFiles, ...bundle.compiledFiles])
	return intent
}

export function parseDeliveryPublishedRevision(value: unknown): DeliveryPublishedRevisionDto {
	const data = deliveryObject(value, [
		'operationId',
		'decisionId',
		'publicationId',
		'actor',
		'intentSha256',
		'trustedConfigSha256',
		'parentCommitSha',
		'revision',
	])
	return {
		operationId: deliveryIdentifier(data, 'operationId'),
		decisionId: deliveryIdentifier(data, 'decisionId'),
		publicationId: deliveryIdentifier(data, 'publicationId'),
		actor: parseDeliveryDelegatedActor(Reflect.get(data, 'actor')),
		intentSha256: deliverySha256(data, 'intentSha256'),
		trustedConfigSha256: deliverySha256(data, 'trustedConfigSha256'),
		parentCommitSha: deliveryCommit(data, 'parentCommitSha'),
		revision: parseDeliveryRevision(Reflect.get(data, 'revision')),
	}
}

export function assertDeliveryPublishedRevision(
	request: PublishDeliveryRevisionRequest,
	intent: DeliveryPublicationIntentDto,
	actor: DeliveryDelegatedActorDto,
	value: unknown,
): DeliveryPublishedRevisionDto {
	const result = parseDeliveryPublishedRevision(value)
	const publication = parseDeliveryPublicationIntent(intent).publication
	if (
		result.operationId !== request.operationId || result.decisionId !== request.decisionId
		|| result.publicationId !== request.publicationId || result.publicationId !== publication.publicationId
		|| result.revision.revisionId !== publication.revisionId || JSON.stringify(result.actor) !== JSON.stringify(parseDeliveryDelegatedActor(actor))
	) throw new Error('publication receipt identity mismatch')
	if (result.intentSha256 !== publication.intentSha256 || result.trustedConfigSha256 !== publication.trustedConfigSha256) {
		throw new Error('publication receipt digest mismatch')
	}
	if (
		JSON.stringify(result.revision.source) !== JSON.stringify(publication.source)
		|| JSON.stringify(result.revision.registration) !== JSON.stringify(publication.registration)
	) throw new Error('publication receipt source or registration mismatch')
	if (
		result.revision.baseCommitSha !== publication.expectedBaseCommitSha
		|| result.parentCommitSha !== (publication.expectedHeadCommitSha ?? publication.expectedBaseCommitSha)
	) throw new Error('publication receipt parent commit mismatch')
	return result
}

function parseCommitIdentity(value: unknown): DeliveryCommitIdentityDto {
	const data = deliveryObject(value, ['name', 'email', 'timestamp'])
	const name = deliveryString(data, 'name', 128)
	const email = deliveryString(data, 'email', 254)
	assertUtf8Text(name)
	assertUtf8Text(email)
	if (/[<>]/.test(name) || !/^[^\s<>@]+@[^\s<>@]+$/.test(email)) throw new Error('invalid commit identity')
	return { name, email, timestamp: deliveryInteger(data, 'timestamp') }
}

function parsePath(value: unknown): string {
	if (typeof value !== 'string' || value.length > 500 || !/^[A-Za-z0-9._/-]+$/.test(value)) throw new Error('invalid source path')
	if (
		value.split('/').some((part) => part === '' || part === '.' || part === '..' || part.toLowerCase() === '.git')
		|| value.toLowerCase() === '.github' || value.toLowerCase() === '.github/workflows' || value.toLowerCase().startsWith('.github/workflows/')
	) {
		throw new Error('unsafe source path')
	}
	return value
}

function parseFiles(value: unknown): readonly DeliveryModelFileChangeDto[] {
	if (!Array.isArray(value) || value.length > DELIVERY_PUBLICATION_MAX_FILES) throw new Error('invalid source files')
	const files = value.map((entry: unknown): DeliveryModelFileChangeDto => {
		const data = deliveryObject(entry, ['path', 'content'])
		const content: unknown = Reflect.get(data, 'content')
		if (content !== null) {
			if (typeof content !== 'string') throw new Error('invalid source file content')
			assertUtf8Text(content)
			for (const character of content) {
				const code = character.charCodeAt(0)
				if ((code < 32 && code !== 9 && code !== 10 && code !== 13) || code === 127) throw new Error('invalid source file content')
			}
		}
		return { path: parsePath(Reflect.get(data, 'path')), content }
	}).sort((left, right) => left.path < right.path ? -1 : left.path > right.path ? 1 : 0)
	assertDistinctFilePaths(files.map((file) => file.path))
	assertFileBudget(files)
	return files
}

function assertFileBudget(files: readonly DeliveryModelFileChangeDto[]): void {
	if (files.length > DELIVERY_PUBLICATION_MAX_FILES) throw new Error('too many publication files')
	let total = 0
	for (const file of files) {
		const bytes = file.content === null ? 0 : new TextEncoder().encode(file.content).byteLength
		if (bytes > DELIVERY_PUBLICATION_MAX_FILE_BYTES) throw new Error('publication file too large')
		total += bytes
	}
	if (total > DELIVERY_PUBLICATION_MAX_TOTAL_BYTES) throw new Error('publication source too large')
}

function parseCommitMessage(value: unknown): string {
	if (typeof value !== 'string' || value.trim().length === 0) throw new Error('invalid commit message')
	assertUtf8Text(value)
	if (new TextEncoder().encode(value).byteLength > 4096) throw new Error('invalid commit message')
	return value
}

function assertUtf8Text(value: string): void {
	if (value.includes('\u0000') || /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(value)) {
		throw new Error('invalid source UTF-8 text')
	}
}

function pathsCollide(left: string, right: string): boolean {
	return left === right || left.startsWith(`${right}/`) || right.startsWith(`${left}/`)
}

function assertDistinctFilePaths(paths: readonly string[]): void {
	if (new Set(paths).size !== paths.length) throw new Error('duplicate source file path')
	if (paths.some((path, index) => paths.slice(index + 1).some((other) => pathsCollide(path, other)))) {
		throw new Error('ancestor source file collision')
	}
}
