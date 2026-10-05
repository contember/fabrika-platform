import {
	parseFabrikaManifest,
	parseZeropsCandidateEnrollment,
	parseZeropsCandidateKernel,
	parseZeropsRuntimePreviewPlacementBinding,
	parseZeropsRuntimeRolePlacementBinding,
	parseZeropsRuntimeRoleSourceIdentity,
	parseZeropsTrustedEnvironmentContract,
	planZeropsRuntimePlacement,
	zeropsRuntimePlacementSourceIdentity,
} from '@fabrika/provider-zerops'
import type { ZeropsRuntimePlacementOptions, ZeropsRuntimePlacementState, ZeropsRuntimeRolePlacementBinding } from '@fabrika/provider-zerops'
import type { ZeropsRuntimeUploadInput, ZeropsRuntimeUploadReceipt, ZeropsTrustedRuntimeUploadReceipt } from '@fabrika/provider-zerops'
import { createHash, timingSafeEqual } from 'node:crypto'
import { parseZeropsAuthorityInspectionInput } from './authority-inspection'
import { sourceAbortable } from './kernel-repository'
import { mutationIdentifier, mutationObject } from './mutation-codecs'
import { SourceMutationError } from './mutation-store'
import { parseZeropsPrepareArtifactRequest, parseZeropsPreparedArtifactReceipt } from './prepared-artifact'
import type { ZeropsPreparedArtifactPort } from './prepared-artifact'
import { parseZeropsPreparedSelectionCandidate } from './prepared-candidate'
import type { createZeropsPreparedCandidateRegistry, ZeropsPreparedCandidateLookup, ZeropsSelectedUpstreamLookup } from './prepared-candidate'
import { readSourcePrivateJson, sourcePrivateKeyDigest, sourcePrivateResponse } from './private-http'
import type { ZeropsPublishedRuntimeArtifactPort } from './published-runtime'
import { safeRepositoryPath } from './tar'
import type { ZeropsRegisteredData } from './trusted-preview'

export const ZEROPS_PREPARED_ARTIFACT_PATH = '/private/zerops/prepared-artifacts'
export const ZEROPS_PREPARED_ARTIFACT_REQUEST_MAX_BYTES = 64 * 1024
// JSON can expand each byte sixfold: migration, compiler file index, descriptor, allocation, plus bounded scalar metadata.
export const ZEROPS_PREPARED_ARTIFACT_RESPONSE_MAX_BYTES = 6 * (3 * 256 * 1024 + 48 * 1024) + 64 * 1024
const TIMEOUT_MS = 120_000

function candidateLookup(value: unknown): ZeropsPreparedCandidateLookup {
	const raw = mutationObject(value, ['appId', 'env', 'revisionId', 'sourceGeneration', 'migrationSha256'])
	return {
		appId: mutationIdentifier(raw['appId']),
		env: mutationIdentifier(raw['env']),
		revisionId: mutationIdentifier(raw['revisionId']),
		sourceGeneration: digest(raw['sourceGeneration']),
		migrationSha256: digest(raw['migrationSha256']),
	}
}

function selectedUpstream(value: unknown): ZeropsSelectedUpstreamLookup {
	const raw = mutationObject(value, ['appId', 'env', 'upstream']), upstream = raw['upstream']
	if (typeof upstream !== 'string' || !/^[a-z0-9]{1,25}:8080$/.test(upstream)) throw new SourceMutationError('refused')
	return { appId: mutationIdentifier(raw['appId']), env: mutationIdentifier(raw['env']), upstream }
}

