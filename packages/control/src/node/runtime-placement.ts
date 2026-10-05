import { deploy } from '@fabrika/engine'
import {
	createZeropsApi,
	createZeropsCandidateVerifier,
	createZeropsRuntimePlacementFactory,
	createZeropsRuntimePreviewPlacementFactory,
	matchesRuntimeBase,
	parseFabrikaManifest,
	parseZeropsRuntimeRolePlacementBinding,
	parseZeropsRuntimeVersionAssignment,
	parseZeropsTrustedEnvironment,
	parseZeropsTrustedEnvironmentContract,
	planZeropsRuntimePlacement,
	zeropsRuntimeAllocationSha256,
	zeropsRuntimePlacementSourceIdentity,
} from '@fabrika/provider-zerops'
import type {
	ZeropsControlProviderOptions,
	ZeropsRuntimeAllocationReceipt,
	ZeropsRuntimePlacementOptions,
	ZeropsRuntimePlacementRun,
	ZeropsRuntimeRolePlacementBinding,
	ZeropsRuntimeRolePlacementPlan,
	ZeropsRuntimeRoleSourceIdentity,
	ZeropsRuntimeUploadInput,
	ZeropsRuntimeUploadReceipt,
	ZeropsRuntimeVersionAssignment,
	ZeropsTrustedRuntimeUploadReceipt,
} from '@fabrika/provider-zerops'
import type { HttpZeropsPreparedArtifactClient } from '@fabrika/source-zerops/prepared-transport'
import { createHttpZeropsSourceProbeBridge } from '@fabrika/source-zerops/probe-relay'
import { createHash } from 'node:crypto'
import { z } from 'zod'
import { fail } from '../api/domain'
import { RuntimePlacementRepository } from '../db/runtime-placement'
import { deliveryRegistrationIdentity } from '../delivery-registration'
import type { Env } from '../env'
import { parseHostedDeliveryBinding, parseHostedDeliveryBindingsConfig } from '../hosted-delivery-binding'
import { resolvePublishedDeployment } from '../published-deployment'
import { runtimePreviewCandidateSchema, runtimePreviewRequestSchema, runtimeVersionAssignmentLookupSchema } from '../runtime-preview-contract'
import type {
	RuntimePreviewCandidate,
	RuntimePreviewInspection,
	RuntimePreviewRequest,
	RuntimeVersionAssignmentLookup,
} from '../runtime-preview-contract'
import { VaultSecretResolver } from '../secret-resolver'
import { Vault } from '../vault'
import type { createControlRuntimeAllocations } from './runtime-allocations'
import type { ZeropsRuntimeSelection } from './zerops-runtime-selection'
import { parseZeropsRuntimeSelectionRequest } from './zerops-runtime-selection'
import type { ZeropsNativeRuntimeSelectionBridge } from './zerops-runtime-selection-native'

const credentialSchema = z.object({
	bindingId: z.string().uuid(),
	appId: z.string().min(1).max(200),
	env: z.string().min(1).max(200),
	refs: z.record(z.string(), z.string().regex(/^(?:env:[A-Z][A-Z0-9_]*|vault:[A-Za-z0-9-]+)$/)),
}).strict()
export function parseRuntimePlacementCredentials(text: string) {
	const entries = z.array(credentialSchema).min(1).max(128).parse(JSON.parse(text))
	if (new Set(entries.map(entry => entry.bindingId)).size !== entries.length) throw new Error('duplicate runtime credential binding')
	for (const entry of entries) {
		if (
			Object.keys(entry.refs).some(name =>
				!['FABRIKA_CURSOR_KEY', 'FABRIKA_IAM_RPC_KEY', 'FABRIKA_DATA_IAM_KEY', 'FABRIKA_DATA_INSPECTION_KEY', 'FABRIKA_PROBE_SOURCE_KEY'].includes(name)
				&& !/^FABRIKA_INTEGRATION_[A-Z][A-Z0-9_]{0,95}$/.test(name)
			)
		) throw new Error('invalid private runtime credential name')
	}
	return entries
}

const hash = (value: string) => createHash('sha256').update(value).digest('hex')
const same = (left: unknown, right: unknown) => JSON.stringify(left) === JSON.stringify(right)
export interface ControlRuntimePlacementOptions {
	readonly env: Env
	readonly api: ReturnType<typeof createZeropsApi>
	readonly allocations: () => Promise<Awaited<ReturnType<typeof createControlRuntimeAllocations>>>
	readonly source: HttpZeropsPreparedArtifactClient
	readonly selection: ZeropsRuntimeSelection
	readonly bridges: readonly ZeropsNativeRuntimeSelectionBridge[]
	readonly credentials: () => string
	readonly secretSource: Readonly<Record<string, string | undefined>>
	readonly sleep?: ZeropsRuntimePlacementOptions['sleep']
}

