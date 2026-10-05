import type { SqlDatabase } from '@fabrika/platform'
import { PostgresDatabase, S3BlobStore } from '@fabrika/platform-node'
import {
	createZeropsApi,
	matchesRuntimeBase,
	parseZeropsCandidateEnrollment,
	parseZeropsRuntimeAllocationReceipt,
	zeropsRuntimeAllocationSha256,
	zeropsRuntimePlacementSourceIdentity,
} from '@fabrika/provider-zerops'
import { parseZeropsProxyArtifactBinding } from '@fabrika/provider-zerops/proxy-artifact-inspector'
import { parseZeropsRuntimeVersionAssignment } from '@fabrika/provider-zerops/trusted-startup'
import type { SourceEnvironment } from './config'
import { sourceAbortable } from './kernel-repository'
import { mutationIdentifier, mutationObject } from './mutation-codecs'
import { SourceMutationError, SqlSourceMutationStore } from './mutation-store'
import { createZeropsPreparedArtifactPort, parseZeropsCheckedCompilation } from './prepared-artifact'
import type { ZeropsPrepareArtifactRequest, ZeropsPreparedArtifactOptions } from './prepared-artifact'
import { createZeropsRuntimeCandidateRegistry } from './prepared-candidate'
import { attachZeropsSourceProbeRelay } from './probe-relay'
import { createZeropsProxyArtifactInspectorCustody } from './proxy-artifact-custody'
import { createZeropsPublishedRuntimeArtifactPort, parseZeropsPublishedRuntimeRegistration } from './published-runtime'
import type { RepositorySource } from './repository'
import { createZeropsTrustedInstallationPort } from './trusted-installation'
import type { ZeropsRegisteredData } from './trusted-preview'

function required(env: SourceEnvironment, name: string): string {
	const value = env[name]
	if (!value) throw new Error(`${name} is required`)
	return value
}

function endpoint(env: SourceEnvironment, name: string): string {
	const url = new URL(required(env, name))
	if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
		throw new Error(`${name} must be an operator-configured origin`)
	}
	return url.origin
}

async function privateRead(
	origin: string,
	path: string,
	key: string,
	body: unknown,
	signal: AbortSignal,
	inspection?: { readonly registrationId: string },
): Promise<unknown> {
	const deadline = AbortSignal.any([signal, AbortSignal.timeout(30_000)])
	try {
		const response = await sourceAbortable(
			fetch(`${origin}${path}`, {
				method: 'POST',
				headers: {
					authorization: `Bearer ${key}`,
					'content-type': 'application/json',
					...(inspection === undefined ? {} : { 'x-fabrika-data-inspection-registration': inspection.registrationId }),
				},
				body: JSON.stringify(body),
				redirect: 'error',
				signal: deadline,
			}),
			deadline,
		)
		if (!response.ok || response.body === null) {
			void response.body?.cancel()
			throw new SourceMutationError('unavailable')
		}
		const reader = response.body.getReader(), chunks: Uint8Array[] = []
		let size = 0
		try {
			for (;;) {
				const next = await sourceAbortable(reader.read(), deadline)
				if (next.done) break
				size += next.value.byteLength
				if (size > 8 * 1024 * 1024) throw new SourceMutationError('refused')
				chunks.push(next.value)
			}
			const bytes = new Uint8Array(size)
			let offset = 0
			for (const chunk of chunks) {
				bytes.set(chunk, offset)
				offset += chunk.byteLength
			}
			const result: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
			return inspection === undefined ? mutationObject(result, ['result'])['result'] : result
		} finally {
			void reader.cancel().catch(() => {})
			reader.releaseLock()
		}
	} catch (error) {
		throw error instanceof SourceMutationError ? error : new SourceMutationError('unavailable')
	}
}