function digest(value: unknown): string {
	if (typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value)) throw new SourceMutationError('refused')
	return value
}
function key(value: string): Buffer {
	return sourcePrivateKeyDigest(value)
}
async function json(body: ReadableStream<Uint8Array> | null, signal: AbortSignal): Promise<unknown> {
	return readSourcePrivateJson(body, signal, ZEROPS_PREPARED_ARTIFACT_REQUEST_MAX_BYTES)
}
function response(value: unknown, status = 200): Response {
	return sourcePrivateResponse(value, ZEROPS_PREPARED_ARTIFACT_RESPONSE_MAX_BYTES, status)
}
function state(value: unknown): ZeropsRuntimePlacementState {
	const raw = mutationObject(value, [
		'attemptId',
		'trustedProjectId',
		'executionProjectId',
		'trustedServiceId',
		'postgresServiceId',
		'generatedServiceId',
		'trustedVersionId',
		'generatedVersionId',
		'processIds',
		'userDataProcesses',
	])
	const processIds = raw['processIds'], processes = raw['userDataProcesses']
	if (!Array.isArray(processIds) || !Array.isArray(processes) || processIds.length > 100 || processes.length > 100) {
		throw new SourceMutationError('refused')
	}
	const version = (value: unknown) => value === '' ? '' : mutationIdentifier(value)
	return {
		attemptId: mutationIdentifier(raw['attemptId']),
		trustedProjectId: mutationIdentifier(raw['trustedProjectId']),
		executionProjectId: mutationIdentifier(raw['executionProjectId']),
		trustedServiceId: mutationIdentifier(raw['trustedServiceId']),
		postgresServiceId: mutationIdentifier(raw['postgresServiceId']),
		generatedServiceId: mutationIdentifier(raw['generatedServiceId']),
		trustedVersionId: version(raw['trustedVersionId']),
		generatedVersionId: version(raw['generatedVersionId']),
		processIds: processIds.map(mutationIdentifier),
		userDataProcesses: processes.map((value: unknown) => {
			const process = mutationObject(value, ['id', 'actionName', 'serviceStackId'])
			if (process['actionName'] !== 'stack.updateUserData') throw new SourceMutationError('refused')
			return { id: mutationIdentifier(process['id']), actionName: 'stack.updateUserData', serviceStackId: mutationIdentifier(process['serviceStackId']) }
		}),
	}
}

