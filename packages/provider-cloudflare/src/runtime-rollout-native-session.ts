import type { D1Database } from '@cloudflare/workers-types'
import type { RolloutIntent, RolloutRecord, RuntimeRolloutExecutionRecipe } from './runtime-rollout-contract'
import type { CandidateRegistration, NativeWorkerArtifact } from './runtime-rollout-contract'
import type { NativeHTTPTransport } from './runtime-rollout-contract'
import { assertRuntimeRolloutRecord, createRuntimeRolloutExecution, RUNTIME_ROLLOUT_STEPS } from './runtime-rollout-coordinator'
import {
	createNativeBootstrapPreparer,
	createNativeProxyActivator,
	nativeBoundedText,
	nativeCandidateRegistration,
	nativeCanonical,
	nativeDigest,
	nativeDigestText,
	nativeObject,
	nativeRolloutRefused,
	nativeText,
	nativeVariableText,
	nativeWait,
} from './runtime-rollout-native'
import type { NativeBootstrapArtifactStore, NativeProxySelectionNamespace } from './runtime-rollout-native'
import { canonical, createD1RuntimeRolloutCustody, createNativeRuntimeDeployment } from './runtime-rollout-native-http'
import { createNativeProbeRoutingClient } from './runtime-rollout-probe'
import type { NativeProbeRouterConfiguration, NativeProbeRoutingNamespace, NativeProbeRoutingState } from './runtime-rollout-probe-contract'

export interface NativePinnedText {
	readonly key: string
	readonly digest: string
}

export interface NativeCompiledWorkerReference extends Omit<NativeWorkerArtifact, 'source' | 'role' | 'priorVersion'>, NativePinnedText {
	readonly format: 'cloudflare-worker-esm-v1'
}

/** Issued only by the compiler/operator after a successful CHECK; never accepted from the model or an application request. */
export interface NativeRuntimeRolloutApproval {
	readonly reference: string
	readonly appId: string
	readonly environment: string
	readonly operation: string
	readonly revision: string
	readonly sourceDigest: string
	readonly compilationDigest: string
	readonly expectedProxyVersion: string
	readonly registration: CandidateRegistration
	readonly bootstrap: NativePinnedText
	readonly checkedArtifact: NativePinnedText & {
		readonly executionReference: string
		readonly recipeDigest: string
		readonly format: 'bun-server-js-v1'
	}
	readonly trusted: NativeCompiledWorkerReference
	readonly generated: NativeCompiledWorkerReference
	readonly proxy: NativeCompiledWorkerReference
	readonly migrations: readonly NativePinnedText[]
	readonly secretNames: readonly string[]
}

export interface NativeRuntimeRolloutWorkflowConfiguration {
	readonly accountId: string
	readonly apiToken: string
	readonly key: string
	readonly probeKey: string
	readonly iamService: string
	readonly checkRecipeDigest: string
	readonly probeRouter: NativeProbeRouterConfiguration
	readonly trustedSecrets: Readonly<Record<string, string>>
}

export interface NativeRuntimeRolloutApprovalStore {
	/** Private compiler custody. The returned receipt attests CHECK provenance and immutable compiled artifacts. */
	load(reference: string, signal: AbortSignal): Promise<unknown>
}

export interface NativeRuntimeRolloutWorkflowPorts {
	readonly database: D1Database
	readonly artifacts: NativeBootstrapArtifactStore
	readonly proxySelections: NativeProxySelectionNamespace
	readonly probeRouting: NativeProbeRoutingNamespace
	readonly approvals: NativeRuntimeRolloutApprovalStore
	readonly transport?: NativeHTTPTransport
}

export interface NativeRuntimeRolloutHandle {
	readonly version: 1
	readonly reference: string
	readonly fingerprint: string
}

export interface NativeRuntimeRolloutInspection {
	readonly handle: NativeRuntimeRolloutHandle
	readonly state: 'not-found' | 'ready' | 'unknown' | 'selected'
	readonly record: RolloutRecord | null
	readonly routing: NativeProbeRoutingState | null
}

export interface NativeRuntimeRolloutWorkflow {
	handle(reference: string): Promise<NativeRuntimeRolloutHandle>
	prepare(reference: string, signal: AbortSignal): Promise<NativeRuntimeRolloutHandle>
	inspect(handle: NativeRuntimeRolloutHandle, signal: AbortSignal): Promise<NativeRuntimeRolloutInspection>
	execute(handle: NativeRuntimeRolloutHandle, step: string, signal: AbortSignal): Promise<RolloutRecord>
	run(handle: NativeRuntimeRolloutHandle, signal: AbortSignal): Promise<RolloutRecord>
}