export async function createDefaultZeropsPreparedArtifacts(env: SourceEnvironment, database: SqlDatabase, repository: RepositorySource) {
	const provisioningKey = required(env, 'FABRIKA_SOURCE_PREPARED_ARTIFACT_KEY')
	const checkedOrigin = endpoint(env, 'FABRIKA_SOURCE_CHECKED_COMPILATION_URL')
	const checkedKey = required(env, 'FABRIKA_SOURCE_CHECKED_COMPILATION_KEY')
	const controlOrigin = endpoint(env, 'FABRIKA_SOURCE_RUNTIME_PREVIEW_URL')
	const controlKey = required(env, 'FABRIKA_SOURCE_RUNTIME_PREVIEW_KEY')
	const iamOrigin = endpoint(env, 'FABRIKA_SOURCE_IAM_INSPECTION_URL')
	const encodedInspections = required(env, 'FABRIKA_SOURCE_IAM_INSPECTION_BINDINGS')
	if (Buffer.byteLength(encodedInspections) > 64 * 1024) throw new Error('Source IAM inspection scopes are invalid')
	const inspectionConfig: unknown = JSON.parse(encodedInspections)
	if (!Array.isArray(inspectionConfig) || inspectionConfig.length === 0 || inspectionConfig.length > 128) {
		throw new Error('Source IAM inspection scopes are invalid')
	}
	const inspections = inspectionConfig.map((value: unknown) => {
		const raw = mutationObject(value, [
			'appId',
			'env',
			'registrationId',
			'secret',
			'dataRegistrationId',
			'sourceBindingId',
			'registrationSha256',
			'sourceApp',
			'sourceAudience',
		])
		const secret = raw['secret'], registrationSha256 = raw['registrationSha256']
		if (
			typeof secret !== 'string' || secret.length < 32 || secret.length > 4096
			|| typeof registrationSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(registrationSha256)
		) throw new Error('Source IAM inspection scopes are invalid')
		return {
			appId: mutationIdentifier(raw['appId']),
			env: mutationIdentifier(raw['env']),
			registrationId: mutationIdentifier(raw['registrationId']),
			secret,
			dataRegistrationId: mutationIdentifier(raw['dataRegistrationId']),
			publishedSource: { sourceBindingId: mutationIdentifier(raw['sourceBindingId']), registrationSha256 },
			source: { app: mutationIdentifier(raw['sourceApp']), audience: mutationIdentifier(raw['sourceAudience']) },
		}
	})
	const encoded = required(env, 'FABRIKA_SOURCE_PREPARED_BINDINGS')
	if (Buffer.byteLength(encoded) > 64 * 1024) throw new Error('prepared artifact scopes are invalid')
	const raw: unknown = JSON.parse(encoded)
	if (!Array.isArray(raw) || raw.length === 0 || raw.length > 128) throw new Error('prepared artifact scopes are invalid')
	const scopes = raw.map((value: unknown) => {
		const scope = mutationObject(value, ['appId', 'env', 'bindingId', 'trustedProjectId'])
		return {
			appId: mutationIdentifier(scope['appId']),
			env: mutationIdentifier(scope['env']),
			bindingId: mutationIdentifier(scope['bindingId']),
			trustedProjectId: mutationIdentifier(scope['trustedProjectId']),
		}
	})
	if (new Set(scopes.map(scope => `${scope.appId}/${scope.env}`)).size !== scopes.length) throw new Error('prepared artifact scopes are ambiguous')
	if (
		new Set(inspections.map(scope => `${scope.appId}/${scope.env}`)).size !== inspections.length
		|| scopes.some(scope => !inspections.some(inspection => inspection.appId === scope.appId && inspection.env === scope.env))
	) throw new Error('Source IAM inspection scopes do not match prepared scopes')
	const keys = [
		provisioningKey,
		checkedKey,
		controlKey,
		required(env, 'FABRIKA_SOURCE_RPC_KEY'),
		env['FABRIKA_SOURCE_REVISION_PROVISIONING_KEY'],
		env['FABRIKA_SOURCE_PUBLISHED_ARTIFACT_KEY'],
		env['FABRIKA_SOURCE_PUBLISHED_RUNTIME_KEY'],
		env['FABRIKA_SOURCE_CANDIDATE_PROBE_KEY'],
		env['FABRIKA_SOURCE_RUNTIME_ALLOCATION_INVENTORY_KEY'],
	]
	if (
		new Set(keys.filter(key => key !== undefined)).size !== keys.filter(key => key !== undefined).length
		|| inspections.some(inspection => keys.includes(inspection.secret))
	) throw new Error('Source private authorities require separate keys')
	const scopeFor = (request: ZeropsPrepareArtifactRequest) => {
		const scope = scopes.find(scope => scope.appId === request.appId && scope.env === request.env)
		if (!scope) throw new SourceMutationError('forbidden')
		return scope
	}
	const api = createZeropsApi({ token: required(env, 'FABRIKA_ZEROPS_ACCESS_TOKEN') })
	const blobs = S3BlobStore.connect({
		bucket: required(env, 'FABRIKA_SOURCE_PREPARED_S3_BUCKET'),
		accessKeyId: required(env, 'FABRIKA_SOURCE_PREPARED_S3_ACCESS_KEY_ID'),
		secretAccessKey: required(env, 'FABRIKA_SOURCE_PREPARED_S3_SECRET_ACCESS_KEY'),
		endpoint: endpoint(env, 'FABRIKA_SOURCE_PREPARED_S3_ENDPOINT'),
		region: env['FABRIKA_SOURCE_PREPARED_S3_REGION'] ?? 'auto',
	})
	const store = new SqlSourceMutationStore(database)
	await database.prepare('SELECT operation_id FROM source_mutation_intents WHERE 1 = 0').all()
	async function resolveInspection(data: ZeropsRegisteredData, signal: AbortSignal) {
		const inspection = inspections.find(scope => scope.appId === data.placement.appId && scope.env === data.placement.env)
		if (!inspection) throw new SourceMutationError('forbidden')
		const identity = zeropsRuntimePlacementSourceIdentity(data.placement)
		const preparedIdentity = identity.kind === 'preview'
			? identity
			: (await publishedRuntime?.resolveRegistration(identity, data.placement.runtimeRoles.allocationSha256, signal))?.preparedSourceIdentity
		if (preparedIdentity === undefined) throw new SourceMutationError('unavailable')
		const coordinates = await port.resolveAuthorityInspection(preparedIdentity, data.placement.runtimeRoles.allocationSha256, signal)
		if (
			coordinates.dataRegistrationId !== inspection.dataRegistrationId
			|| JSON.stringify(coordinates.publishedSource) !== JSON.stringify(inspection.publishedSource)
			|| JSON.stringify(coordinates.source) !== JSON.stringify(inspection.source)
		) throw new SourceMutationError('forbidden')
		const target = coordinates.target
		const raw = mutationObject(
			await privateRead(iamOrigin, '/data-authority-inspection/inspectEnrollment', inspection.secret, coordinates, signal, {
				registrationId: inspection.registrationId,
			}),
			['ok', 'enrollment'],
		)
		if (raw['ok'] !== true) throw new SourceMutationError('forbidden')
		const value = mutationObject(raw['enrollment'], [
			'registrationId',
			'appId',
			'env',
			'datasetId',
			'revisionId',
			'actionId',
			'constraintsDigest',
			'actionModelDigest',
			'iamGeneration',
			'enrollmentKey',
			'enabled',
			'publishedSource',
			'source',
		])
		if (
			JSON.stringify(value['publishedSource']) !== JSON.stringify(inspection.publishedSource)
			|| JSON.stringify(value['source']) !== JSON.stringify(inspection.source)
			|| value['registrationId'] !== inspection.dataRegistrationId || value['appId'] !== target.appId || value['env'] !== target.environment
			|| value['datasetId'] !== target.datasetId || value['revisionId'] !== target.revisionId || value['actionId'] !== target.actionId
			|| value['constraintsDigest'] !== target.constraintsDigest || typeof value['enrollmentKey'] !== 'string'
			|| !/^[a-f0-9]{64}$/.test(value['enrollmentKey'])
		) throw new SourceMutationError('forbidden')
		return {
			registrationId: inspection.registrationId,
			enrollment: parseZeropsCandidateEnrollment({
				registrationId: value['registrationId'],
				appId: value['appId'],
				env: value['env'],
				datasetId: value['datasetId'],
				revisionId: value['revisionId'],
				actionId: value['actionId'],
				constraintsDigest: value['constraintsDigest'],
				actionModelDigest: value['actionModelDigest'],
				iamGeneration: value['iamGeneration'],
				enabled: value['enabled'],
			}),
		}
	}
	const trustedInstallation = createZeropsTrustedInstallationPort({
		store,
		resolveInspection,
		async resolveVersionAssignment(input, signal) {
			const identity = input.plan.sourceIdentity, sha = input.plan.runtimeRoles.allocationSha256
			const preparedIdentity = identity.kind === 'preview'
				? identity
				: (await publishedRuntime?.resolveRegistration(identity, sha, signal))?.preparedSourceIdentity
			if (preparedIdentity === undefined) throw new SourceMutationError('unavailable')
			const prepared = await port.resolvePreparedReceipt(preparedIdentity, sha, signal)
			const scope = scopeFor(prepared.request)
			const raw = mutationObject(
				await privateRead(controlOrigin, '/private/runtime-preview/allocation', controlKey, {
					bindingId: scope.bindingId,
					operationId: prepared.request.allocationId,
					revisionId: prepared.request.revisionId,
					revisionDigest: prepared.request.revisionDigest,
					placementAttemptId: input.state.attemptId,
				}, signal),
				['allocation', 'versionAssignment'],
			)
			const allocation = parseZeropsRuntimeAllocationReceipt(raw['allocation'])
			const original = await port.resolveBinding(preparedIdentity, sha, signal)
			const assignment = parseZeropsRuntimeVersionAssignment(raw['versionAssignment'])
			if (
				JSON.stringify(allocation) !== JSON.stringify(original.allocation) || zeropsRuntimeAllocationSha256(allocation) !== sha
				|| assignment.placement.trustedProjectId !== scope.trustedProjectId
				|| JSON.stringify(assignment.placement.allocation) !== JSON.stringify(allocation)
			) throw new SourceMutationError('forbidden')
			return assignment
		},
	})
	const artifactOptions: ZeropsPreparedArtifactOptions = {
		store,
		blobs,
		trustedInstallation,
		async resolveCheckedCompilation(request, signal) {
			scopeFor(request)
			return parseZeropsCheckedCompilation(await privateRead(checkedOrigin, '/private/checked-compilation', checkedKey, request, signal))
		},
		async resolveAllocationReceipt(request, signal) {
			const scope = scopeFor(request)
			const receipt = parseZeropsRuntimeAllocationReceipt(
				await privateRead(controlOrigin, '/private/runtime-preview/allocation', controlKey, {
					bindingId: scope.bindingId,
					operationId: request.allocationId,
					revisionId: request.revisionId,
					revisionDigest: request.revisionDigest,
				}, signal),
			)
			if (receipt.request.trustedProjectId !== scope.trustedProjectId) throw new SourceMutationError('forbidden')
			return receipt
		},
		async openDatabase(input) {
			if (!scopes.some(scope => scope.trustedProjectId === input.projectId)) throw new SourceMutationError('forbidden')
			const service = await api.getService({ serviceId: input.serviceId, signal: input.signal })
			if (
				service.id !== input.serviceId || service.projectId !== input.projectId || service.status !== 'ACTIVE' || service.subdomainAccess !== false
				|| !matchesRuntimeBase(service.base, 'postgresql:single@18')
			) throw new SourceMutationError('forbidden')
			const variables = await api.listServiceEnv({ serviceId: input.serviceId, signal: input.signal })
			const urls = variables.filter(variable => variable.key === 'connectionString' && variable.type === 'SYSTEM')
			const connectionString = urls.length === 1 ? urls[0]?.content : undefined
			if (!connectionString) throw new SourceMutationError('unavailable')
			const url = new URL(connectionString)
			if (
				!['postgres:', 'postgresql:'].includes(url.protocol) || url.hostname !== service.name || (url.port && url.port !== '5432')
			) throw new SourceMutationError('forbidden')
			input.signal.throwIfAborted()
			const database = PostgresDatabase.connect(connectionString, { max: 1, connectionTimeout: 10, idleTimeout: 30 })
			return { projectId: input.projectId, serviceId: input.serviceId, database, close: () => database.close() }
		},
	}
	const port = createZeropsPreparedArtifactPort(artifactOptions)
	const publishedKey = env['FABRIKA_SOURCE_PUBLISHED_RUNTIME_KEY'], publishedUrl = env['FABRIKA_SOURCE_PUBLISHED_RUNTIME_URL']
	if ((publishedKey === undefined) !== (publishedUrl === undefined)) {
		throw new Error('published runtime custody requires an origin and separate private key')
	}
	const publishedOrigin = publishedKey === undefined ? undefined : endpoint(env, 'FABRIKA_SOURCE_PUBLISHED_RUNTIME_URL')
	const publishedRuntime = publishedKey === undefined || publishedOrigin === undefined ? undefined : createZeropsPublishedRuntimeArtifactPort({
		store,
		preparedArtifacts: port,
		trustedInstallation,
		repository,
		openDatabase: artifactOptions.openDatabase,
		async resolveRegistration(sourceIdentity, allocationSha256, signal) {
			const result = parseZeropsPublishedRuntimeRegistration(
				await privateRead(publishedOrigin, '/private/runtime-preview/published-registration', publishedKey, { sourceIdentity, allocationSha256 }, signal),
			)
			const request = { appId: result.registration.placement.appId, env: result.registration.placement.env }
			if (
				!scopes.some(scope =>
					scope.appId === request.appId && scope.env === request.env && scope.trustedProjectId === result.registration.placement.trustedProjectId
				)
			) throw new SourceMutationError('forbidden')
			return result
		},
	})
	await database.prepare('SELECT candidate_json FROM source_zerops_prepared_candidates WHERE 1 = 0').all()
	await database.prepare('SELECT upstream FROM source_zerops_candidate_upstreams WHERE 1 = 0').all()
	const candidates = createZeropsRuntimeCandidateRegistry({
		database,
		artifacts: port,
		api,
		trustedInstallation,
		...(publishedRuntime === undefined
			? {}
			: {
				resolvePublishedRegistration: (
					identity: Parameters<typeof publishedRuntime.resolveRegistration>[0],
					allocationSha256: string,
					signal: AbortSignal,
				) => publishedRuntime.resolveRegistration(identity, allocationSha256, signal),
			}),
		resolveEnrollment: async (data, signal) => (await resolveInspection(data, signal)).enrollment,
	})
	const relayKey = env['FABRIKA_SOURCE_PROBE_RELAY_KEY']
	if (relayKey !== undefined && inspections.some(inspection => inspection.secret === relayKey)) {
		throw new Error('Source private authorities require separate keys')
	}
	const encodedProxyBindings = env['FABRIKA_SOURCE_PROXY_BINDINGS']
	let proxyBindings: NonNullable<Parameters<typeof attachZeropsSourceProbeRelay>[1]['proxyBindings']> = []
	if (encodedProxyBindings !== undefined) {
		if (Buffer.byteLength(encodedProxyBindings) > 64 * 1024 || relayKey === undefined) {
			throw new Error('Source proxy health requires a bounded private relay binding')
		}
		const raw: unknown = JSON.parse(encodedProxyBindings)
		if (!Array.isArray(raw) || raw.length > 128) throw new Error('Source proxy health bindings are invalid')
		proxyBindings = raw.map(parseZeropsProxyArtifactBinding)
	}
	const relay: Parameters<typeof attachZeropsSourceProbeRelay>[1] | undefined = relayKey === undefined ? undefined : {
		api,
		registry: candidates,
		relayKey,
		projectId: required(env, 'FABRIKA_SOURCE_PROJECT_ID'),
		sourceServiceId: required(env, 'FABRIKA_SOURCE_SERVICE_ID'),
		candidateProbeKey: required(env, 'FABRIKA_SOURCE_CANDIDATE_PROBE_KEY'),
		otherPrivateKeys: keys.filter((key): key is string => key !== undefined),
		proxyBindings,
		resolveProxyArtifactInspector: createZeropsProxyArtifactInspectorCustody({
			database,
			api,
			registry: candidates,
			async resolveCompiledBinding(identity, allocationSha256, signal) {
				const preparedIdentity = identity.kind === 'preview'
					? identity
					: (await publishedRuntime?.resolveRegistration(identity, allocationSha256, signal))?.preparedSourceIdentity
				if (preparedIdentity === undefined) throw new SourceMutationError('unavailable')
				return port.resolveProxyArtifactBinding(preparedIdentity, allocationSha256, signal)
			},
		}),
	}
	if (relay !== undefined && !scopes.every(scope => scope.trustedProjectId === relay.projectId)) {
		throw new Error('Source probe relay must share every admitted trusted project')
	}
	if (
		relay !== undefined && (proxyBindings.some(binding => binding.projectId !== relay.projectId)
			|| new Set(proxyBindings.map(binding => binding.namespaceId)).size !== proxyBindings.length)
	) throw new Error('Source proxy bindings require one exact local namespace')
	return { port, provisioningKey, candidates, relay, publishedRuntime }
}
