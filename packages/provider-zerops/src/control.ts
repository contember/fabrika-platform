import type {
	ControlProvider,
	JsonValue,
	ProviderBoundDeployInput,
	ProviderBoundSourceResolutionInput,
	ProviderCodec,
	ProviderDeployInput,
	ProviderDeploymentNamespace,
	ProviderDeployOutcome,
	ProviderEnvelope,
	ProviderEnvironment,
	ProviderReconcileInput,
	ProviderReconcileOutcome,
	ProviderRegistration,
	ProviderRegistrationInput,
	ProviderSourceBinding,
	ProviderSourceResolution,
	ProviderSourceResolutionInput,
	ProviderTerminalOutcome,
	RuntimeProvider,
	RuntimeProviderRun,
	SchemaReconciler,
} from '@fabrika/provider-contract'
import { decodeEnvelope, ProviderSecretError } from '@fabrika/provider-contract'
import { z } from 'zod'
import {
	createZeropsApi,
	waitForProcess,
	ZEROPS_ACTIVE,
	ZEROPS_PROCESS_FINISHED,
	ZEROPS_PROCESS_TERMINAL,
	ZEROPS_TERMINAL,
	type ZeropsApi,
	ZeropsApiError,
	type ZeropsAppVersion,
	type ZeropsProcess,
} from './api'
import { defaultSleep, defaultZeropsCollaborators, type Sleeper } from './collaborators'
import { prepareZeropsDescriptor } from './descriptor'
import { admitManagedEnvironment, confirmCodelessManagedService, confirmStagedManagedBinding } from './managed-environment/admission'
import { assertAuthoredManagedInputs, assertAuthoredManagedName, assertNoManagedReferences } from './managed-environment/authored'
import { cleanupManagedReservation, isAbsentManagedVersion } from './managed-environment/cleanup'
import { prepareManagedDescriptor } from './managed-environment/descriptor'
import {
	type ConfirmedManagedBinding,
	encodeManagedCheckpoint,
	MANAGED_ENVIRONMENT_MARKER,
	type ManagedOwner,
	parseManagedMarker,
	parseManagedValues,
	verifyManagedCheckpoint,
} from './managed-environment/protocol'
import { createManagedMarker } from './managed-environment/staging'
import {
	assertFabrikaManifestCoordinates,
	type FabrikaManifest,
	hashFabrikaManifest,
	manifestServiceHostnames,
	renderFabrikaProvisioningYaml,
	verifyZeropsArtifactSourceDescriptor,
	zeropsArtifactCodec,
} from './manifest'
import {
	createZeropsNamespaceCapabilities,
	verifyZeropsNamespaceProxySource,
	type ZeropsNamespaceProxySource,
	type ZeropsNamespaceTarget,
	zeropsNamespaceTargetCodec,
} from './namespace'
import type { ZeropsRuntimePlacementFactory } from './namespace/runtime-placement'
import { createZeropsProvider } from './provider'
import { assertProvisionedService, waitForProvisioning } from './provisioning'
import { parseZeropsRuntimeRoles } from './runtime-placement'
import type { ZeropsRuntimeRoles } from './runtime-placement'
import { allowedReferenceHosts, foreignReferenceHost, serviceReferenceHosts } from './service-references'
import { normalizeZeropsSourceRepository, type ZeropsSourceClient, type ZeropsSourceClientV2, type ZeropsSourceResolveResult } from './source'
import type { ZeropsRunState, ZeropsRuntimeTarget } from './types'

/** Provider coordinates that are safe to persist. Credentials are composed only for a live run. */
export interface ZeropsStoredTarget {
	serviceId: string
	runtimeRoles?: ZeropsRuntimeRoles
}

const storedTargetSchema = z.object({ serviceId: z.string().min(1), runtimeRoles: z.unknown().transform(parseZeropsRuntimeRoles).optional() })

const hasRuntimeRoles = (environment: ProviderEnvironment): boolean => {
	const target = environment.target.payload, artifact = environment.artifact.payload
	const authored = typeof artifact === 'object' && artifact !== null && !Array.isArray(artifact) ? artifact['target'] : undefined
	return (typeof target === 'object' && target !== null && !Array.isArray(target) && target['runtimeRoles'] !== undefined)
		|| (typeof authored === 'object' && authored !== null && !Array.isArray(authored) && authored['runtimeRoles'] !== undefined)
}

const hasPlacementState = (state: JsonValue | undefined): boolean =>
	typeof state === 'object' && state !== null && !Array.isArray(state) && state['kind'] === 'two-project-runtime'

export const zeropsStoredTargetCodec: ProviderCodec<ZeropsStoredTarget> = {
	version: 2,
	encode: (target) => ({
		serviceId: target.serviceId,
		...(target.runtimeRoles === undefined ? {} : { runtimeRoles: { ...parseZeropsRuntimeRoles(target.runtimeRoles) } }),
	}),
	decode: (payload) => {
		const result = (typeof payload === 'object' && payload !== null && 'runtimeRoles' in payload ? storedTargetSchema.strict() : storedTargetSchema)
			.safeParse(payload)
		if (!result.success) throw new Error('Zerops stored target serviceId must be a non-empty string')
		return result.data
	},
}

const envelope = <T>(codec: ProviderCodec<T>, value: T): ProviderEnvelope => ({
	provider: 'zerops',
	version: codec.version,
	payload: codec.encode(value),
})

export interface ZeropsBeforeDeployInput {
	readonly appId: string
	readonly env: string
	readonly namespaceId: string
	readonly target: ZeropsStoredTarget & {
		readonly projectId: string
		readonly proxyServiceId: string
		readonly proxySource: ZeropsNamespaceProxySource
	}
	readonly artifact: FabrikaManifest
	readonly api: ZeropsApi
	readonly signal: AbortSignal
}

export type ZeropsBeforeDeploy = (input: ZeropsBeforeDeployInput) => Promise<void>

export type ZeropsProviderExecutor = (
	provider: RuntimeProvider,
	run: RuntimeProviderRun,
) => Promise<ProviderTerminalOutcome>