function resourceName(value: unknown): string {
	const name = nativeText(value)
	if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(name)) throw nativeRolloutRefused()
	return name
}

function pin(value: unknown): NativePinnedText {
	const { key, digest } = nativeObject(value, ['key', 'digest'])
	return { key: nativeText(key), digest: nativeDigestText(digest) }
}

function workerReference(value: unknown): NativeCompiledWorkerReference {
	const metadataDeclared = typeof value === 'object' && value !== null && Object.hasOwn(value, 'versionMetadataBinding')
	const databaseDeclared = typeof value === 'object' && value !== null && Object.hasOwn(value, 'databaseIdBinding')
	const identityDeclared = typeof value === 'object' && value !== null && Object.hasOwn(value, 'candidateIdentityBinding')
	const {
		key,
		digest,
		format,
		name,
		module,
		compatibilityDate,
		compatibilityFlags,
		services,
		variables,
		databaseName,
		versionMetadataBinding,
		databaseIdBinding,
		candidateIdentityBinding,
	} = nativeObject(value, [
		'key',
		'digest',
		'format',
		'name',
		'module',
		'compatibilityDate',
		'compatibilityFlags',
		'services',
		'variables',
		'databaseName',
		...(metadataDeclared ? ['versionMetadataBinding'] : []),
		...(databaseDeclared ? ['databaseIdBinding'] : []),
		...(identityDeclared ? ['candidateIdentityBinding'] : []),
	])
	if (
		format !== 'cloudflare-worker-esm-v1' || module !== 'index.js' || !Array.isArray(compatibilityFlags) || compatibilityFlags.length > 16
		|| !Array.isArray(services) || services.length > 8 || typeof compatibilityDate !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(compatibilityDate)
		|| typeof variables !== 'object' || variables === null || Array.isArray(variables)
	) throw nativeRolloutRefused()
	if (metadataDeclared && versionMetadataBinding !== 'FABRIKA_VERSION') throw nativeRolloutRefused()
	if (databaseDeclared && databaseIdBinding !== 'FABRIKA_DATABASE_ID') throw nativeRolloutRefused()
	if (identityDeclared && candidateIdentityBinding !== 'FABRIKA_CANDIDATE_IDENTITY_JSON') throw nativeRolloutRefused()
	const parsedVariables = Object.fromEntries(Object.entries(variables).map(([name, value]) => [bindingName(name), nativeVariableText(value)]))
	return {
		key: nativeText(key),
		digest: nativeDigestText(digest),
		format,
		name: resourceName(name),
		module,
		compatibilityDate,
		compatibilityFlags: compatibilityFlags.map(nativeText),
		...(metadataDeclared ? { versionMetadataBinding: 'FABRIKA_VERSION' satisfies 'FABRIKA_VERSION' } : {}),
		...(databaseDeclared ? { databaseIdBinding: 'FABRIKA_DATABASE_ID' satisfies 'FABRIKA_DATABASE_ID' } : {}),
		...(identityDeclared ? { candidateIdentityBinding: 'FABRIKA_CANDIDATE_IDENTITY_JSON' satisfies 'FABRIKA_CANDIDATE_IDENTITY_JSON' } : {}),
		variables: parsedVariables,
		services: services.map(value => {
			if (typeof value !== 'object' || value === null) throw nativeRolloutRefused()
			const fields = Object.keys(value)
			const { binding, service, entrypoint } = nativeObject(
				value,
				fields.includes('entrypoint') ? ['binding', 'service', 'entrypoint'] : ['binding', 'service'],
			)
			return {
				binding: bindingName(binding),
				service: resourceName(service),
				...(entrypoint === undefined ? {} : { entrypoint: nativeText(entrypoint) }),
			}
		}),
		databaseName: databaseName === null ? null : resourceName(databaseName),
	}
}

function bindingName(value: unknown): string {
	const name = nativeText(value)
	if (!/^[A-Z][A-Z0-9_]{0,127}$/.test(name)) throw nativeRolloutRefused()
	return name
}

