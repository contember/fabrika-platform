import { assertDeliverySourceObservation, parseDeliveryRegistrationIdentity, parseDeliverySourceBinding } from '@fabrika/control-contract'
import { createHash, timingSafeEqual } from 'node:crypto'
import { sourceAbortable } from './kernel-repository'
import { mutationFilePath, mutationObject, mutationText } from './mutation-codecs'
import { SourceMutationError } from './mutation-store'
import { readSourcePrivateJson, sourcePrivateKeyDigest, sourcePrivateOrigin, sourcePrivateResponse } from './private-http'
import { parseSourcePublishedArtifactRequest } from './published-artifact'
import type { SourcePublishedArtifactPort, SourcePublishedArtifactReceipt, SourcePublishedArtifactRequest } from './published-artifact'

export const SOURCE_PUBLISHED_ARTIFACT_PATH = '/private/published-artifacts/read'
const MAX_REQUEST_BYTES = 64 * 1024, MAX_RESPONSE_BYTES = 1024 * 1024, TIMEOUT_MS = 120_000

export function parseSourcePublishedArtifactReceipt(value: unknown, request: SourcePublishedArtifactRequest): SourcePublishedArtifactReceipt {
	const raw = mutationObject(value, ['sourceBindingId', 'revisionId', 'source', 'registration', 'commitSha', 'observation', 'files'])
	const source = parseDeliverySourceBinding(raw['source']), registration = parseDeliveryRegistrationIdentity(raw['registration'])
	if (
		raw['sourceBindingId'] !== request.sourceBindingId || raw['revisionId'] !== request.revisionId
		|| raw['commitSha'] !== request.subject.expectedCommitSha
		|| JSON.stringify(source) !== JSON.stringify(request.subject.revision.source)
		|| JSON.stringify(registration) !== JSON.stringify(request.subject.revision.registration)
	) throw new SourceMutationError('conflict')
	const observation = assertDeliverySourceObservation(source, registration, raw['observation'], request.subject.pullRequest.number)
	if (
		observation.currentBaseCommitSha !== request.subject.expectedCommitSha
		|| JSON.stringify(observation.pullRequest) !== JSON.stringify(request.subject.pullRequest)
	) throw new SourceMutationError('conflict')
	const listed = raw['files']
	if (!Array.isArray(listed) || listed.length === 0 || listed.length > 256) throw new SourceMutationError('refused')
	const files = listed.map((value: unknown) => {
		const file = mutationObject(value, ['path', 'content'])
		return {
			path: mutationFilePath(file['path']),
			content: file['content'] === null ? null : mutationText(file['content'], 256 * 1024, true),
		}
	})
	if (new Set(files.map(file => file.path)).size !== files.length) throw new SourceMutationError('refused')
	return {
		sourceBindingId: request.sourceBindingId,
		revisionId: request.revisionId,
		source,
		registration,
		commitSha: request.subject.expectedCommitSha,
		observation,
		files,
	}
}

export function attachSourcePublishedArtifacts(source: { fetch(request: Request): Promise<Response> }, options: {
	readonly port: SourcePublishedArtifactPort
	readonly readKey: string
	readonly otherPrivateKeys: readonly string[]
}): { fetch(request: Request): Promise<Response> } {
	const expected = sourcePrivateKeyDigest(options.readKey)
	if (options.otherPrivateKeys.some(key => timingSafeEqual(expected, sourcePrivateKeyDigest(key)))) {
		throw new Error('published artifact reads require a separate key')
	}
	return {
		async fetch(request) {
			const url = new URL(request.url)
			if (url.pathname !== SOURCE_PUBLISHED_ARTIFACT_PATH) return source.fetch(request)
			const authorization = request.headers.get('authorization') ?? ''
			const presented = createHash('sha256').update(authorization.startsWith('Bearer ') ? authorization.slice(7) : '').digest()
			if (!timingSafeEqual(expected, presented)) return sourcePrivateResponse({ error: { code: 'forbidden' } }, MAX_RESPONSE_BYTES, 401)
			if (url.search || request.method !== 'POST' || request.headers.get('content-type')?.split(';')[0]?.trim() !== 'application/json') {
				return sourcePrivateResponse({ error: { code: 'refused' } }, MAX_RESPONSE_BYTES, 400)
			}
			const signal = AbortSignal.any([request.signal, AbortSignal.timeout(TIMEOUT_MS)])
			try {
				const input = parseSourcePublishedArtifactRequest(await readSourcePrivateJson(request.body, signal, MAX_REQUEST_BYTES))
				return sourcePrivateResponse(await sourceAbortable(options.port.readPublishedArtifact(input, signal), signal), MAX_RESPONSE_BYTES)
			} catch (error) {
				const code = signal.aborted ? 'unavailable' : error instanceof SourceMutationError ? error.code : 'refused'
				return sourcePrivateResponse(
					{ error: { code } },
					MAX_RESPONSE_BYTES,
					code === 'forbidden' ? 403 : code === 'conflict' ? 409 : code === 'refused' ? 400 : 503,
				)
			}
		},
	}
}

export class HttpSourcePublishedArtifactClient implements SourcePublishedArtifactPort {
	private readonly origin: string
	constructor(
		private readonly options: {
			readonly baseUrl: string
			readonly readKey: string
			readonly fetch?: (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => Promise<Response>
		},
	) {
		this.origin = sourcePrivateOrigin(options.baseUrl)
		sourcePrivateKeyDigest(options.readKey)
	}
	async readPublishedArtifact(raw: SourcePublishedArtifactRequest, signal: AbortSignal): Promise<SourcePublishedArtifactReceipt> {
		const request = parseSourcePublishedArtifactRequest(raw), deadline = AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)])
		try {
			const response = await sourceAbortable(
				(this.options.fetch ?? fetch)(`${this.origin}${SOURCE_PUBLISHED_ARTIFACT_PATH}`, {
					method: 'POST',
					headers: { authorization: `Bearer ${this.options.readKey}`, 'content-type': 'application/json' },
					body: JSON.stringify(request),
					redirect: 'error',
					signal: deadline,
				}),
				deadline,
			)
			const value = await readSourcePrivateJson(response.body, deadline, MAX_RESPONSE_BYTES)
			if (!response.ok) {
				throw new SourceMutationError(
					response.status === 403 || response.status === 401 ? 'forbidden' : response.status === 409 ? 'conflict' : 'unavailable',
				)
			}
			return parseSourcePublishedArtifactReceipt(value, request)
		} catch (error) {
			throw error instanceof SourceMutationError ? error : new SourceMutationError('unavailable')
		}
	}
}