export interface ZeropsControlProviderOptions {
	readonly accessToken: string
	readonly apiBaseUrl?: string
	readonly propustkaUrl?: string
	readonly adminKey?: string
	readonly api?: ZeropsApi
	readonly source: ZeropsSourceClient & Partial<ZeropsSourceClientV2>
	readonly reconcileSchema?: SchemaReconciler
	readonly sleep?: Sleeper
	readonly sourceCancelSleep?: Sleeper
	readonly execute: ZeropsProviderExecutor
	readonly beforeDeploy?: ZeropsBeforeDeploy
	readonly runtimePlacement?: {
		readonly open: ZeropsRuntimePlacementFactory
		readonly prepareRegistration?: NonNullable<ControlProvider['namespaces']>['prepareRegistration']
		readonly cancel?: ControlProvider['cancel']
		readonly reconcile?: ControlProvider['reconcile']
		readonly secrets?: ControlProvider['secrets']
	}
	readonly namespaces?: {
		readonly clientId: string
		readonly proxySource?: ZeropsNamespaceProxySource
		readonly proxyBuildFromGit?: string
		readonly proxyManifest?: (namespaceId: string) => Promise<string>
		readonly iamUrl: string
		readonly iamKey: string
	}
}

export type ZeropsBoundSourceResolutionInput = ProviderBoundSourceResolutionInput

export type ZeropsBoundDeployInput = ProviderBoundDeployInput

export type ZeropsControlProvider = ControlProvider & Required<Pick<ControlProvider, 'resolveSourceWithBinding' | 'deployWithBinding'>>

interface DecodedZeropsEnvironment {
	readonly target: ZeropsStoredTarget
	readonly namespace: ProviderDeploymentNamespace
	readonly namespaceTarget: ZeropsNamespaceTarget
}

const decodeEnvironment = (environment: ProviderEnvironment): DecodedZeropsEnvironment => {
	const target = decodeEnvelope('target', 'zerops', environment.target, zeropsStoredTargetCodec)
	const placement = decodeNamespace(environment)
	return {
		target,
		...placement,
	}
}

const decodeNamespace = (
	environment: ProviderEnvironment,
): Pick<DecodedZeropsEnvironment, 'namespace' | 'namespaceTarget'> => {
	const namespace = environment.namespace
	if (namespace === undefined) {
		throw new Error('Zerops environment requires a deployment namespace')
	}
	if (namespace.id === '' || namespace.env !== environment.env) {
		throw new Error('Zerops deployment namespace has different environment coordinates')
	}
	if (namespace.exclusiveAppId !== undefined && namespace.exclusiveAppId !== environment.appId) {
		throw new Error(`Zerops deployment namespace is exclusive to app \`${namespace.exclusiveAppId}\``)
	}
	return {
		namespace,
		namespaceTarget: decodeEnvelope('namespace target', 'zerops', namespace.target, zeropsNamespaceTargetCodec),
	}
}

const resolvedEnvironment = (
	environment: ProviderEnvironment,
	options: { requireReady: boolean },
): DecodedZeropsEnvironment & { projectId: string; proxyServiceId?: string; proxySource?: ZeropsNamespaceProxySource } => {
	const decoded = decodeEnvironment(environment)
	const projectId = decoded.namespaceTarget.projectId
	if (projectId === undefined) {
		throw new Error(`Zerops deployment namespace \`${decoded.namespace.id}\` has no project id`)
	}
	if (options.requireReady && decoded.namespaceTarget.ready !== true) {
		throw new Error(`Zerops deployment namespace \`${decoded.namespace.id}\` is not ready`)
	}
	const proxyServiceId = decoded.namespaceTarget.proxyServiceId
	if (options.requireReady && proxyServiceId === undefined) {
		throw new Error(`Zerops deployment namespace \`${decoded.namespace.id}\` has no proxy service id`)
	}
	const proxySource = decoded.namespaceTarget.proxySource
	if (options.requireReady && proxySource === undefined && decoded.target.runtimeRoles === undefined) {
		throw new Error(`Zerops deployment namespace \`${decoded.namespace.id}\` is unpinned; explicit migration is required`)
	}
	return {
		...decoded,
		projectId,
		...(proxyServiceId === undefined ? {} : { proxyServiceId }),
		...(proxySource === undefined ? {} : { proxySource }),
	}
}

const normalizeZeropsRegistration = (input: ProviderRegistrationInput): ProviderRegistration => {
	if (input.app.id !== input.environment.appId) {
		throw new Error(`Zerops environment belongs to app \`${input.environment.appId}\`, expected \`${input.app.id}\``)
	}
	if ((input.app.source.githubConnectionId === undefined) !== (input.app.source.githubInstallationId === undefined)) {
		throw new Error('Zerops private source requires both connection and installation coordinates')
	}
	const decoded = decodeEnvironment(input.environment)
	const artifact = decodeEnvelope('artifact', 'zerops', input.environment.artifact, zeropsArtifactCodec)
	assertFabrikaManifestCoordinates(artifact.app, { appId: input.app.id, env: input.environment.env })
	if (
		(artifact.target.runtimeRoles === undefined) !== (decoded.target.runtimeRoles === undefined)
		|| JSON.stringify(artifact.target.runtimeRoles) !== JSON.stringify(decoded.target.runtimeRoles)
	) throw new Error('Zerops registration runtime role placement mismatch')
	return {
		app: input.app,
		environment: {
			...input.environment,
			namespace: {
				...decoded.namespace,
				target: envelope(zeropsNamespaceTargetCodec, decoded.namespaceTarget),
			},
			target: envelope(zeropsStoredTargetCodec, decoded.target),
			artifact: envelope(zeropsArtifactCodec, artifact),
		},
	}
}

const abortSignal = (): AbortSignal => new AbortController().signal

const IMMUTABLE_GIT_OBJECT = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/