export function parseNativeRuntimeRolloutApproval(value: unknown): NativeRuntimeRolloutApproval {
	const {
		reference,
		appId,
		environment,
		operation,
		revision,
		sourceDigest,
		compilationDigest,
		expectedProxyVersion,
		registration,
		bootstrap,
		checkedArtifact,
		trusted,
		generated,
		proxy,
		migrations,
		secretNames,
	} = nativeObject(value, [
		'reference',
		'appId',
		'environment',
		'operation',
		'revision',
		'sourceDigest',
		'compilationDigest',
		'expectedProxyVersion',
		'registration',
		'bootstrap',
		'checkedArtifact',
		'trusted',
		'generated',
		'proxy',
		'migrations',
		'secretNames',
	])
	const { key, digest, executionReference, recipeDigest, format } = nativeObject(checkedArtifact, [
		'key',
		'digest',
		'executionReference',
		'recipeDigest',
		'format',
	])
	if (
		nativeText(operation) !== nativeText(reference) || format !== 'bun-server-js-v1' || !Array.isArray(migrations) || migrations.length < 1
		|| migrations.length > 32
		|| !Array.isArray(secretNames) || secretNames.length > 32
	) throw nativeRolloutRefused()
	return {
		reference: nativeText(reference),
		appId: resourceName(appId),
		environment: resourceName(environment),
		operation: nativeText(operation),
		revision: nativeText(revision),
		sourceDigest: nativeDigestText(sourceDigest),
		compilationDigest: nativeDigestText(compilationDigest),
		expectedProxyVersion: nativeText(expectedProxyVersion),
		registration: nativeCandidateRegistration(registration),
		bootstrap: pin(bootstrap),
		checkedArtifact: {
			key: nativeText(key),
			digest: nativeDigestText(digest),
			executionReference: nativeText(executionReference),
			recipeDigest: nativeDigestText(recipeDigest),
			format,
		},
		trusted: workerReference(trusted),
		generated: workerReference(generated),
		proxy: workerReference(proxy),
		migrations: migrations.map(pin),
		secretNames: secretNames.map(bindingName),
	}
}

function handle(value: unknown): NativeRuntimeRolloutHandle {
	const { version, reference, fingerprint } = nativeObject(value, ['version', 'reference', 'fingerprint'])
	if (version !== 1) throw nativeRolloutRefused()
	return { version, reference: nativeText(reference), fingerprint: nativeDigestText(fingerprint) }
}