export function attachZeropsPreparedArtifacts(source: { fetch(request: Request): Promise<Response> }, options: {
	readonly port: ZeropsPreparedArtifactPort
	readonly provisioningKey: string
	readonly mutationRpcKey: string
	readonly candidates?: ReturnType<typeof createZeropsPreparedCandidateRegistry>
	readonly publishedRuntime?: ZeropsPublishedRuntimeArtifactPort
}): { fetch(request: Request): Promise<Response> } {
	const expected = key(options.provisioningKey)
	if (timingSafeEqual(expected, key(options.mutationRpcKey))) throw new Error('prepared artifacts require a separate provisioning key')
	return {
		async fetch(request) {
			const url = new URL(request.url)
			if (!url.pathname.startsWith(`${ZEROPS_PREPARED_ARTIFACT_PATH}/`)) return source.fetch(request)
			const authorization = request.headers.get('authorization') ?? ''
			const presented = createHash('sha256').update(authorization.startsWith('Bearer ') ? authorization.slice(7) : '').digest()
			if (!timingSafeEqual(expected, presented)) return response({ error: { code: 'forbidden' } }, 401)
			if (url.search || request.method !== 'POST' || request.headers.get('content-type')?.split(';')[0]?.trim() !== 'application/json') {
				return response(
					{ error: { code: 'refused' } },
					400,
				)
			}
			const signal = AbortSignal.any([request.signal, AbortSignal.timeout(TIMEOUT_MS)])
			try {
				const raw = await json(request.body, signal), action = url.pathname.slice(ZEROPS_PREPARED_ARTIFACT_PATH.length + 1)
				if (action === 'prepare') return response(await sourceAbortable(options.port.prepare(parseZeropsPrepareArtifactRequest(raw), signal), signal))
				if (action === 'inspect') return response(await sourceAbortable(options.port.inspect(parseZeropsPrepareArtifactRequest(raw), signal), signal))
				if (action === 'selected-upstream') {
					if (!options.candidates) throw new SourceMutationError('unavailable')
					return response(await options.candidates.resolveSelectedUpstream(selectedUpstream(raw), signal))
				}
				if (action === 'candidate' || action === 'probe-input') {
					if (!options.candidates) throw new SourceMutationError('unavailable')
					const lookup = candidateLookup(raw)
					if (action === 'candidate') return response(await options.candidates.resolveCandidate(lookup, signal))
					const input = await options.candidates.resolveProbeInput(lookup, signal)
					const candidate = await options.candidates.resolveCandidate(lookup, signal)
					return response({
						placement: candidate.placement,
						state: input.state,
						manifest: await options.candidates.resolveManifest(input.plan.sourceIdentity, input.plan.runtimeRoles.allocationSha256, signal),
					})
				}
				if (action === 'record-candidate' || action === 'probe-registration') {
					if (!options.candidates) throw new SourceMutationError('unavailable')
					const input = mutationObject(raw, ['sourceIdentity', 'allocationSha256', 'state'])
					const plan = await options.candidates.resolvePlan(
						parseZeropsRuntimeRoleSourceIdentity(input['sourceIdentity']),
						digest(input['allocationSha256']),
						signal,
					)
					const selected = state(input['state'])
					if (action === 'probe-registration') return response(await options.candidates.resolveProbeRegistration({ plan, state: selected, signal }))
					await options.candidates.recordCandidate({ plan, state: selected, signal })
					return response({ state: 'recorded' })
				}
				const fields = action === 'install'
					? ['sourceIdentity', 'allocationSha256', 'state', 'schema']
					: action === 'upload'
					? ['sourceIdentity', 'allocationSha256', 'state', 'role', 'runId', 'appVersionId', 'uploadUrl', 'descriptorSha256']
					: ['sourceIdentity', 'allocationSha256']
				const input = mutationObject(raw, fields),
					identity = parseZeropsRuntimeRoleSourceIdentity(input['sourceIdentity']),
					allocationSha256 = digest(input['allocationSha256'])
				const port = identity.kind === 'preview' ? options.port : options.publishedRuntime
				if (port === undefined) throw new SourceMutationError('unavailable')
				const binding = await sourceAbortable<ZeropsRuntimeRolePlacementBinding>(port.resolveBinding(identity, allocationSha256, signal), signal)
				if (action === 'binding') return response(binding)
				if (action === 'registration') return response(await port.resolveDataRegistration(identity, allocationSha256, signal))
				if (action === 'authority-inspection' || action === 'trusted-environment') {
					const preparedIdentity = identity.kind === 'preview'
						? identity
						: (await options.publishedRuntime?.resolveRegistration(identity, allocationSha256, signal))?.preparedSourceIdentity
					if (preparedIdentity === undefined) throw new SourceMutationError('unavailable')
					return response(
						action === 'authority-inspection'
							? await options.port.resolveAuthorityInspection(preparedIdentity, allocationSha256, signal)
							: await options.port.resolveTrustedEnvironment(preparedIdentity, allocationSha256, signal),
					)
				}
				const manifest = await sourceAbortable(port.resolveManifest(identity, allocationSha256, signal), signal)
				if (action === 'manifest') return response(manifest)
				const plan = planZeropsRuntimePlacement(manifest, binding), selected = state(input['state'])
				if (action === 'install') {
					if (JSON.stringify(input['schema']) !== JSON.stringify(manifest.app.schema ?? null)) throw new SourceMutationError('forbidden')
					return response(await sourceAbortable(port.installData({ plan, state: selected, schema: manifest.app.schema, signal }), signal))
				}
				if (
					action !== 'upload' || (input['role'] !== 'trusted' && input['role'] !== 'generated') || typeof input['uploadUrl'] !== 'string'
				) throw new SourceMutationError('refused')
				return response(
					await sourceAbortable(
						port.upload({
							plan,
							state: selected,
							role: input['role'],
							source: { runId: mutationIdentifier(input['runId']), repository: plan.repository, sourceIdentity: identity },
							appVersionId: mutationIdentifier(input['appVersionId']),
							uploadUrl: input['uploadUrl'],
							descriptorSha256: digest(input['descriptorSha256']),
							signal,
						}),
						signal,
					),
				)
			} catch (error) {
				const code = signal.aborted ? 'unavailable' : error instanceof SourceMutationError ? error.code : 'refused'
				return response({ error: { code } }, code === 'forbidden' ? 403 : code === 'conflict' || code === 'busy' ? 409 : code === 'refused' ? 400 : 503)
			}
		},
	}
}