const parseRunState = async (
	input: { providerState?: JsonValue; externalId: string; runId: string; environment: ProviderEnvironment },
): Promise<ZeropsRunState> => {
	const state = await verifyManagedCheckpoint(input.providerState)
	if (
		state.appVersionId !== input.externalId || state.runId !== input.runId || state.appId !== input.environment.appId
		|| state.environment !== input.environment.env
	) {
		throw new Error('Zerops managed checkpoint has different run coordinates')
	}
	return state
}

/** Build the complete Zerops lifecycle bundle without importing control-plane persistence. */
export const createZeropsControlProvider = (options: ZeropsControlProviderOptions): ZeropsControlProvider => {
	if (options.accessToken === '') {
		throw new Error('Zerops access token must be a non-empty string')
	}
	const api = options.api ?? createZeropsApi({ token: options.accessToken, baseUrl: options.apiBaseUrl })
	const getVersion = async (input: { appVersionId: string; signal: AbortSignal }): Promise<ZeropsAppVersion | null> => {
		input.signal.throwIfAborted()
		try {
			return await api.getAppVersion(input)
		} catch (error) {
			input.signal.throwIfAborted()
			if (!isAbsentManagedVersion(error)) throw error
			return null
		}
	}
	const normalizeRegistration = (input: ProviderRegistrationInput): ProviderRegistration => {
		const normalized = normalizeZeropsRegistration(input)
		if (hasRuntimeRoles(normalized.environment) && typeof options.runtimePlacement?.open !== 'function') {
			throw new Error('Zerops runtime roles require the private placement lifecycle')
		}
		return normalized
	}
	const sourceBindings = new Map<string, ProviderSourceBinding>()
	const runtimeProvider = createZeropsProvider((target) => {
		const defaults = defaultZeropsCollaborators(target)
		return {
			api,
			source: options.source,
			...(options.sourceCancelSleep === undefined ? {} : { sourceCancelSleep: options.sourceCancelSleep }),
			reconcileSchema: options.reconcileSchema ?? defaults.reconcileSchema,
			sleep: options.sleep ?? defaultSleep,
		}
	}, {
		bindingForRun: (runId) => sourceBindings.get(runId),
		uploadV2: async (input) => {
			const uploadV2 = options.source.uploadV2
			if (uploadV2 === undefined) throw new Error('Zerops keyed source transport is unavailable')
			return uploadV2.call(options.source, input)
		},
	}, options.runtimePlacement?.open)
	const namespaceCapabilities = options.namespaces === undefined
		? undefined
		: createZeropsNamespaceCapabilities({
			...options.namespaces,
			source: options.source,
			api,
			...(options.sleep !== undefined ? { sleep: options.sleep } : {}),
		})

	const artifactFor = (environment: ProviderEnvironment): FabrikaManifest => {
		const artifact = decodeEnvelope('artifact', 'zerops', environment.artifact, zeropsArtifactCodec)
		assertFabrikaManifestCoordinates(artifact.app, { appId: environment.appId, env: environment.env })
		return artifact
	}

	const ownerFor = (environment: ProviderEnvironment, artifact: FabrikaManifest, serviceId: string): ManagedOwner => {
		const { namespace, namespaceTarget } = decodeNamespace(environment)
		if (namespaceTarget.projectId === undefined) throw new Error('Zerops managed environment requires a project')
		return {
			protocol: 1,
			appId: environment.appId,
			environment: environment.env,
			namespaceId: namespace.id,
			projectId: namespaceTarget.projectId,
			serviceId,
			hostname: artifact.target.deployService,
		}
	}
	const admit = async (
		owner: ManagedOwner,
		signal: AbortSignal,
		readRetainedCheckpoint?: (id: string) => Promise<JsonValue | null>,
	): Promise<{ markerRecordId: string; binding: ConfirmedManagedBinding }> => {
		signal.throwIfAborted()
		const service = await api.getService({ serviceId: owner.serviceId, signal })
		if (service.id !== owner.serviceId || service.projectId !== owner.projectId || service.name !== owner.hostname || !service.activeAppVersionId) {
			throw new Error('Zerops managed service has missing or different coordinates')
		}
		signal.throwIfAborted()
		const records = await api.listServiceEnv({ serviceId: owner.serviceId, signal })
		const record = records.find((entry) => entry.key === MANAGED_ENVIRONMENT_MARKER)
		if (record === undefined) throw new Error('Zerops legacy service has no managed-environment ownership marker')
		const marker = parseManagedMarker(record.content)
		if (service.activeAppVersionId === marker.initialCodelessAppVersionId) {
			return admitManagedEnvironment({ owner, records, observedActiveAppVersionId: service.activeAppVersionId, prior: { kind: 'bootstrap' } })
		}
		if (readRetainedCheckpoint === undefined) throw new Error('Zerops managed deployment requires exact retained checkpoint lookup')
		signal.throwIfAborted()
		const checkpoint = await readRetainedCheckpoint(service.activeAppVersionId)
		signal.throwIfAborted()
		if (checkpoint === null) throw new Error('Zerops active version has no retained owned binding')
		return admitManagedEnvironment({ owner, records, observedActiveAppVersionId: service.activeAppVersionId, prior: { kind: 'retained', checkpoint } })
	}
	const originalArtifact = async (environment: ProviderEnvironment, state: ZeropsRunState): Promise<FabrikaManifest> => {
		const artifact = artifactFor(environment)
		const placement = resolvedEnvironment(environment, { requireReady: false })
		if (
			placement.target.serviceId !== state.serviceId || placement.projectId !== state.projectId || placement.namespace.id !== state.namespaceId
			|| artifact.target.deployService !== state.hostname || artifact.target.sourceDescriptor.sha256 !== state.descriptorSha256
			|| await hashFabrikaManifest(artifact) !== state.originalArtifactSha256
		) throw new Error('Zerops recovery artifact identity changed')
		await verifyZeropsArtifactSourceDescriptor(artifact.target.sourceDescriptor)
		if (prepareZeropsDescriptor(artifact.target.sourceDescriptor.contents, artifact.target.zeropsSetup).setup !== state.setup) {
			throw new Error('Zerops recovery setup changed')
		}
		return artifact
	}
	const cleanup = (state: ZeropsRunState, signal: AbortSignal): Promise<boolean> =>
		cleanupManagedReservation({
			api,
			source: options.source,
			runId: state.runId,
			appVersionId: state.appVersionId,
			signal,
			sleep: options.sourceCancelSleep ?? defaultSleep,
		})
	const assertRuntimeEnvironment = (environment: ProviderEnvironment): void => {
		const artifact = artifactFor(environment)
		const target = decodeEnvironment(environment).target
		if (
			artifact.target.runtimeRoles === undefined || target.runtimeRoles === undefined
			|| JSON.stringify(artifact.target.runtimeRoles) !== JSON.stringify(target.runtimeRoles)
		) throw new Error('Zerops runtime placement requires matching role metadata')
		if (typeof options.runtimePlacement?.open !== 'function') throw new Error('Zerops runtime roles require the private placement lifecycle')
	}

	/**
	 * A variable written through the env API resolves `${host_KEY}` at container start like `run.envVariables`
	 * does, across services whatever `envIsolation` says — so an unchecked secret reads the proxy's key.
	 */
	const assertOwnReferencesOnly = (environment: ProviderEnvironment, name: string, value: string): void => {
		// A secret naming no service at all must not start failing on an artifact that no longer parses.
		if (serviceReferenceHosts(name).length === 0 && serviceReferenceHosts(value).length === 0) return
		const allowed = allowedReferenceHosts(manifestServiceHostnames(artifactFor(environment)))
		const foreign = foreignReferenceHost(name, allowed) ?? foreignReferenceHost(value, allowed)
		if (foreign !== null) {
			throw new ProviderSecretError(`zerops: secret \`${name}\` references service \`${foreign}\`, which this app does not own`, 'foreignReference')
		}
	}

	const reconcileActiveSchema = async (
		input: ProviderReconcileInput,
		state: ZeropsRunState,
		artifact: FabrikaManifest,
		signal: AbortSignal,
	): Promise<void> => {
		if (artifact.app.schema === undefined || options.propustkaUrl === undefined) return
		const runtimeTarget: ZeropsRuntimeTarget = {
			projectId: state.projectId,
			serviceId: state.serviceId,
			accessToken: options.accessToken,
			...(options.apiBaseUrl !== undefined ? { apiBaseUrl: options.apiBaseUrl } : {}),
			propustkaUrl: options.propustkaUrl,
			...(options.adminKey !== undefined ? { adminKey: options.adminKey } : {}),
		}
		const reconcileSchema = options.reconcileSchema ?? defaultZeropsCollaborators(runtimeTarget).reconcileSchema
		signal.throwIfAborted()
		await reconcileSchema({
			url: options.propustkaUrl,
			app: artifact.app.id,
			schema: artifact.app.schema,
			...(input.returnOrigins === undefined || input.returnOrigins.length === 0 ? {} : { returnOrigins: input.returnOrigins }),
			adminKey: options.adminKey,
			signal,
		})
	}

	const reconcileTriggered = async (
		input: ProviderReconcileInput,
		state: ZeropsRunState,
		signal: AbortSignal,
	): Promise<ProviderReconcileOutcome> => {
		signal.throwIfAborted()
		const processId = state.phase === 'build_triggered' ? state.processId : undefined
		let processFinished = processId === undefined
		if (processId !== undefined) {
			const process = await api.getProcess({ processId, signal })
			if (process.id !== processId) throw new Error('Zerops process response has different coordinates')
			processFinished = process.status === ZEROPS_PROCESS_FINISHED
			if (process.status !== undefined && ZEROPS_PROCESS_TERMINAL.has(process.status) && !processFinished) return { state: 'failed' }
		}
		let version: ZeropsAppVersion | null
		try {
			version = await getVersion({ appVersionId: state.appVersionId, signal })
		} catch {
			signal.throwIfAborted()
			return { state: 'running' }
		}
		if (version === null) return { state: 'failed' }
		if (version.id !== state.appVersionId || (version.serviceStackId !== undefined && version.serviceStackId !== state.serviceId)) {
			throw new Error('Zerops app-version response has different coordinates')
		}
		if (version.status === ZEROPS_ACTIVE) {
			if (!processFinished) return { state: 'running' }
			let artifact: FabrikaManifest
			try {
				artifact = await originalArtifact(input.environment, state)
			} catch {
				signal.throwIfAborted()
				return { state: 'failed' }
			}
			await reconcileActiveSchema(input, state, artifact, signal)
			return { state: 'succeeded' }
		}
		if (version.status !== undefined && ZEROPS_TERMINAL.has(version.status)) return { state: 'failed' }
		return { state: 'running' }
	}

	const assertSourceBinding = (
		input: Pick<ProviderDeployInput, 'app'>,
		binding: ProviderSourceBinding | undefined,
	): void => {
		const connectionId = input.app.source.githubConnectionId
		const installationId = input.app.source.githubInstallationId
		if (binding === undefined) {
			if (connectionId !== undefined || installationId !== undefined) {
				throw new Error('Zerops private source requires an explicit transport binding')
			}
			return
		}
		if (connectionId !== binding.connectionId || installationId !== binding.installationId) {
			throw new Error('Zerops source transport binding has different application coordinates')
		}
	}

	const resolveSource = async (
		input: ProviderSourceResolutionInput,
		binding?: ProviderSourceBinding,
	): Promise<ProviderSourceResolution> => {
		assertSourceBinding(input, binding)
		const registration = normalizeRegistration({ app: input.app, environment: input.environment })
		const artifact = decodeEnvelope('artifact', 'zerops', registration.environment.artifact, zeropsArtifactCodec)
		await verifyZeropsArtifactSourceDescriptor(artifact.target.sourceDescriptor)
		const base = {
			runId: input.runId,
			repository: normalizeZeropsSourceRepository(registration.app.source.repoUrl),
			requestedRef: registration.app.source.ref,
			...(input.expectedCommitSha === undefined ? {} : { expectedCommitSha: input.expectedCommitSha }),
			descriptorSha256: artifact.target.sourceDescriptor.sha256,
			signal: input.signal,
		}
		let result: ZeropsSourceResolveResult
		if (binding === undefined) {
			result = await options.source.resolve(base)
		} else {
			const resolveV2 = options.source.resolveV2
			if (resolveV2 === undefined) throw new Error('Zerops keyed source transport is unavailable')
			result = await resolveV2.call(options.source, {
				...base,
				privateBinding: { connectionId: binding.connectionId, installationId: binding.installationId },
			})
		}
		if (
			result.runId !== input.runId
			|| result.descriptorSha256 !== artifact.target.sourceDescriptor.sha256
			|| (input.expectedCommitSha !== undefined && result.commitSha !== input.expectedCommitSha)
		) throw new Error('Zerops source resolution returned different coordinates')
		return { commitSha: result.commitSha }
	}

	const controlProvider: ZeropsControlProvider = {
		id: 'zerops',
		normalizeRegistration,
		observeRun: async (input) => {
			if (hasRuntimeRoles(input.environment) || hasPlacementState(input.providerState)) return { state: 'unknown' }
			const parsed = z.object({ phase: z.literal('build_triggered'), appVersionId: z.string().min(1), processId: z.string().min(1) }).safeParse(
				input.providerState,
			)
			if (!parsed.success || parsed.data.appVersionId !== input.externalId) return { state: 'unknown' }
			const state = parsed.data
			let placement: ReturnType<typeof resolvedEnvironment>
			let manifest: FabrikaManifest
			try {
				placement = resolvedEnvironment(input.environment, { requireReady: false })
				manifest = artifactFor(input.environment)
			} catch {
				return { state: 'unknown' }
			}
			if (state.phase !== 'build_triggered' || state.processId === undefined) return { state: 'unknown' }
			const signal = abortSignal()
			const service = await api.getService({ serviceId: placement.target.serviceId, signal })
			if (
				service.id !== placement.target.serviceId || service.projectId !== placement.projectId
				|| service.name !== manifest.target.deployService
			) return { state: 'unknown' }
			const process = await api.getProcess({ processId: state.processId, signal })
			const version = await api.getAppVersion({ appVersionId: state.appVersionId, signal })
			if (
				process.id !== state.processId || process.serviceStackId !== service.id || process.appVersionId !== state.appVersionId
				|| version.id !== state.appVersionId || version.serviceStackId !== service.id
				|| (version.projectId !== undefined && version.projectId !== placement.projectId)
				|| version.status === undefined
			) return { state: 'unknown' }
			if (process.status === 'RUNNING' || process.status === 'PENDING') return { state: 'running' }
			if (process.status !== undefined && ZEROPS_PROCESS_TERMINAL.has(process.status) && ZEROPS_TERMINAL.has(version.status)) {
				return { state: 'terminal' }
			}
			return { state: 'unknown' }
		},
		observeDeployment: async (input) => {
			if (hasRuntimeRoles(input.environment)) return { externalId: null }
			const registration = normalizeRegistration({ app: input.app, environment: input.environment })
			const decoded = decodeEnvironment(registration.environment)
			if (decoded.namespaceTarget.ready !== true) return { externalId: null }
			const placement = resolvedEnvironment(registration.environment, { requireReady: true })
			const manifest = artifactFor(registration.environment)
			const service = await api.getService({ serviceId: placement.target.serviceId, signal: input.signal })
			if (
				service.id !== placement.target.serviceId || service.projectId !== placement.projectId
				|| service.name !== manifest.target.deployService || service.status !== 'ACTIVE'
				|| service.activeAppVersionId === undefined || service.activeAppVersionId === ''
			) return { externalId: null }
			const version = await api.getAppVersion({ appVersionId: service.activeAppVersionId, signal: input.signal })
			if (
				version.id !== service.activeAppVersionId || version.status !== ZEROPS_ACTIVE
				|| (version.serviceStackId !== undefined && version.serviceStackId !== service.id)
				|| (version.projectId !== undefined && version.projectId !== placement.projectId)
			) return { externalId: null }
			const current = await api.getService({ serviceId: service.id, signal: input.signal })
			if (
				current.id !== service.id || current.projectId !== service.projectId || current.name !== service.name
				|| current.status !== 'ACTIVE' || current.activeAppVersionId !== version.id
			) return { externalId: null }
			return { externalId: version.id }
		},
		/**
		 * A Zerops artifact IS the compiled manifest, so the declaration is right here and core can refuse
		 * a variable this app would never read. An artifact that will not decode answers `undefined`
		 * rather than an empty set: a broken envelope is a registration problem, and reporting it as an
		 * undeclared variable would point the operator at the wrong thing.
		 */
		declaredVariables: ({ artifact }) => {
			try {
				return decodeEnvelope('artifact', 'zerops', artifact, zeropsArtifactCodec).app.pipeline.vars
			} catch {
				return undefined
			}
		},
		resolveSource: (input) => resolveSource(input),
		resolveSourceWithBinding: (input) => resolveSource(input, input.sourceBinding),
		deploy: async (input: ProviderDeployInput): Promise<ProviderDeployOutcome> => {
			input.signal.throwIfAborted()
			assertAuthoredManagedInputs({
				variableNames: Object.keys(input.vars),
				secretNames: Object.keys(input.secrets),
				variableValues: input.vars,
				secretValues: input.secrets,
			})
			assertSourceBinding(input, sourceBindings.get(input.runId))
			const registration = normalizeRegistration({ app: input.app, environment: input.environment })
			const roleArtifact = decodeEnvelope('artifact', 'zerops', registration.environment.artifact, zeropsArtifactCodec)
			if (roleArtifact.target.runtimeRoles !== undefined) {
				if (options.runtimePlacement === undefined) throw new Error('Zerops runtime roles require the private placement lifecycle')
				const placement = resolvedEnvironment(registration.environment, { requireReady: true })
				const runtimeRoles = roleArtifact.target.runtimeRoles
				if (!IMMUTABLE_GIT_OBJECT.test(input.app.source.ref) || placement.target.serviceId !== placement.proxyServiceId) {
					throw new Error('Zerops runtime placement requires exact source and stable gateway coordinates')
				}
				const target: ZeropsRuntimeTarget = {
					projectId: placement.projectId,
					serviceId: placement.target.serviceId,
					accessToken: options.accessToken,
					runtimeRoles,
					source: {
						runId: input.runId,
						repository: normalizeZeropsSourceRepository(input.app.source.repoUrl),
						commitSha: input.app.source.ref,
						...(input.app.source.githubInstallationId === undefined ? {} : { githubInstallationId: input.app.source.githubInstallationId }),
					},
				}
				return options.execute(runtimeProvider.runtime, {
					appId: input.app.id,
					env: input.environment.env,
					...(input.environment.domain === undefined ? {} : { domain: input.environment.domain }),
					...(input.returnOrigins === undefined ? {} : { returnOrigins: input.returnOrigins }),
					cwd: input.app.source.workerDir ?? '.',
					secrets: input.secrets,
					vars: input.vars,
					managedEnvironment: input.managedEnvironment,
					dryRun: input.dryRun,
					signal: input.signal,
					events: input.events,
					target: runtimeProvider.encodeTarget(target),
					artifact: registration.environment.artifact,
				})
			}
			const managedEnvironment = parseManagedValues(input.managedEnvironment)
			const placement = resolvedEnvironment(registration.environment, { requireReady: true })
			const proxyServiceId = placement.proxyServiceId
			if (proxyServiceId === undefined) {
				throw new Error(`Zerops deployment namespace \`${placement.namespace.id}\` has no proxy service id`)
			}
			const proxySource = placement.proxySource
			if (proxySource === undefined) {
				throw new Error(`Zerops deployment namespace \`${placement.namespace.id}\` is unpinned; explicit migration is required`)
			}
			await verifyZeropsNamespaceProxySource(proxySource)
			const artifact = decodeEnvelope('artifact', 'zerops', registration.environment.artifact, zeropsArtifactCodec)
			await verifyZeropsArtifactSourceDescriptor(artifact.target.sourceDescriptor)
			let source: ZeropsRuntimeTarget['source']
			if (!input.dryRun) {
				if (!IMMUTABLE_GIT_OBJECT.test(input.app.source.ref)) {
					throw new Error('Zerops deploy source must be an exact lowercase Git object id')
				}
				source = {
					runId: input.runId,
					repository: normalizeZeropsSourceRepository(input.app.source.repoUrl),
					commitSha: input.app.source.ref,
					...(input.app.source.githubInstallationId === undefined
						? {}
						: { githubInstallationId: input.app.source.githubInstallationId }),
				}
			}
			let managedAdmission: ZeropsRuntimeTarget['managedAdmission']
			if (!input.dryRun) {
				const owner = ownerFor(registration.environment, artifact, placement.target.serviceId)
				const admitted = await admit(owner, input.signal, input.readRetainedCheckpoint)
				managedAdmission = { owner, markerRecordId: admitted.markerRecordId }
				input.signal.throwIfAborted()
				await options.beforeDeploy?.({
					appId: input.app.id,
					env: input.environment.env,
					namespaceId: placement.namespace.id,
					target: {
						serviceId: placement.target.serviceId,
						projectId: placement.projectId,
						proxyServiceId,
						proxySource,
					},
					artifact,
					api,
					signal: input.signal,
				})
			}
			const runtimeTarget: ZeropsRuntimeTarget = {
				projectId: placement.projectId,
				serviceId: placement.target.serviceId,
				accessToken: options.accessToken,
				...(managedAdmission === undefined ? {} : { managedAdmission }),
				...(source === undefined ? {} : { source }),
				...(options.apiBaseUrl !== undefined ? { apiBaseUrl: options.apiBaseUrl } : {}),
				...(options.propustkaUrl !== undefined ? { propustkaUrl: options.propustkaUrl } : {}),
				...(options.adminKey !== undefined ? { adminKey: options.adminKey } : {}),
			}
			const accepted: { id?: string; state?: JsonValue } = {}
			const result = await options.execute(runtimeProvider.runtime, {
				appId: input.app.id,
				env: input.environment.env,
				...(input.environment.domain !== undefined ? { domain: input.environment.domain } : {}),
				...(input.returnOrigins === undefined ? {} : { returnOrigins: input.returnOrigins }),
				cwd: input.app.source.workerDir ?? '.',
				secrets: input.secrets,
				vars: input.vars,
				managedEnvironment,
				dryRun: input.dryRun,
				signal: input.signal,
				events: {
					log: input.events.log,
					externalId: async (id, state) => {
						await input.events.externalId(id, state)
						accepted.id = id
						accepted.state = state
					},
					checkpoint: async (state) => {
						await input.events.checkpoint(state)
						accepted.state = state
					},
				},
				target: runtimeProvider.encodeTarget(runtimeTarget),
				artifact: registration.environment.artifact,
			})
			input.signal.throwIfAborted()
			if (result.state === 'succeeded' || accepted.id === undefined) return result
			try {
				const reconcile = controlProvider.reconcile
				if (reconcile === undefined) return { state: 'running' }
				return await reconcile({
					runId: input.runId,
					externalId: accepted.id,
					environment: input.environment,
					signal: input.signal,
					...(accepted.state === undefined ? {} : { providerState: accepted.state }),
					...(input.returnOrigins === undefined ? {} : { returnOrigins: input.returnOrigins }),
					checkpoint: input.events.checkpoint,
				})
			} catch {
				input.signal.throwIfAborted()
				return { state: 'running' }
			}
		},
		deployWithBinding: async (input) => {
			const { sourceBinding, ...deployInput } = input
			assertSourceBinding(deployInput, sourceBinding)
			if (sourceBindings.has(input.runId)) throw new Error('Zerops source transport binding is already active for this run')
			sourceBindings.set(input.runId, sourceBinding)
			try {
				return await controlProvider.deploy(deployInput)
			} finally {
				if (sourceBindings.get(input.runId) === sourceBinding) sourceBindings.delete(input.runId)
			}
		},
		cancel: async (input) => {
			if (hasRuntimeRoles(input.environment) || hasPlacementState(input.providerState)) {
				assertRuntimeEnvironment(input.environment)
				if (!hasRuntimeRoles(input.environment)) throw new Error('Zerops runtime placement recovery lost its role metadata')
				const cancel = options.runtimePlacement?.cancel
				if (cancel === undefined) throw new Error('Zerops runtime placement cancellation requires durable reconciliation')
				return cancel(input)
			}
			const signal = input.signal
			signal.throwIfAborted()
			const state = await parseRunState(input)
			if (state.phase === 'managed_env_staging' || state.phase === 'managed_env_staged' || state.phase === 'source_uploaded') {
				return { state: await cleanup(state, signal) ? 'settled' : 'pending' }
			}
			let version = await getVersion({ appVersionId: state.appVersionId, signal })
			if (version === null) return { state: 'settled' }
			if (version.id !== state.appVersionId) throw new Error('Zerops app-version response has different coordinates')
			if (version.status !== undefined && ZEROPS_TERMINAL.has(version.status)) return { state: 'settled' }
			if (version.status === undefined || version.status === 'UPLOADING') return { state: 'pending' }
			signal.throwIfAborted()
			await api.cancelBuild({ appVersionId: state.appVersionId, signal })
			version = await getVersion({ appVersionId: state.appVersionId, signal })
			if (version === null) return { state: 'settled' }
			if (version.id !== state.appVersionId) throw new Error('Zerops app-version response has different coordinates')
			return { state: version.status !== undefined && ZEROPS_TERMINAL.has(version.status) ? 'settled' : 'pending' }
		},
		reconcile: async (input): Promise<ProviderReconcileOutcome> => {
			if (hasRuntimeRoles(input.environment) || hasPlacementState(input.providerState)) {
				assertRuntimeEnvironment(input.environment)
				if (!hasRuntimeRoles(input.environment)) throw new Error('Zerops runtime placement recovery lost its role metadata')
				const reconcile = options.runtimePlacement?.reconcile
				if (reconcile === undefined) throw new Error('Zerops runtime placement reconciliation is unavailable')
				return reconcile(input)
			}
			const signal = input.signal
			signal.throwIfAborted()
			const state = await parseRunState(input)
			if (state.phase === 'managed_env_staging' || state.phase === 'managed_env_staged') {
				return { state: await cleanup(state, signal) ? 'failed' : 'running' }
			}
			if (state.phase === 'source_uploaded') {
				let artifact: FabrikaManifest
				try {
					artifact = await originalArtifact(input.environment, state)
					signal.throwIfAborted()
					confirmStagedManagedBinding(state, await api.listServiceEnv({ serviceId: state.serviceId, signal }))
				} catch {
					signal.throwIfAborted()
					return { state: await cleanup(state, signal) ? 'failed' : 'running' }
				}
				const requested: ZeropsRunState = { ...state, phase: 'build_trigger_requested' }
				try {
					signal.throwIfAborted()
					await input.checkpoint(encodeManagedCheckpoint(requested))
				} catch {
					signal.throwIfAborted()
					return { state: 'running' }
				}
				let process: ZeropsProcess
				try {
					signal.throwIfAborted()
					const descriptor = prepareManagedDescriptor(artifact.target.sourceDescriptor.contents, state.setup, state.binding)
					process = await api.buildAndDeployAppVersion({
						appVersionId: state.appVersionId,
						zeropsYaml: descriptor.contents,
						zeropsYamlSetup: descriptor.setup,
						signal,
					})
				} catch {
					signal.throwIfAborted()
					return reconcileTriggered(input, requested, signal)
				}
				const triggered: ZeropsRunState = { ...requested, phase: 'build_triggered', processId: process.id }
				signal.throwIfAborted()
				if (process.appVersionId !== undefined && process.appVersionId !== state.appVersionId) return { state: 'running' }
				try {
					await input.checkpoint(encodeManagedCheckpoint(triggered))
				} catch {
					signal.throwIfAborted()
					return { state: 'running' }
				}
				return reconcileTriggered(input, triggered, signal)
			}
			return reconcileTriggered(input, state, signal)
		},
		secrets: {
			put: async (input) => {
				assertAuthoredManagedName(input.name)
				assertNoManagedReferences(input.value)
				if (hasRuntimeRoles(input.environment)) {
					assertRuntimeEnvironment(input.environment)
					const put = options.runtimePlacement?.secrets?.put
					if (put === undefined) throw new ProviderSecretError('Zerops runtime placement trusted credential recipient is unavailable', 'foreignReference')
					return put(input)
				}
				assertOwnReferencesOnly(input.environment, input.name, input.value)
				const target = decodeEnvironment(input.environment).target
				await api.putServiceEnv({
					serviceId: target.serviceId,
					key: input.name,
					value: input.value,
					signal: abortSignal(),
				})
				return { valueRef: `zerops:${target.serviceId}/${encodeURIComponent(input.name)}` }
			},
			delete: async (input) => {
				assertAuthoredManagedName(input.name)
				if (hasRuntimeRoles(input.environment)) {
					assertRuntimeEnvironment(input.environment)
					const remove = options.runtimePlacement?.secrets?.delete
					if (remove === undefined) {
						throw new ProviderSecretError('Zerops runtime placement trusted credential recipient is unavailable', 'foreignReference')
					}
					return remove(input)
				}
				const target = decodeEnvironment(input.environment).target
				const variables = await api.listServiceEnv({ serviceId: target.serviceId, signal: abortSignal() })
				const found = variables.find((variable) => variable.key === input.name)
				if (found !== undefined) {
					await api.deleteServiceEnv({ envId: found.id, signal: abortSignal() })
				}
			},
		},
		...(namespaceCapabilities === undefined
			? {}
			: {
				namespaces: {
					...namespaceCapabilities,
					prepareRegistration: async (input) => {
						const artifact = decodeEnvelope('artifact', 'zerops', input.registration.environment.artifact, zeropsArtifactCodec)
						if (artifact.target.runtimeRoles !== undefined) {
							const prepare = options.runtimePlacement?.prepareRegistration
							if (prepare === undefined || typeof options.runtimePlacement?.open !== 'function') {
								throw new Error('Zerops runtime roles require private registration placement')
							}
							const prepared = normalizeRegistration(await prepare(input))
							if (JSON.stringify(artifactFor(prepared.environment).target.runtimeRoles) !== JSON.stringify(artifact.target.runtimeRoles)) {
								throw new Error('Zerops runtime placement registration lost its role metadata')
							}
							return prepared
						}
						if (hasRuntimeRoles(input.registration.environment)) throw new Error('Zerops runtime placement registration lost its artifact roles')
						const { namespace, namespaceTarget } = decodeNamespace(input.registration.environment)
						if (namespaceTarget.ready !== true || namespaceTarget.projectId === undefined) {
							throw new Error(`Zerops deployment namespace \`${namespace.id}\` is not ready`)
						}
						const projectId = namespaceTarget.projectId
						const manifest = decodeEnvelope('artifact', 'zerops', input.registration.environment.artifact, zeropsArtifactCodec)
						assertFabrikaManifestCoordinates(manifest.app, {
							appId: input.registration.app.id,
							env: input.registration.environment.env,
						})
						const hostnames = manifestServiceHostnames(manifest)
						const existing = input.existingRegistration
						if (existing !== undefined) {
							const prior = normalizeRegistration(existing)
							const priorNamespace = decodeNamespace(prior.environment)
							const priorManifest = artifactFor(prior.environment)
							if (
								prior.app.id !== input.registration.app.id || prior.environment.env !== input.registration.environment.env
								|| priorNamespace.namespace.id !== namespace.id || priorNamespace.namespace.env !== namespace.env
								|| priorNamespace.namespace.exclusiveAppId !== namespace.exclusiveAppId
								|| priorNamespace.namespaceTarget.projectId !== projectId
								|| priorNamespace.namespaceTarget.proxyServiceId !== namespaceTarget.proxyServiceId
								|| priorNamespace.namespaceTarget.postgresServiceId !== namespaceTarget.postgresServiceId
								|| priorManifest.target.runtimeRoles !== undefined
								|| priorManifest.target.deployService !== manifest.target.deployService
								|| JSON.stringify(priorManifest.target.importDocument) !== JSON.stringify(manifest.target.importDocument)
								|| JSON.stringify(priorManifest.target.namespaceResources) !== JSON.stringify(manifest.target.namespaceResources)
							) throw new Error('Zerops registration update changed its ownership or declared service topology')
							const stored = decodeEnvironment(prior.environment).target
							const requestedId = z.object({ serviceId: z.string().min(1).optional() }).parse(input.registration.environment.target.payload).serviceId
							if (requestedId !== undefined && requestedId !== stored.serviceId) throw new Error('Zerops registration update changed its deploy service id')
							for (const declaration of manifest.target.importDocument.services) {
								const hostname = declaration['hostname']
								if (typeof hostname !== 'string') throw new Error('Zerops registration service hostname is invalid')
								const service = await api.findService({ projectId, hostname, signal: input.signal })
								if (service === null) throw new Error('Zerops registration update is missing a declared service')
								assertProvisionedService(service, projectId, hostname)
								if (service.base !== declaration['type']) throw new Error('Zerops registration update found a different remote service type')
								if (hostname === manifest.target.deployService && service.id !== stored.serviceId) {
									throw new Error('Zerops registration update found a different remote deploy service id')
								}
							}
							await admit(ownerFor(prior.environment, manifest, stored.serviceId), input.signal, input.readRetainedCheckpoint)
							return normalizeRegistration({
								app: input.registration.app,
								environment: { ...input.registration.environment, target: prior.environment.target },
							})
						}
						const observed = await Promise.all(hostnames.map(async (hostname) => ({
							hostname,
							service: await api.findService({ projectId, hostname, signal: input.signal }),
						})))
						const present = observed.filter((entry) => entry.service !== null)
						if (present.length !== 0 && present.length !== observed.length) {
							throw new Error(`Zerops registration found only ${present.length} of ${observed.length} declared services`)
						}
						if (present.length !== 0) {
							throw new Error('Zerops registration found existing services without a provisioning receipt; refusing adoption')
						}
						input.signal.throwIfAborted()
						const imported = await api.importServices({
							projectId,
							yaml: renderFabrikaProvisioningYaml(manifest),
							signal: input.signal,
						})
						const finishedProcesses = await waitForProvisioning({ api, result: imported, sleep: options.sleep ?? defaultSleep, signal: input.signal })
						if (imported.projectId !== projectId || hostnames.some((hostname) => !imported.services.some((service) => service.name === hostname))) {
							throw new Error('Zerops registration import returned incomplete service receipts')
						}
						const discovered = imported.services.find((service) => service.name === manifest.target.deployService)
						if (discovered === undefined || discovered.id === '') {
							throw new Error(`Zerops import did not create deploy service \`${manifest.target.deployService}\``)
						}
						if (present.length === 0) {
							input.signal.throwIfAborted()
							const service = await api.getService({ serviceId: discovered.id, signal: input.signal })
							const owner = ownerFor(input.registration.environment, manifest, discovered.id)
							const creation = confirmCodelessManagedService({
								owner,
								imported,
								finishedProcesses,
								service,
								provisioningDocument: {
									...manifest.target.importDocument,
									services: manifest.target.importDocument.services.map((entry) => ({ ...entry, override: false, startWithoutCode: true })),
								},
							})
							await createManagedMarker({ api, owner, creation, signal: input.signal, sleep: options.sleep ?? defaultSleep })
						}
						return normalizeRegistration({
							app: input.registration.app,
							environment: {
								...input.registration.environment,
								target: envelope(zeropsStoredTargetCodec, { serviceId: discovered.id }),
							},
						})
					},
				},
			}),
	}
	return controlProvider
}