export function createNativeRuntimeRolloutWorkflow(
	configuration: NativeRuntimeRolloutWorkflowConfiguration,
	ports: NativeRuntimeRolloutWorkflowPorts,
): NativeRuntimeRolloutWorkflow {
	const config = structuredClone(configuration)
	const accountId = nativeText(config.accountId)
	const iamService = resourceName(config.iamService)
	const checkRecipeDigest = nativeDigestText(config.checkRecipeDigest)
	const custody = createD1RuntimeRolloutCustody(ports.database)
	if (typeof config.probeKey !== 'string' || config.probeKey.length < 32 || config.probeKey === config.key) throw nativeRolloutRefused()
	const routing = createNativeProbeRoutingClient({ accountId, key: config.key, router: config.probeRouter, namespace: ports.probeRouting })
	const nativeDeployment = createNativeRuntimeDeployment({
		accountId,
		apiToken: config.apiToken,
		routeCandidate: ({ scope, proxyName, ...candidate }, signal) =>
			routing.route({ operation: candidate.operation, scope, proxyName, candidate }, signal),
		activateSerialized: createNativeProxyActivator({ accountId, key: config.key, namespace: ports.proxySelections }),
		...(ports.transport === undefined ? {} : { transport: ports.transport }),
	})
	const deployment = nativeDeployment
	async function authorized(reference: string, signal: AbortSignal = new AbortController().signal) {
		reference = nativeText(reference)
		const item = parseNativeRuntimeRolloutApproval(await nativeWait(signal, () => ports.approvals.load(reference, signal)))
		if (item.reference !== reference || item.operation !== reference) throw nativeRolloutRefused()
		const { trusted, generated, proxy, registration } = item
		if (
			item.checkedArtifact.recipeDigest !== checkRecipeDigest || item.revision !== registration.revision
			|| item.bootstrap.digest !== registration.bootstrapDigest
			|| trusted.digest !== registration.trustedDigest || generated.digest !== registration.generatedDigest
			|| trusted.versionMetadataBinding !== 'FABRIKA_VERSION' || generated.versionMetadataBinding !== 'FABRIKA_VERSION'
			|| proxy.versionMetadataBinding !== undefined
			|| trusted.databaseIdBinding !== 'FABRIKA_DATABASE_ID' || generated.databaseIdBinding !== undefined || proxy.databaseIdBinding !== undefined
			|| trusted.candidateIdentityBinding !== 'FABRIKA_CANDIDATE_IDENTITY_JSON' || generated.candidateIdentityBinding !== undefined
			|| proxy.candidateIdentityBinding !== undefined
			|| trusted.databaseName !== registration.datasetName || generated.databaseName !== null || proxy.databaseName !== null
			|| new Set([trusted.name, generated.name, proxy.name]).size !== 3 || Object.keys(generated.variables).length !== 0
			|| nativeCanonical(generated.services) !== nativeCanonical([{ binding: 'DATA', service: trusted.name, entrypoint: 'Data' }])
		) throw nativeRolloutRefused()
		const expectedTrusted = [{ binding: 'GENERATED', service: generated.name }, { binding: 'IAM', service: iamService }, {
			binding: 'IAM_DATA_AUTHORITY',
			service: iamService,
			entrypoint: 'IamDataAuthority',
		}, {
			binding: 'IAM_DATA_ENROLLMENT_INSPECTION',
			service: iamService,
			entrypoint: 'IamDataAuthorityInspection',
		}]
		const expectedProxy = [{ binding: 'APP', service: trusted.name }, { binding: 'IAM', service: iamService }]
		const ordered = (services: NativeWorkerArtifact['services']) => [...services].sort((a, b) => a.binding.localeCompare(b.binding))
		if (
			nativeCanonical(ordered(trusted.services)) !== nativeCanonical(ordered(expectedTrusted))
			|| nativeCanonical(ordered(proxy.services)) !== nativeCanonical(ordered(expectedProxy))
		) throw nativeRolloutRefused()
		const secrets: Record<string, string> = { FABRIKA_CANDIDATE_PROBE_KEY: config.probeKey }
		for (const name of ['FABRIKA_DATA_INSPECTION_ID', 'FABRIKA_DATA_INSPECTION_KEY', 'FABRIKA_PROBE_SOURCE_KEY']) {
			if (!item.secretNames.includes(name)) throw nativeRolloutRefused()
		}
		for (const name of item.secretNames) {
			if (
				name.startsWith('CLOUDFLARE_') || name === 'FABRIKA_ROLLOUT_KEY' || name === 'FABRIKA_EXECUTION_KEY' || name === 'FABRIKA_CANDIDATE_PROBE_KEY'
				|| name === 'FABRIKA_PROBE_KEY'
				|| name.includes('PROVISIONING')
				|| Object.hasOwn(trusted.variables, name) || new Set(item.secretNames).size !== item.secretNames.length
			) throw nativeRolloutRefused()
			const value = config.trustedSecrets[name]
			if (typeof value !== 'string' || value.length < 1) throw nativeRolloutRefused()
			secrets[name] = value
		}
		const { FABRIKA_DATA_INSPECTION_KEY: inspectionKey, FABRIKA_PROBE_SOURCE_KEY: sourceKey, FABRIKA_DATA_IAM_KEY: dataKey } = secrets
		if (
			inspectionKey === config.key || inspectionKey === config.probeKey || inspectionKey === sourceKey
			|| inspectionKey === dataKey || sourceKey === config.key || sourceKey === config.probeKey
		) throw nativeRolloutRefused()
		for (const worker of [trusted, generated, proxy]) {
			const names = [
				...worker.services.map(service => service.binding),
				...Object.keys(worker.variables),
				...(worker.databaseName === null ? [] : ['DB']),
				...(worker.versionMetadataBinding === undefined ? [] : [worker.versionMetadataBinding]),
				...(worker.databaseIdBinding === undefined ? [] : [worker.databaseIdBinding]),
				...(worker.candidateIdentityBinding === undefined ? [] : [worker.candidateIdentityBinding]),
				...(worker === trusted ? Object.keys(secrets) : []),
			]
			if (new Set(names).size !== names.length) throw nativeRolloutRefused()
		}
		const fingerprint = await nativeDigest(canonical({ item, secrets, probeRouter: config.probeRouter }))
		const intent: RolloutIntent = {
			logicalDatasetId: registration.logicalDatasetId,
			accountId,
			proxyName: proxy.name,
			scope: `${accountId}/${item.appId}/${item.environment}`,
			operation: item.operation,
			revision: item.revision,
			fingerprint,
			trustedName: trusted.name,
			generatedName: generated.name,
			datasetName: registration.datasetName,
			expectedProxyVersion: item.expectedProxyVersion,
		}
		return { item, secrets, intent, handle: { version: 1, reference: item.reference, fingerprint } satisfies NativeRuntimeRolloutHandle }
	}
	async function resolve(value: NativeRuntimeRolloutHandle, signal?: AbortSignal) {
		const supplied = handle(value)
		const resolved = await authorized(supplied.reference, signal)
		if (nativeCanonical(resolved.handle) !== nativeCanonical(supplied)) throw nativeRolloutRefused()
		return resolved
	}
	async function read(pin: NativePinnedText, limit: number, signal: AbortSignal): Promise<string> {
		const object = await nativeWait(signal, () => ports.artifacts.get(pin.key))
		if (object === null || !Number.isSafeInteger(object.size) || object.size < 1 || object.size > limit) throw nativeRolloutRefused()
		const source = await nativeWait(signal, () => nativeBoundedText(object.body, limit))
		if (await nativeDigest(source) !== pin.digest) throw nativeRolloutRefused()
		return source
	}
	async function materialize(resolved: Awaited<ReturnType<typeof authorized>>, signal: AbortSignal): Promise<RuntimeRolloutExecutionRecipe> {
		const { item, secrets } = resolved
		await read(item.checkedArtifact, 1_000_000, signal)
		async function worker(reference: NativeCompiledWorkerReference, role: NativeWorkerArtifact['role']): Promise<NativeWorkerArtifact> {
			const { key: _key, format: _format, ...metadata } = reference
			return { ...metadata, role, source: await read(reference, 10_000_000, signal), priorVersion: role === 'proxy' ? item.expectedProxyVersion : null }
		}
		const trusted = await worker(item.trusted, 'trusted')
		const prepareBootstrap = createNativeBootstrapPreparer({
			artifacts: ports.artifacts,
			approvals: [{ trustedName: trusted.name, registration: item.registration, key: item.bootstrap.key }],
		})
		const bootstrap = await prepareBootstrap(trusted, item.registration)
		const generated = await worker(item.generated, 'generated')
		const proxy = await worker(item.proxy, 'proxy')
		const migrations: string[] = []
		for (const migration of item.migrations) migrations.push(await read(migration, 10_000_000, signal))
		return { registration: item.registration, trusted, bootstrap, generated, proxy, migrations, secrets }
	}
	async function stored(resolved: Awaited<ReturnType<typeof authorized>>): Promise<RolloutRecord | null> {
		const record = await custody.inspect(resolved.intent.scope, resolved.intent.operation, resolved.intent.revision)
		if (record !== null && canonical(record.intent) !== canonical(resolved.intent)) throw nativeRolloutRefused()
		return record
	}
	async function execution(value: NativeRuntimeRolloutHandle, signal: AbortSignal) {
		const resolved = await resolve(value, signal)
		const record = await stored(resolved)
		if (record === null || record.pending) throw nativeRolloutRefused()
		const recipe = await materialize(resolved, signal)
		return { record, executor: createRuntimeRolloutExecution(resolved.intent, recipe, record, { custody, deployment }, signal) }
	}
	async function boundary<T>(work: () => Promise<T>): Promise<T> {
		try {
			return await work()
		} catch {
			throw nativeRolloutRefused()
		}
	}
	return {
		handle: reference => boundary(async () => (await authorized(reference)).handle),
		prepare: (reference, signal) =>
			boundary(async () => {
				signal.throwIfAborted()
				const resolved = await authorized(reference, signal)
				if (await stored(resolved) === null) {
					const recipe = await materialize(resolved, signal)
					const record = await custody.claim(resolved.intent)
					assertRuntimeRolloutRecord(record, resolved.intent, recipe)
				}
				return resolved.handle
			}),
		inspect: (value, signal) =>
			boundary(async () => {
				signal.throwIfAborted()
				const resolved = await resolve(value, signal)
				const record = await nativeWait(signal, () => stored(resolved))
				return {
					handle: resolved.handle,
					state: record === null ? 'not-found' : record.pending ? 'unknown' : record.completed === 8 ? 'selected' : 'ready',
					record,
					routing: await routing.inspect(signal),
				}
			}),
		execute: (value, step, signal) =>
			boundary(async () => {
				const index = RUNTIME_ROLLOUT_STEPS.indexOf(step)
				if (index < 1) throw nativeRolloutRefused()
				const { executor } = await execution(value, signal)
				return executor.execute(index)
			}),
		run: (value, signal) =>
			boundary(async () => {
				const { executor, record } = await execution(value, signal)
				let current = record
				for (let index = 1; index < RUNTIME_ROLLOUT_STEPS.length; index++) current = await executor.execute(index)
				return current
			}),
	}
}