export function createControlRuntimePlacement(options: ControlRuntimePlacementOptions): {
	readonly runtimePlacement: NonNullable<ZeropsControlProviderOptions['runtimePlacement']>
	readonly preview: {
		prepare(input: RuntimePreviewRequest, signal: AbortSignal): Promise<RuntimePreviewCandidate>
		inspect(input: RuntimePreviewRequest, signal: AbortSignal): Promise<RuntimePreviewInspection>
	}
	readonly versionAssignments: {
		read(input: RuntimeVersionAssignmentLookup, signal: AbortSignal): Promise<{
			readonly allocation: ZeropsRuntimeAllocationReceipt
			readonly versionAssignment: ZeropsRuntimeVersionAssignment
		}>
	}
} {
	const custody = new RuntimePlacementRepository(options.env.DB)
	function scope(bindingId: string) {
		const found = parseHostedDeliveryBindingsConfig(options.env.FABRIKA_CONTROL_HOSTED_BINDINGS).find(entry => entry.bindingId === bindingId)
		if (found === undefined || found.registration.provider !== 'zerops') fail(403, 'runtime placement binding unavailable')
		return found
	}
	async function context(bindingId: string, binding: ZeropsRuntimeRolePlacementBinding, signal: AbortSignal) {
		const hosted = scope(bindingId)
		const live = await deliveryRegistrationIdentity(options.env.REPOSITORIES, hosted.registration.appId, hosted.registration.env)
		const persisted = await options.env.REPOSITORIES.delivery.getHostedBinding(live.appId, live.env)
		const environment = await options.env.REPOSITORIES.registry.getAppEnv(live.appId, live.env)
		if (
			!same(hosted.registration, live) || !same(hosted, persisted) || environment === null || environment.namespace_id === null
			|| live.appId !== binding.appId || live.env !== binding.env || hosted.source.owner !== binding.repository.owner
			|| hosted.source.repository !== binding.repository.name
		) fail(409, 'runtime placement registration changed')
		const bridges = options.bridges.filter(bridge =>
			bridge.namespaceId === environment.namespace_id && bridge.projectId === binding.trustedProjectId
			&& bridge.proxyServiceId === binding.proxyServiceId
		)
		const bridge = bridges[0]
		if (bridges.length !== 1 || bridge === undefined) fail(409, 'runtime placement private bridge unavailable')
		const credentials = parseRuntimePlacementCredentials(options.credentials()).find(entry => entry.bindingId === bindingId)
		if (credentials === undefined || credentials.appId !== binding.appId || credentials.env !== binding.env) {
			fail(403, 'runtime credentials unavailable')
		}
		signal.throwIfAborted()
		return { hosted, bridge, credentials }
	}
	async function resolveTrustedEnvironment(input: {
		readonly bindingId: string
		readonly binding: ZeropsRuntimeRolePlacementBinding
		readonly plan: ZeropsRuntimeRolePlacementPlan
		readonly contract: Awaited<ReturnType<HttpZeropsPreparedArtifactClient['resolveTrustedEnvironment']>>
		readonly configured: Awaited<ReturnType<typeof context>>
		readonly signal: AbortSignal
	}) {
		const { plan, contract, configured } = input
		const postgres = await options.api.getService({ serviceId: input.binding.allocation.postgresServiceId, signal: input.signal })
		if (
			postgres.id !== input.binding.allocation.postgresServiceId || postgres.projectId !== input.binding.trustedProjectId
			|| postgres.name !== plan.runtimeRoles.postgres || postgres.status !== 'ACTIVE' || postgres.subdomainAccess !== false
			|| !matchesRuntimeBase(postgres.base, 'postgresql:single@18')
		) fail(409, 'private runtime database changed')
		const variables = await options.api.listServiceEnv({ serviceId: postgres.id, signal: input.signal })
		const connections = variables.filter(entry => entry.type === 'SYSTEM' && entry.key === 'connectionString')
		const connection = connections.length === 1 ? connections[0]?.content : undefined
		if (connection === undefined) fail(503, 'private runtime database credential unavailable')
		const databaseUrl = new URL(connection)
		if (
			!['postgres:', 'postgresql:'].includes(databaseUrl.protocol) || databaseUrl.hostname !== postgres.name
			|| (databaseUrl.port !== '' && databaseUrl.port !== '5432')
		) fail(409, 'private runtime database credential changed')
		const vaultKey = options.env.FABRIKA_CONTROL_VAULT_KEY
		const vault = vaultKey === undefined ? undefined : await Vault.create(options.env.DB, vaultKey)
		const resolver = new VaultSecretResolver({ ...(vault === undefined ? {} : { vault }), env: { ...options.secretSource } })
		const values: Record<string, string> = { FABRIKA_DATABASE_URL: connection }
		if (contract.mode === 'full') values['FABRIKA_CANDIDATE_PROBE_KEY'] = configured.bridge.candidateProbeKey
		const expectedRefs = contract.requiredSecrets.filter(name => name !== 'FABRIKA_DATABASE_URL' && name !== 'FABRIKA_CANDIDATE_PROBE_KEY')
		if (!same(Object.keys(configured.credentials.refs).sort(), [...expectedRefs].sort())) fail(409, 'runtime credential ceiling changed')
		for (const name of expectedRefs) {
			const ref = configured.credentials.refs[name]
			if (ref === undefined) fail(409, 'runtime credential unavailable')
			const value = await resolver.resolveSecret(ref, {
				scope: 'platform',
				label: `runtime-trusted:${input.bindingId}/${plan.appId}/${plan.env}/${name}`,
			})
			if (
				Object.entries(options.secretSource).some(([key, secret]) =>
					/(?:PROVISIONING|ADMIN|ACCESS_TOKEN|SOURCE_.*KEY|CONTROL_.*KEY|PROXY_.*KEY|RELAY_.*KEY)/.test(key)
					&& !(name === 'FABRIKA_PROBE_SOURCE_KEY' && key === 'FABRIKA_PROBE_SOURCE_KEY')
					&& secret !== undefined && value === secret
				)
				|| options.bridges.some(bridge => value === bridge.relayKey || value === bridge.candidateProbeKey)
				|| value === options.env.FABRIKA_IAM_PROVISIONING_KEY || value === vaultKey
			) fail(403, 'privileged credential cannot enter a trusted runtime')
			values[name] = value
		}
		for (const name of ['FABRIKA_DATA_INSPECTION_KEY', 'FABRIKA_PROBE_SOURCE_KEY']) {
			if (values[name] !== undefined && Object.entries(values).some(([other, value]) => other !== name && value === values[name])) {
				fail(403, 'runtime authority credentials must be distinct')
			}
		}
		input.signal.throwIfAborted()
		return parseZeropsTrustedEnvironment({ contract, credentials: values })
	}
	async function openContext(input: {
		readonly bindingId: string
		readonly operationId: string
		readonly binding: ZeropsRuntimeRolePlacementBinding
		readonly identity: ZeropsRuntimeRoleSourceIdentity
		readonly manifest: Awaited<ReturnType<HttpZeropsPreparedArtifactClient['resolveManifest']>>
		readonly preview?: RuntimePreviewRequest
		readonly signal: AbortSignal
		readonly publishedRun?: ZeropsRuntimePlacementRun
	}) {
		const allocationSha256 = input.binding.runtimeRoles.allocationSha256
		const registration = await options.source.resolveDataRegistration(input.identity, allocationSha256, input.signal)
		const contract = await options.source.resolveTrustedEnvironment(input.identity, allocationSha256, input.signal)
		const configured = await context(input.bindingId, input.binding, input.signal)
		if (
			!same(registration.placement, input.binding) || !same(zeropsRuntimePlacementSourceIdentity(input.binding), input.identity)
			|| (input.preview !== undefined && registration.datasetId !== input.preview.datasetId)
		) fail(409, 'runtime prepared identity changed')
		const plan = planZeropsRuntimePlacement(input.manifest, input.binding)
		const snapshot = {
			bindingId: input.bindingId,
			operationId: input.operationId,
			hosted: configured.hosted,
			binding: input.binding,
			manifest: input.manifest,
			registration,
			contract,
			credentials: configured.credentials,
			bridge: { ...configured.bridge, relayKey: hash(configured.bridge.relayKey), candidateProbeKey: hash(configured.bridge.candidateProbeKey) },
			preview: input.preview ?? null,
		}
		let identity = JSON.stringify(snapshot)
		const assertCurrent = async (signal: AbortSignal) => {
			const current = await context(input.bindingId, input.binding, signal)
			if (!same(current, configured)) fail(409, 'runtime placement configuration changed')
			const port = await options.allocations()
			const receipt = await port.read({
				bindingId: input.bindingId,
				operationId: input.binding.allocation.request.allocationId,
				revisionId: plan.runtimeRoles.revisionId,
				revisionDigest: input.preview?.revisionDigest ?? (await publishedEvidence(input.publishedRun, signal)).connected.compilation.input.revisionDigest,
			}, signal)
			if (!same(receipt, input.binding.allocation)) fail(409, 'runtime allocation changed during placement')
			const liveBinding = input.identity.kind === 'preview'
				? await options.source.resolveBinding(input.identity, allocationSha256, signal)
				: await options.source.resolvePublishedBinding(input.identity, allocationSha256, signal)
			if (
				!same(liveBinding, input.binding) || !same(await options.source.resolveManifest(input.identity, allocationSha256, signal), input.manifest)
				|| !same(await options.source.resolveTrustedEnvironment(input.identity, allocationSha256, signal), contract)
			) fail(409, 'runtime Source authority changed')
			if (input.publishedRun !== undefined) await publishedEvidence(input.publishedRun, signal)
		}
		const trustedEnvironment = async () => {
			await assertCurrent(input.signal)
			return resolveTrustedEnvironment({ ...input, plan, contract, configured })
		}
		async function upload(value: ZeropsRuntimeUploadInput & { readonly role: 'trusted' }): Promise<ZeropsTrustedRuntimeUploadReceipt>
		async function upload(value: ZeropsRuntimeUploadInput & { readonly role: 'generated' }): Promise<ZeropsRuntimeUploadReceipt>
		async function upload(value: ZeropsRuntimeUploadInput): Promise<ZeropsRuntimeUploadReceipt | ZeropsTrustedRuntimeUploadReceipt>
		async function upload(value: ZeropsRuntimeUploadInput): Promise<ZeropsRuntimeUploadReceipt | ZeropsTrustedRuntimeUploadReceipt> {
			await assertCurrent(value.signal)
			if (
				!same(value.plan, plan) || value.state.attemptId !== input.operationId || value.source.runId !== input.operationId
				|| !same(value.source.repository, plan.repository) || !same(value.source.sourceIdentity, input.identity)
				|| value.descriptorSha256 !== plan.sourceDescriptorSha256
				|| value.state.trustedProjectId !== input.binding.trustedProjectId || value.state.executionProjectId !== input.binding.executionProjectId
				|| value.state.trustedServiceId !== input.binding.allocation.trustedServiceId
				|| value.state.generatedServiceId !== input.binding.allocation.generatedServiceId
				|| value.state.postgresServiceId !== input.binding.allocation.postgresServiceId
				|| value.appVersionId !== (value.role === 'trusted' ? value.state.trustedVersionId : value.state.generatedVersionId)
			) fail(409, 'runtime upload assignment changed')
			if (value.role === 'trusted') {
				if (contract.mode === 'full' && contract.formatVersion !== 2) fail(409, 'new full runtime requires trusted environment v2')
				const assignment = parseZeropsRuntimeVersionAssignment({
					attemptId: value.state.attemptId,
					placement: input.binding,
					trustedVersionId: value.state.trustedVersionId,
					generatedVersionId: value.state.generatedVersionId,
				})
				for (const role of ['trusted', 'generated'] satisfies Array<'trusted' | 'generated'>) {
					const appVersionId = role === 'trusted' ? assignment.trustedVersionId : assignment.generatedVersionId
					const version = await options.api.getAppVersion({ appVersionId, signal: value.signal })
					if (
						version.id !== appVersionId
						|| version.serviceStackId !== (role === 'trusted' ? value.state.trustedServiceId : value.state.generatedServiceId)
						|| version.projectId !== (role === 'trusted' ? value.state.trustedProjectId : value.state.executionProjectId)
					) fail(409, 'native runtime version assignment changed')
				}
				await custody.reserveVersionAssignment(input.operationId, identity, JSON.stringify(assignment))
				return options.source.upload({ ...value, role: 'trusted' })
			}
			return options.source.upload({ ...value, role: 'generated' })
		}
		const verifier = createZeropsCandidateVerifier({
			api: options.api,
			resolveRegistration: value => options.source.resolveProbeRegistration(value),
			privateProbeHttp: createHttpZeropsSourceProbeBridge({
				api: options.api,
				baseUrl: configured.bridge.sourceUrl,
				projectId: configured.bridge.projectId,
				sourceServiceId: configured.bridge.sourceServiceId,
				relayKey: configured.bridge.relayKey,
				candidateProbeKey: configured.bridge.candidateProbeKey,
			}),
		})
		const factoryOptions: ZeropsRuntimePlacementOptions = {
			api: options.api,
			resolveBinding: async () => {
				await assertCurrent(input.signal)
				return input.identity.kind === 'preview'
					? options.source.resolveBinding(input.identity, allocationSha256, input.signal)
					: options.source.resolvePublishedBinding(input.identity, allocationSha256, input.signal)
			},
			trustedEnvironment: async () => {
				const live = await trustedEnvironment()
				if (!same(live, frozenEnvironment)) fail(409, 'runtime trusted credentials changed')
				return live
			},
			admission: {
				async claim(actualPlan, runId, signal) {
					if (runId !== input.operationId || !same(actualPlan, plan)) fail(409, 'runtime placement request changed')
					if (contract.mode === 'full' && contract.formatVersion !== 2) fail(409, 'new full runtime requires trusted environment v2')
					await assertCurrent(signal)
					return {
						attemptId: input.operationId,
						state: await custody.claim(input.operationId, identity, [
							`repository:${plan.repository.owner}/${plan.repository.name}`,
							`environment:${plan.appId}/${plan.env}`,
						]),
					}
				},
				async beforeMutation(attemptId, action, signal) {
					if (attemptId !== input.operationId) fail(409, 'runtime placement attempt changed')
					await assertCurrent(signal)
					await custody.beforeMutation(attemptId, identity, action)
				},
				async finish(attemptId, signal) {
					if (attemptId !== input.operationId) fail(409, 'runtime placement attempt changed')
					await assertCurrent(signal)
					await custody.finish(attemptId, identity)
				},
			},
			installData: async value => {
				await assertCurrent(value.signal)
				return options.source.installData(value)
			},
			upload,
			recordCandidate: async value => {
				await assertCurrent(value.signal)
				await options.source.recordCandidate(value)
			},
			probe: value => verifier.probe(value),
			async activate(value) {
				await assertCurrent(value.signal)
				const candidate = await options.source.resolveSelectedUpstream({
					appId: plan.appId,
					env: plan.env,
					upstream: `${plan.runtimeRoles.trusted}:8080`,
				}, value.signal)
				if (
					!same(candidate.placement, input.binding) || candidate.trustedVersionId !== value.state.trustedVersionId
					|| candidate.generatedVersionId !== value.state.generatedVersionId || candidate.datasetId !== registration.datasetId
					|| candidate.generation !== registration.generation || candidate.definitionSha256 !== registration.definitionSha256
					|| candidate.migrationSha256 !== registration.migration.sha256
				) fail(409, 'runtime candidate custody changed')
				const prior = await options.selection.predecessor({ namespaceId: configured.bridge.namespaceId, appId: plan.appId, env: plan.env }, value.signal)
				const request = parseZeropsRuntimeSelectionRequest({
					operationId: `${input.operationId}-selection`,
					namespaceId: configured.bridge.namespaceId,
					appId: plan.appId,
					env: plan.env,
					revisionId: plan.runtimeRoles.revisionId,
					sourceGeneration: candidate.sourceGeneration,
					migrationSha256: candidate.migrationSha256,
					expectedManifestSha256: prior.expectedManifestSha256,
					expectedProxyVersionId: prior.expectedProxyVersionId,
				})
				await custody.reserveSelection(input.operationId, identity, JSON.stringify({ request, candidate }))
				const result = await options.selection.select(request, value.signal)
				return result.state === 'selected' && result.trustedVersionId === candidate.trustedVersionId
						&& result.generatedVersionId === candidate.generatedVersionId && result.datasetId === candidate.datasetId
					? 'activated'
					: 'unknown'
			},
			...(options.sleep === undefined ? {} : { sleep: options.sleep }),
		}
		const frozenEnvironment = await trustedEnvironment()
		identity = JSON.stringify({
			...snapshot,
			credentialDigests: Object.fromEntries(Object.entries(frozenEnvironment.credentials).map(([name, value]) => [name, hash(value)])),
		})
		return { factoryOptions, plan, identity, registration }
	}
	async function publishedEvidence(run: ZeropsRuntimePlacementRun | undefined, signal: AbortSignal) {
		if (run === undefined || run.target.source === undefined || options.env.DELIVERY_PUBLISHED_ARTIFACT_SOURCE === undefined) {
			fail(409, 'published runtime source authority unavailable')
		}
		const hosted = parseHostedDeliveryBindingsConfig(options.env.FABRIKA_CONTROL_HOSTED_BINDINGS)
			.filter(entry => entry.registration.appId === run.appId && entry.registration.env === run.env)
		const evidence = await resolvePublishedDeployment(
			options.env,
			options.env.DELIVERY_PUBLISHED_ARTIFACT_SOURCE,
			{ runId: run.target.source.runId },
			hosted.map(entry => ({ bindingId: entry.bindingId, appId: entry.registration.appId, env: entry.registration.env })),
			signal,
		)
		if (evidence.subject.expectedCommitSha !== run.target.source.commitSha) fail(409, 'published runtime commit changed')
		return evidence
	}
	async function previewContext(raw: RuntimePreviewRequest, signal: AbortSignal, prepare: boolean) {
		const input = runtimePreviewRequestSchema.parse(raw), hosted = scope(input.bindingId)
		const allocation = await (await options.allocations()).read({
			bindingId: input.bindingId,
			projectId: input.projectId,
			revisionId: input.revisionId,
			revisionDigest: input.revisionDigest,
		}, signal)
		const request = {
			operationId: `preview-${input.operationId}`,
			appId: hosted.registration.appId,
			env: hosted.registration.env,
			revisionId: input.revisionId,
			revisionDigest: input.revisionDigest,
			compilationDigest: input.compilationDigest,
			allocationId: allocation.request.allocationId,
			allocationSha256: zeropsRuntimeAllocationSha256(allocation),
		}
		const observed = prepare
			? { state: 'completed', receipt: await options.source.prepare(request, signal) }
			: await options.source.inspect(request, signal)
		if (observed.state !== 'completed') return null
		const binding = await options.source.resolveBinding(observed.receipt.sourceIdentity, request.allocationSha256, signal)
		const manifest = await options.source.resolveManifest(observed.receipt.sourceIdentity, request.allocationSha256, signal)
		const resolved = await openContext({
			bindingId: input.bindingId,
			operationId: input.operationId,
			binding,
			identity: observed.receipt.sourceIdentity,
			manifest,
			preview: input,
			signal,
		})
		return { input, hosted, binding, manifest, prepared: observed.receipt, ...resolved }
	}
	const inspect = async (raw: RuntimePreviewRequest, signal: AbortSignal): Promise<RuntimePreviewInspection> => {
		const current = await previewContext(raw, signal, false)
		if (current === null) return { state: 'not-found', candidate: null }
		const stored = await custody.get(current.input.operationId)
		if (stored === null) return { state: 'not-found', candidate: null }
		if (stored.identity_json !== current.identity) fail(409, 'runtime preview identity changed')
		if (stored.selection_json === null) return { state: 'unknown', candidate: null }
		const selected = z.object({ request: z.unknown().transform(parseZeropsRuntimeSelectionRequest), candidate: z.unknown() }).strict().parse(
			JSON.parse(stored.selection_json),
		)
		const receipt = await options.selection.inspect(selected.request, signal)
		if (receipt.state !== 'selected') return { state: receipt.state === 'pending' ? 'pending' : 'unknown', candidate: null }
		const predecessor = await options.selection.predecessor({
			namespaceId: selected.request.namespaceId,
			appId: current.plan.appId,
			env: current.plan.env,
		}, signal)
		if (receipt.proxyVersionId !== predecessor.expectedProxyVersionId || receipt.manifestSha256 !== predecessor.expectedManifestSha256) {
			return { state: 'unhealthy', candidate: null }
		}
		const candidate = await options.source.resolveCandidate({
			appId: current.plan.appId,
			env: current.plan.env,
			revisionId: current.input.revisionId,
			sourceGeneration: selected.request.sourceGeneration,
			migrationSha256: selected.request.migrationSha256,
		}, signal)
		if (!same(candidate, selected.candidate) || !same(candidate.placement, current.binding)) fail(409, 'runtime preview candidate changed')
		const probeInput = await options.source.resolveProbeInput({
			appId: current.plan.appId,
			env: current.plan.env,
			revisionId: current.input.revisionId,
			sourceGeneration: candidate.sourceGeneration,
			migrationSha256: candidate.migrationSha256,
		}, signal)
		const health = await current.factoryOptions.probe(probeInput)
		if (health.state !== 'healthy' || !health.dataInvocationOnly || !health.dataRequiresCapability || health.generatedForwardsUserAuthority !== false) {
			return { state: 'unhealthy', candidate: null }
		}
		const { bindingId: _bindingId, ...candidateIdentity } = current.input
		const previewCandidate = runtimePreviewCandidateSchema.parse({
			...candidateIdentity,
			reference: current.input.operationId,
			url: `${predecessor.publicOrigin}/`,
			runtime: 'trusted-generated-data-v1',
		})
		await current.factoryOptions.admission.finish(current.input.operationId, signal)
		return {
			state: 'healthy',
			candidate: previewCandidate,
		}
	}
	return {
		versionAssignments: {
			async read(raw, signal) {
				const lookup = runtimeVersionAssignmentLookupSchema.parse(raw)
				const stored = await custody.get(lookup.placementAttemptId)
				if (stored === null || stored.version_assignment_json === null) fail(404, 'runtime version assignment not found')
				const assignment = parseZeropsRuntimeVersionAssignment(JSON.parse(stored.version_assignment_json))
				const snapshot = z.object({
					bindingId: z.string().uuid(),
					operationId: z.string().uuid(),
					hosted: z.unknown().transform(parseHostedDeliveryBinding),
					binding: z.unknown().transform(parseZeropsRuntimeRolePlacementBinding),
					manifest: z.unknown().transform(value => parseFabrikaManifest(value)),
					registration: z.unknown(),
					contract: z.unknown().transform(parseZeropsTrustedEnvironmentContract),
					credentials: credentialSchema,
					bridge: z.unknown(),
					preview: runtimePreviewRequestSchema.nullable(),
					credentialDigests: z.record(z.string(), z.string().regex(/^[a-f0-9]{64}$/)),
				}).strict().parse(JSON.parse(stored.identity_json))
				if (
					assignment.attemptId !== lookup.placementAttemptId || snapshot.operationId !== lookup.placementAttemptId
					|| snapshot.bindingId !== lookup.bindingId || !same(snapshot.binding, assignment.placement)
					|| assignment.placement.allocation.request.allocationId !== lookup.operationId
					|| assignment.placement.runtimeRoles.revisionId !== lookup.revisionId
				) fail(404, 'runtime version assignment not found')
				const binding = assignment.placement, sourceIdentity = zeropsRuntimePlacementSourceIdentity(binding)
				const allocation = await (await options.allocations()).read({
					bindingId: lookup.bindingId,
					operationId: lookup.operationId,
					revisionId: lookup.revisionId,
					revisionDigest: lookup.revisionDigest,
				}, signal)
				if (!same(allocation, binding.allocation)) fail(409, 'runtime assignment allocation changed')
				const configured = await context(lookup.bindingId, binding, signal)
				if (
					!same(configured.hosted, snapshot.hosted) || !same(configured.credentials, snapshot.credentials)
					|| !same(
						{ ...configured.bridge, relayKey: hash(configured.bridge.relayKey), candidateProbeKey: hash(configured.bridge.candidateProbeKey) },
						snapshot.bridge,
					)
				) fail(409, 'runtime assignment configuration changed')
				const sha = binding.runtimeRoles.allocationSha256
				const currentBinding = sourceIdentity.kind === 'preview'
					? await options.source.resolveBinding(sourceIdentity, sha, signal)
					: await options.source.resolvePublishedBinding(sourceIdentity, sha, signal)
				if (
					!same(currentBinding, binding) || !same(await options.source.resolveManifest(sourceIdentity, sha, signal), snapshot.manifest)
					|| !same(await options.source.resolveDataRegistration(sourceIdentity, sha, signal), snapshot.registration)
					|| !same(await options.source.resolveTrustedEnvironment(sourceIdentity, sha, signal), snapshot.contract)
				) fail(409, 'runtime assignment Source authority changed')
				const environment = await resolveTrustedEnvironment({
					bindingId: lookup.bindingId,
					binding,
					plan: planZeropsRuntimePlacement(snapshot.manifest, binding),
					contract: snapshot.contract,
					configured,
					signal,
				})
				if (!same(Object.fromEntries(Object.entries(environment.credentials).map(([name, value]) => [name, hash(value)])), snapshot.credentialDigests)) {
					fail(409, 'runtime assignment credentials changed')
				}
				if (sourceIdentity.kind === 'preview') {
					if (snapshot.preview === null || snapshot.preview.revisionDigest !== lookup.revisionDigest) fail(409, 'runtime assignment revision changed')
				} else if (stored.state === 'claimed') {
					const port = options.env.DELIVERY_PUBLISHED_ARTIFACT_SOURCE
					if (port === undefined) fail(409, 'published runtime source authority unavailable')
					const evidence = await resolvePublishedDeployment(options.env, port, { runId: lookup.placementAttemptId }, [{
						bindingId: lookup.bindingId,
						appId: binding.appId,
						env: binding.env,
					}], signal)
					if (
						evidence.subject.expectedCommitSha !== sourceIdentity.commitSha
						|| evidence.connected.compilation.input.revisionId !== lookup.revisionId
						|| evidence.connected.compilation.input.revisionDigest !== lookup.revisionDigest
					) fail(409, 'runtime assignment publication changed')
				}
				const pinned = await custody.readVersionAssignment(lookup.placementAttemptId, stored.identity_json, [
					`repository:${binding.repository.owner}/${binding.repository.name}`,
					`environment:${binding.appId}/${binding.env}`,
				])
				if (pinned !== stored.version_assignment_json) fail(409, 'runtime assignment changed during observation')
				signal.throwIfAborted()
				return { allocation, versionAssignment: assignment }
			},
		},
		runtimePlacement: {
			async open(run) {
				const evidence = await publishedEvidence(run, run.signal)
				const roles = run.artifact.target.runtimeRoles, source = run.target.source
				if (roles === undefined || source === undefined) fail(409, 'published runtime roles unavailable')
				const identity = { kind: 'published', commitSha: source.commitSha } satisfies ZeropsRuntimeRoleSourceIdentity
				const binding = await options.source.resolvePublishedBinding(identity, roles.allocationSha256, run.signal)
				const manifest = await options.source.resolveManifest(identity, roles.allocationSha256, run.signal)
				if (!same(manifest, run.artifact)) fail(409, 'published runtime manifest changed')
				const resolved = await openContext({
					bindingId: evidence.connected.compilation.input.bindingId,
					operationId: source.runId,
					binding,
					identity,
					manifest,
					signal: run.signal,
					publishedRun: run,
				})
				return createZeropsRuntimePlacementFactory(resolved.factoryOptions)(run)
			},
		},
		preview: {
			async prepare(raw, signal) {
				const input = runtimePreviewRequestSchema.parse(raw)
				if (await custody.get(input.operationId) !== null) {
					const result = await inspect(input, signal)
					if (result.state === 'healthy' && result.candidate !== null) return result.candidate
					fail(503, 'runtime preview requires reconciliation')
				}
				const current = await previewContext(input, signal, true)
				if (current === null) fail(503, 'runtime preview preparation unavailable')
				const open = createZeropsRuntimePreviewPlacementFactory(current.factoryOptions)
				const session = await open({
					appId: current.plan.appId,
					env: current.plan.env,
					cwd: '.',
					secrets: {},
					vars: {},
					managedEnvironment: {},
					dryRun: false,
					signal,
					events: { log: () => {}, externalId: async () => {}, checkpoint: async () => {} },
					artifact: current.manifest,
					target: {
						projectId: current.binding.trustedProjectId,
						serviceId: current.binding.proxyServiceId,
						accessToken: '',
						runtimeRoles: current.binding.runtimeRoles,
						source: { runId: input.operationId, repository: current.plan.repository, sourceIdentity: current.prepared.sourceIdentity },
					},
				})
				const envelope = { provider: 'zerops-private-preview', version: 1, payload: {} }
				const result = await deploy({ id: 'zerops-private-preview', open: async () => session }, {
					appId: current.plan.appId,
					env: current.plan.env,
					cwd: '.',
					secrets: {},
					vars: {},
					managedEnvironment: {},
					dryRun: false,
					signal,
					events: { log: () => {}, externalId: async () => {}, checkpoint: async () => {} },
					target: envelope,
					artifact: envelope,
				})
				if (result.status !== 'succeeded') fail(503, 'runtime preview requires reconciliation')
				const observed = await inspect(input, signal)
				if (observed.state !== 'healthy' || observed.candidate === null) fail(503, 'runtime preview verification unavailable')
				return observed.candidate
			},
			inspect,
		},
	}
}