export class HttpZeropsPreparedArtifactClient implements Omit<ZeropsPreparedArtifactPort, 'resolvePreparedReceipt' | 'resolveCandidateProbe'> {
	private readonly origin: string
	constructor(
		private readonly options: {
			readonly baseUrl: string
			readonly provisioningKey: string
			readonly fetch?: (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => Promise<Response>
		},
	) {
		const url = new URL(options.baseUrl)
		if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
			throw new Error('invalid prepared-artifact Source URL')
		}
		key(options.provisioningKey)
		this.origin = url.origin
	}
	private async call(action: string, input: unknown, signal: AbortSignal): Promise<unknown> {
		const deadline = AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)])
		try {
			const body = JSON.stringify(input)
			if (Buffer.byteLength(body) > ZEROPS_PREPARED_ARTIFACT_REQUEST_MAX_BYTES) throw new SourceMutationError('refused')
			const result = await sourceAbortable(
				(this.options.fetch ?? fetch)(`${this.origin}${ZEROPS_PREPARED_ARTIFACT_PATH}/${action}`, {
					method: 'POST',
					headers: { authorization: `Bearer ${this.options.provisioningKey}`, 'content-type': 'application/json' },
					body,
					redirect: 'error',
					signal: deadline,
				}),
				deadline,
			)
			if (result.status >= 300 && result.status < 400) {
				void result.body?.cancel()
				throw new SourceMutationError('outcome-unknown')
			}
			const value = await readSourcePrivateJson(result.body, deadline, ZEROPS_PREPARED_ARTIFACT_RESPONSE_MAX_BYTES)
			if (!result.ok) {
				const error = mutationObject(mutationObject(value, ['error'])['error'], ['code']), code = error['code']
				if (
					code === 'forbidden' || code === 'refused' || code === 'conflict' || code === 'busy' || code === 'unavailable' || code === 'outcome-unknown'
				) throw new SourceMutationError(code)
				throw new SourceMutationError('unavailable')
			}
			return value
		} catch (error) {
			throw error instanceof SourceMutationError ? error : new SourceMutationError('outcome-unknown')
		}
	}
	async prepare(request: Parameters<ZeropsPreparedArtifactPort['prepare']>[0], signal: AbortSignal) {
		const receipt = parseZeropsPreparedArtifactReceipt(await this.call('prepare', parseZeropsPrepareArtifactRequest(request), signal))
		if (JSON.stringify(receipt.request) !== JSON.stringify(parseZeropsPrepareArtifactRequest(request))) throw new SourceMutationError('conflict')
		return receipt
	}
	async recordCandidate(input: Parameters<NonNullable<ZeropsRuntimePlacementOptions['recordCandidate']>>[0]): Promise<void> {
		const raw = mutationObject(
			await this.call('record-candidate', {
				sourceIdentity: input.plan.sourceIdentity,
				allocationSha256: input.plan.runtimeRoles.allocationSha256,
				state: input.state,
			}, input.signal),
			['state'],
		)
		if (raw['state'] !== 'recorded') throw new SourceMutationError('refused')
	}
	async resolveCandidate(request: ZeropsPreparedCandidateLookup, signal: AbortSignal) {
		const lookup = candidateLookup(request), candidate = parseZeropsPreparedSelectionCandidate(await this.call('candidate', lookup, signal))
		if (
			candidate.placement.appId !== lookup.appId || candidate.placement.env !== lookup.env
			|| candidate.placement.runtimeRoles.revisionId !== lookup.revisionId || candidate.sourceGeneration !== lookup.sourceGeneration
			|| candidate.migrationSha256 !== lookup.migrationSha256
		) throw new SourceMutationError('conflict')
		return candidate
	}
	async resolveSelectedUpstream(request: ZeropsSelectedUpstreamLookup, signal: AbortSignal) {
		const lookup = selectedUpstream(request), candidate = parseZeropsPreparedSelectionCandidate(await this.call('selected-upstream', lookup, signal))
		if (
			candidate.placement.appId !== lookup.appId || candidate.placement.env !== lookup.env
			|| `${candidate.placement.runtimeRoles.trusted}:8080` !== lookup.upstream
		) throw new SourceMutationError('conflict')
		return candidate
	}
	async resolveProbeInput(request: ZeropsPreparedCandidateLookup, signal: AbortSignal) {
		const lookup = candidateLookup(request), candidate = await this.resolveCandidate(lookup, signal)
		const raw = mutationObject(await this.call('probe-input', lookup, signal), ['placement', 'manifest', 'state'])
		const placement = parseZeropsRuntimeRolePlacementBinding(raw['placement'])
		if (JSON.stringify(placement) !== JSON.stringify(candidate.placement)) throw new SourceMutationError('conflict')
		const selected = state(raw['state'])
		if (
			selected.trustedVersionId !== candidate.trustedVersionId || selected.generatedVersionId !== candidate.generatedVersionId
			|| selected.trustedServiceId !== placement.allocation.trustedServiceId || selected.generatedServiceId !== placement.allocation.generatedServiceId
			|| selected.postgresServiceId !== placement.allocation.postgresServiceId || selected.trustedProjectId !== placement.trustedProjectId
			|| selected.executionProjectId !== placement.executionProjectId
		) throw new SourceMutationError('conflict')
		return { plan: planZeropsRuntimePlacement(parseFabrikaManifest(raw['manifest']), placement), state: selected, signal }
	}
	async resolveProbeRegistration(input: Parameters<ZeropsRuntimePlacementOptions['probe']>[0]) {
		const raw = mutationObject(
			await this.call('probe-registration', {
				sourceIdentity: input.plan.sourceIdentity,
				allocationSha256: input.plan.runtimeRoles.allocationSha256,
				state: input.state,
			}, input.signal),
			['placement', 'kernel', 'enrollment'],
		)
		const placement = parseZeropsRuntimeRolePlacementBinding(raw['placement'])
		if (
			JSON.stringify(zeropsRuntimePlacementSourceIdentity(placement)) !== JSON.stringify(input.plan.sourceIdentity)
			|| placement.runtimeRoles.allocationSha256 !== input.plan.runtimeRoles.allocationSha256 || placement.appId !== input.plan.appId
			|| placement.env !== input.plan.env
		) throw new SourceMutationError('conflict')
		return { placement, kernel: parseZeropsCandidateKernel(raw['kernel']), enrollment: parseZeropsCandidateEnrollment(raw['enrollment']) }
	}
	async inspect(
		request: Parameters<ZeropsPreparedArtifactPort['inspect']>[0],
		signal: AbortSignal,
	): ReturnType<ZeropsPreparedArtifactPort['inspect']> {
		const value = await this.call('inspect', parseZeropsPrepareArtifactRequest(request), signal)
		if (typeof value !== 'object' || value === null) throw new SourceMutationError('refused')
		if (Reflect.get(value, 'state') === 'completed') {
			const raw = mutationObject(value, ['state', 'receipt']), receipt = parseZeropsPreparedArtifactReceipt(raw['receipt'])
			if (JSON.stringify(receipt.request) !== JSON.stringify(parseZeropsPrepareArtifactRequest(request))) throw new SourceMutationError('conflict')
			return { state: 'completed', receipt }
		}
		const raw = mutationObject(value, ['state']), selected = raw['state']
		if (selected !== 'not-found' && selected !== 'pending' && selected !== 'unknown') throw new SourceMutationError('refused')
		return { state: selected }
	}
	async resolveBinding(sourceIdentity: Parameters<ZeropsPreparedArtifactPort['resolveBinding']>[0], allocationSha256: string, signal: AbortSignal) {
		const binding = parseZeropsRuntimePreviewPlacementBinding(await this.call('binding', { sourceIdentity, allocationSha256 }, signal))
		if (JSON.stringify(binding.sourceIdentity) !== JSON.stringify(sourceIdentity) || binding.runtimeRoles.allocationSha256 !== allocationSha256) {
			throw new SourceMutationError('conflict')
		}
		return binding
	}
	async resolvePublishedBinding(
		sourceIdentity: Extract<Parameters<ZeropsPreparedArtifactPort['resolveBinding']>[0], { kind: 'published' }>,
		allocationSha256: string,
		signal: AbortSignal,
	) {
		const binding = parseZeropsRuntimeRolePlacementBinding(await this.call('binding', { sourceIdentity, allocationSha256 }, signal))
		if (!('commitSha' in binding) || binding.commitSha !== sourceIdentity.commitSha || binding.runtimeRoles.allocationSha256 !== allocationSha256) {
			throw new SourceMutationError('conflict')
		}
		return binding
	}
	async resolveManifest(sourceIdentity: Parameters<ZeropsPreparedArtifactPort['resolveManifest']>[0], allocationSha256: string, signal: AbortSignal) {
		return parseFabrikaManifest(await this.call('manifest', { sourceIdentity, allocationSha256 }, signal))
	}
	async resolveAuthorityInspection(
		sourceIdentity: Parameters<ZeropsPreparedArtifactPort['resolveManifest']>[0],
		allocationSha256: string,
		signal: AbortSignal,
	) {
		return parseZeropsAuthorityInspectionInput(await this.call('authority-inspection', { sourceIdentity, allocationSha256 }, signal))
	}
	async resolveTrustedEnvironment(
		sourceIdentity: Parameters<ZeropsPreparedArtifactPort['resolveTrustedEnvironment']>[0],
		allocationSha256: string,
		signal: AbortSignal,
	) {
		return parseZeropsTrustedEnvironmentContract(await this.call('trusted-environment', { sourceIdentity, allocationSha256 }, signal))
	}
	async resolveDataRegistration(
		sourceIdentity: Parameters<ZeropsPreparedArtifactPort['resolveManifest']>[0],
		allocationSha256: string,
		signal: AbortSignal,
	): Promise<ZeropsRegisteredData> {
		const value = await this.call('registration', { sourceIdentity, allocationSha256 }, signal)
		if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new SourceMutationError('refused')
		const raw = mutationObject(value, [
				'placement',
				'datasetId',
				'generation',
				'executionFence',
				'definitionSha256',
				'migration',
				'files',
				...(Object.hasOwn(value, 'schema') ? ['schema'] : []),
				...(Object.hasOwn(value, 'privateSourceBinding') ? ['privateSourceBinding'] : []),
			]),
			migration = mutationObject(raw['migration'], ['path', 'contents', 'sha256']),
			listed = mutationObject(raw['files'], ['trusted', 'generated'])
		const manifest = await this.resolveManifest(sourceIdentity, allocationSha256, signal),
			binding = parseZeropsRuntimeRolePlacementBinding(raw['placement'])
		if (
			JSON.stringify(zeropsRuntimePlacementSourceIdentity(binding)) !== JSON.stringify(sourceIdentity)
			|| binding.runtimeRoles.allocationSha256 !== allocationSha256
			|| JSON.stringify(raw['schema'] ?? null) !== JSON.stringify(manifest.app.schema ?? null)
		) throw new SourceMutationError('conflict')
		const parseFiles = (value: unknown) => {
			if (!Array.isArray(value) || value.length > 256) throw new SourceMutationError('refused')
			return value.map((value: unknown) => {
				const file = mutationObject(value, ['path', 'sha256']), path = file['path']
				if (typeof path !== 'string' || !safeRepositoryPath(path)) throw new SourceMutationError('refused')
				return { path, sha256: digest(file['sha256']) }
			})
		}
		const executionFence = raw['executionFence'], path = migration['path'], contents = migration['contents']
		if (
			typeof executionFence !== 'number' || !Number.isSafeInteger(executionFence) || executionFence < 1 || executionFence > 2147483647
			|| typeof path !== 'string' || !safeRepositoryPath(path)
			|| typeof contents !== 'string' || Buffer.byteLength(contents) > 256 * 1024
		) throw new SourceMutationError('refused')
		const privateBinding = raw['privateSourceBinding'] === undefined
			? undefined
			: mutationObject(raw['privateSourceBinding'], ['connectionId', 'installationId'])
		const installationId = privateBinding?.['installationId']
		if (privateBinding !== undefined && (typeof installationId !== 'number' || !Number.isSafeInteger(installationId) || installationId < 1)) {
			throw new SourceMutationError('refused')
		}
		const privateSourceBinding = privateBinding === undefined || typeof installationId !== 'number' ? undefined : {
			connectionId: mutationIdentifier(privateBinding['connectionId']),
			installationId,
		}
		return {
			placement: binding,
			schema: manifest.app.schema,
			datasetId: mutationIdentifier(raw['datasetId']),
			generation: digest(raw['generation']),
			executionFence,
			definitionSha256: digest(raw['definitionSha256']),
			migration: { path, contents, sha256: digest(migration['sha256']) },
			files: { trusted: parseFiles(listed['trusted']), generated: parseFiles(listed['generated']) },
			...(privateSourceBinding === undefined ? {} : { privateSourceBinding }),
		}
	}
	async installData(input: Parameters<ZeropsRuntimePlacementOptions['installData']>[0]) {
		const raw = mutationObject(
			await this.call('install', {
				sourceIdentity: input.plan.sourceIdentity,
				allocationSha256: input.plan.runtimeRoles.allocationSha256,
				state: input.state,
				schema: input.schema ?? null,
			}, input.signal),
			[
				'state',
				'appId',
				'env',
				'revisionId',
				'datasetId',
				'generation',
				'executionFence',
				'postgresServiceId',
				'sourceIdentity',
				'sourceDescriptorSha256',
				'definitionSha256',
				'migrationSha256',
				'evidenceSha256',
			],
		)
		if (
			raw['state'] !== 'installed' || raw['revisionId'] !== input.plan.runtimeRoles.revisionId
			|| raw['postgresServiceId'] !== input.state.postgresServiceId
			|| raw['appId'] !== input.plan.appId || raw['env'] !== input.plan.env || raw['sourceDescriptorSha256'] !== input.plan.sourceDescriptorSha256
			|| JSON.stringify(raw['sourceIdentity']) !== JSON.stringify(input.plan.sourceIdentity)
		) throw new SourceMutationError('conflict')
		const executionFence = raw['executionFence']
		if (typeof executionFence !== 'number' || !Number.isSafeInteger(executionFence) || executionFence < 1) throw new SourceMutationError('refused')
		return {
			state: 'installed',
			appId: mutationIdentifier(raw['appId']),
			env: mutationIdentifier(raw['env']),
			revisionId: mutationIdentifier(raw['revisionId']),
			datasetId: mutationIdentifier(raw['datasetId']),
			generation: digest(raw['generation']),
			executionFence,
			postgresServiceId: mutationIdentifier(raw['postgresServiceId']),
			sourceIdentity: parseZeropsRuntimeRoleSourceIdentity(raw['sourceIdentity']),
			sourceDescriptorSha256: digest(raw['sourceDescriptorSha256']),
			definitionSha256: digest(raw['definitionSha256']),
			migrationSha256: digest(raw['migrationSha256']),
			evidenceSha256: digest(raw['evidenceSha256']),
		} satisfies Awaited<ReturnType<ZeropsPreparedArtifactPort['installData']>>
	}
	async upload(input: ZeropsRuntimeUploadInput & { readonly role: 'trusted' }): Promise<ZeropsTrustedRuntimeUploadReceipt>
	async upload(input: ZeropsRuntimeUploadInput & { readonly role: 'generated' }): Promise<ZeropsRuntimeUploadReceipt>
	async upload(input: ZeropsRuntimeUploadInput): Promise<ZeropsRuntimeUploadReceipt | ZeropsTrustedRuntimeUploadReceipt>
	async upload(input: ZeropsRuntimeUploadInput): Promise<ZeropsRuntimeUploadReceipt | ZeropsTrustedRuntimeUploadReceipt> {
		const raw = mutationObject(
			await this.call('upload', {
				sourceIdentity: input.plan.sourceIdentity,
				allocationSha256: input.plan.runtimeRoles.allocationSha256,
				state: input.state,
				role: input.role,
				runId: input.source.runId,
				appVersionId: input.appVersionId,
				uploadUrl: input.uploadUrl,
				descriptorSha256: input.descriptorSha256,
			}, input.signal),
			['appVersionId', 'sourceIdentity', 'descriptorSha256', ...(input.role === 'trusted' ? ['installationManifestSha256', 'trustedUploadSha256'] : [])],
		)
		if (
			raw['appVersionId'] !== input.appVersionId || raw['descriptorSha256'] !== input.descriptorSha256
			|| JSON.stringify(raw['sourceIdentity']) !== JSON.stringify(input.source.sourceIdentity)
		) throw new SourceMutationError('conflict')
		const receipt = {
			appVersionId: mutationIdentifier(raw['appVersionId']),
			sourceIdentity: parseZeropsRuntimeRoleSourceIdentity(raw['sourceIdentity']),
			descriptorSha256: digest(raw['descriptorSha256']),
		}
		return input.role === 'trusted'
			? { ...receipt, installationManifestSha256: digest(raw['installationManifestSha256']), trustedUploadSha256: digest(raw['trustedUploadSha256']) }
			: receipt
	}
}
