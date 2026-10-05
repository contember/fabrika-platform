import type { D1Database, ExecutionContext, MessageBatch, Queue, ScheduledController } from '@cloudflare/workers-types/experimental'
import { createIam, type FetchLike, type IamDelegationRpc, type IamRpc } from '@fabrika/auth'
import { isOAuthResourceUri } from '@fabrika/auth-core'
import type { JobQueue } from '@fabrika/platform'
import {
	NATIVE_PRIVATE_PROBE_ROUTER_SOURCE,
	type NativeRuntimeRolloutWorkflowPorts,
	RUNTIME_PROBE_ROUTER_CUSTODY_SQL,
	RUNTIME_ROLLOUT_CUSTODY_SQL,
} from '@fabrika/provider-cloudflare/runtime-rollout-native/root'
import { ExecutionContractError, type ExecutionProvider } from '@fabrika/provider-contract'
import { approvedConfiguration, type CloudflareExecutionConfig } from '@fabrika/provider-execution-cloudflare'
import { z } from 'zod'
import { READ_ONLY_DELIVERY_COMPILATION } from '../../control/src/delivery-compilation'
import { SOURCE_MUTATION_MIGRATIONS } from '../../source-zerops/src/mutation-store'
import { SOURCE_REVISION_BINDING_MIGRATIONS } from '../../source-zerops/src/revision-binding'
import {
	cloudflareBuilderBlobStore,
	fetchCloudflareBuilderAsset,
	type NativeBuilderAssetBinding,
	type NativeBuilderR2Bucket,
} from './consumer/cloudflare-ports'
import { consumeBuilderDeliveries, maintainCloudflareBuilder } from './consumer/cloudflare-worker'
import { createHostedBuilderComposition, createHostedRuntimeAuthentication } from './consumer/hosted-composition'
import { assertHostedBindings, hostedBuilderConfigurationJsonSchema } from './consumer/hosted-config'
import { createNativeHostedRuntime } from './consumer/hosted-native-composition'
import {
	nativeArtifactPinsSchema,
	type NativeHostedRuntimeBindings,
	nativeProbeRouterBindingSchema,
	nativeProxyInitialVersionSchema,
} from './consumer/hosted-native-config'
import { type ControlRevisionProvisioningRpc, createNativeHostedRevisionProvisioner } from './consumer/hosted-provisioning'
import { configuredBindingsJsonSchema, configuredOriginSchema } from './consumer/portable-config'
import { BuilderExecutionRuntime } from './execution-coordinator'
import { createBuilderHandler } from './handler'
import type { HostedPreviewPort } from './hosted-lifecycle-contracts'
import { CHECK_RECIPE, type QueueMessage, queueMessageSchema, RECIPE_DIGEST } from './persistence/contracts'
import { SqlBuilderStore } from './persistence/repository'
import { BUILDER_APP_ID } from './schema'
import { BuilderService } from './service'

export interface CloudflareExecutionRpc {
	prepare(key: string, input: Parameters<ExecutionProvider['prepare']>[0]): ReturnType<ExecutionProvider['prepare']>
	dispatch(
		key: string,
		handle: Parameters<ExecutionProvider['dispatch']>[0],
		input: Parameters<ExecutionProvider['dispatch']>[1],
	): ReturnType<ExecutionProvider['dispatch']>
	inspect(key: string, handle: Parameters<ExecutionProvider['inspect']>[0]): ReturnType<ExecutionProvider['inspect']>
	readArtifact(key: string, handle: Parameters<ExecutionProvider['readArtifact']>[0]): ReturnType<ExecutionProvider['readArtifact']>
	renew(key: string, handle: Parameters<ExecutionProvider['renew']>[0]): ReturnType<ExecutionProvider['renew']>
	stop(key: string, handle: Parameters<ExecutionProvider['stop']>[0]): ReturnType<ExecutionProvider['stop']>
	forward(key: string, handle: Parameters<ExecutionProvider['forward']>[0], request: Request): ReturnType<ExecutionProvider['forward']>
	inventory(key: string, scope: Parameters<ExecutionProvider['inventory']>[0]): ReturnType<ExecutionProvider['inventory']>
}

export interface CloudflareBuilderBindings extends Partial<NativeHostedRuntimeBindings> {
	BUILDER_DB: Pick<D1Database, 'prepare' | 'batch'>
	BUILDER_ARTIFACTS: NativeBuilderR2Bucket
	BUILDER_QUEUE: Pick<Queue<QueueMessage>, 'send'>
	ASSETS: NativeBuilderAssetBinding
	IAM: IamRpc
	EXECUTION: CloudflareExecutionRpc
	FABRIKA_EXECUTION_KEY: string
	FABRIKA_BUILDER_BINDINGS: string
	FABRIKA_BUILDER_INSTALLATION_ID: string
	FABRIKA_BUILDER_OPERATOR_PRESET_REFERENCE: string
	FABRIKA_BUILDER_ORIGIN: string
	FABRIKA_BUILDER_PREVIEW_ORIGIN: string
	FABRIKA_BUILDER_STAGING_ORIGIN: string
	FABRIKA_IAM_ISSUER: string
	FABRIKA_BUILDER_HOSTED_CONFIG?: string
	FABRIKA_BUILDER_COMPILER_KEY?: string
	FABRIKA_BUILDER_REVISION_PROVISIONING_KEY?: string
	CONTROL_REVISION_PROVISIONING?: ControlRevisionProvisioningRpc
	IAM_DELEGATION?: IamDelegationRpc
}

const nativeUuidSchema = z.string().uuid().regex(/^[a-f0-9-]+$/)
export interface CloudflareBuilderOptions {
	preview?: HostedPreviewPort
	controlFetch?: FetchLike
	nativeTransport?: NativeRuntimeRolloutWorkflowPorts['transport']
	runtimeFetch?: FetchLike
}
export const cloudflareBuilderConfigurationSchema = z.object({
	FABRIKA_BUILDER_BINDINGS: configuredBindingsJsonSchema,
	FABRIKA_BUILDER_INSTALLATION_ID: nativeUuidSchema,
	FABRIKA_BUILDER_OPERATOR_PRESET_REFERENCE: nativeUuidSchema,
	FABRIKA_BUILDER_ORIGIN: configuredOriginSchema.refine((origin) => isOAuthResourceUri(`${origin}/mcp`)),
	FABRIKA_BUILDER_PREVIEW_ORIGIN: configuredOriginSchema,
	FABRIKA_BUILDER_STAGING_ORIGIN: configuredOriginSchema,
	FABRIKA_IAM_ISSUER: configuredOriginSchema,
	FABRIKA_BUILDER_HOSTED_CONFIG: hostedBuilderConfigurationJsonSchema.optional(),
}).superRefine((config, context) => {
	const origins = [
		config.FABRIKA_BUILDER_ORIGIN,
		config.FABRIKA_BUILDER_PREVIEW_ORIGIN,
		config.FABRIKA_BUILDER_STAGING_ORIGIN,
		config.FABRIKA_IAM_ISSUER,
	]
	if (new Set(origins).size !== origins.length) {
		context.addIssue({ code: 'custom', message: 'Builder, IAM, preview and staging require separate origins' })
	}
	for (const binding of config.FABRIKA_BUILDER_BINDINGS) {
		const target = z.object({
			provider: z.literal('cloudflare-execution'),
			version: z.literal(1),
			payload: z.object({ operatorPresetReference: z.literal(config.FABRIKA_BUILDER_OPERATOR_PRESET_REFERENCE) }).strict(),
		}).strict().safeParse(binding.executionTarget)
		if (!target.success) {
			context.addIssue({ code: 'custom', path: ['FABRIKA_BUILDER_BINDINGS'], message: 'Binding requires this native execution preset' })
		}
	}
})

export function cloudflareExecutionAdapter(rpc: CloudflareExecutionRpc, configuredKey: string): ExecutionProvider {
	const key = z.string().min(32).max(4_096).parse(configuredKey)
	async function invoke<T>(signal: AbortSignal | undefined, operation: () => Promise<T>): Promise<T> {
		try {
			signal?.throwIfAborted()
			const result = await operation()
			signal?.throwIfAborted()
			return result
		} catch {
			throw new ExecutionContractError('transport')
		}
	}
	return {
		id: 'cloudflare-execution',
		prepare: (input) => invoke(undefined, () => rpc.prepare(key, input)),
		dispatch: (handle, input, access) =>
			invoke(access.signal, async () => {
				await access.assertCurrent()
				access.signal.throwIfAborted()
				await rpc.dispatch(key, handle, input)
			}),
		inspect: (handle, signal) => invoke(signal, () => rpc.inspect(key, handle)),
		readArtifact: (handle, signal) => invoke(signal, () => rpc.readArtifact(key, handle)),
		renew: (handle, access) =>
			invoke(access.signal, async () => {
				await access.assertCurrent()
				access.signal.throwIfAborted()
				return rpc.renew(key, handle)
			}),
		stop: (handle, access) =>
			invoke(access.signal, async () => {
				await access.assertCurrent()
				access.signal.throwIfAborted()
				return rpc.stop(key, handle)
			}),
		forward: (handle, request, signal) => invoke(signal, () => rpc.forward(key, handle, request)),
		inventory: (scope, signal) => invoke(signal, () => rpc.inventory(key, scope)),
	}
}

export function cloudflareBuilderJobQueue(queue: Pick<Queue<QueueMessage>, 'send'>): JobQueue<QueueMessage> {
	return {
		send: async (message, options) => {
			await queue.send(queueMessageSchema.parse(message), options)
		},
	}
}

export function createCloudflareBuilder(
	bindings: CloudflareBuilderBindings,
	options: CloudflareBuilderOptions = {},
) {
	const config = Object.freeze(cloudflareBuilderConfigurationSchema.parse(bindings))
	const store = new SqlBuilderStore(bindings.BUILDER_DB)
	const blobs = cloudflareBuilderBlobStore(bindings.BUILDER_ARTIFACTS)
	const queue = cloudflareBuilderJobQueue(bindings.BUILDER_QUEUE)
	const runtime = new BuilderExecutionRuntime({
		store,
		blobs,
		execution: cloudflareExecutionAdapter(bindings.EXECUTION, bindings.FABRIKA_EXECUTION_KEY),
		installationId: config.FABRIKA_BUILDER_INSTALLATION_ID,
		target: { provider: 'cloudflare-execution', version: 1, payload: { operatorPresetReference: config.FABRIKA_BUILDER_OPERATOR_PRESET_REFERENCE } },
	})
	const hostedConfig = config.FABRIKA_BUILDER_HOSTED_CONFIG
	let hosted: ReturnType<typeof createHostedBuilderComposition> | undefined
	let nativeRuntime: ReturnType<typeof createNativeHostedRuntime> | undefined
	if (hostedConfig) {
		if (!bindings.IAM_DELEGATION || !bindings.FABRIKA_BUILDER_COMPILER_KEY) {
			throw new Error('Native hosted builder collaborators are not configured')
		}
		if (!options.preview) {
			if (!bindings.CONTROL_REVISION_PROVISIONING || !bindings.FABRIKA_BUILDER_REVISION_PROVISIONING_KEY) {
				throw new Error('Native Control revision provisioning is not configured')
			}
			nativeRuntime = createNativeHostedRuntime({
				store,
				blobs,
				config: hostedConfig,
				bindings,
				provisioner: createNativeHostedRevisionProvisioner(bindings.CONTROL_REVISION_PROVISIONING, bindings.FABRIKA_BUILDER_REVISION_PROVISIONING_KEY),
				iam: bindings.IAM,
				issuer: config.FABRIKA_IAM_ISSUER,
				executionKey: bindings.FABRIKA_EXECUTION_KEY,
				compilerKey: bindings.FABRIKA_BUILDER_COMPILER_KEY,
				provisioningKey: bindings.FABRIKA_BUILDER_REVISION_PROVISIONING_KEY,
				transport: options.nativeTransport,
				forwardFetch: options.runtimeFetch,
			})
		}
		const preview = options.preview ?? nativeRuntime?.preview
		if (!preview) throw new Error('Native hosted preview is not configured')
		hosted = createHostedBuilderComposition({
			store,
			blobs,
			config: hostedConfig,
			bindings: config.FABRIKA_BUILDER_BINDINGS,
			iam: bindings.IAM,
			issuer: config.FABRIKA_IAM_ISSUER,
			builderOrigin: config.FABRIKA_BUILDER_ORIGIN,
			delegation: bindings.IAM_DELEGATION,
			compilerKey: bindings.FABRIKA_BUILDER_COMPILER_KEY,
			preview,
			compiler: nativeRuntime?.compiler,
			controlFetch: options.controlFetch,
		})
	}
	const service = new BuilderService(
		store,
		runtime,
		{ bindings: config.FABRIKA_BUILDER_BINDINGS, lifecycle: hosted?.lifecycle },
		config.FABRIKA_BUILDER_ORIGIN,
	)
	const iamEnv = { IAM: bindings.IAM, FABRIKA_IAM_ISSUER: config.FABRIKA_IAM_ISSUER }
	const runtimeAuthentication = createHostedRuntimeAuthentication(iamEnv, hostedConfig)
	const handler = createBuilderHandler({
		service,
		builderIam: createIam(iamEnv, { appId: BUILDER_APP_ID }),
		mcpIam: createIam(iamEnv, {
			appId: BUILDER_APP_ID,
			tokenAudience: { kind: 'resource', app: BUILDER_APP_ID, resource: `${service.builderOrigin}/mcp` },
		}),
		runtimeIam: runtimeAuthentication,
		previewOrigins: [config.FABRIKA_BUILDER_PREVIEW_ORIGIN, config.FABRIKA_BUILDER_STAGING_ORIGIN, ...runtimeAuthentication.origins],
		assets: { fetch: (request) => fetchCloudflareBuilderAsset(bindings.ASSETS, request.url) },
		compiler: hosted?.privateCompiler,
		nativeArtifacts: nativeRuntime?.privateArtifacts,
	})
	return { config, store, runtime, service, queue, handler, hosted, nativeRuntime }
}

const resourceNameSchema = z.string().regex(/^[a-z0-9][a-z0-9-]{0,50}$/)
const runtimeRolloutResourceSchema = z.object({
	accountId: z.string().regex(/^[a-f0-9]{32}$/),
	databaseId: nativeUuidSchema,
	probeRouters: z.array(nativeProbeRouterBindingSchema).min(1).max(100),
	proxyInitialVersions: z.array(nativeProxyInitialVersionSchema).min(1).max(100).optional(),
	artifactPins: nativeArtifactPinsSchema.optional(),
}).strict().superRefine((config, context) => {
	for (const field of ['scope', 'proxyName', 'routerName', 'binding']) {
		if (new Set(config.probeRouters.map(router => Reflect.get(router, field))).size !== config.probeRouters.length) {
			context.addIssue({ code: 'custom', message: 'Probe router ownership and bindings must be distinct' })
		}
	}
	if (config.probeRouters.some(router => !router.scope.startsWith(`${config.accountId}/`) || router.proxyName === router.routerName)) {
		context.addIssue({ code: 'custom', message: 'Probe router requires exact account-scoped ownership' })
	}
})
const resourceRecipeOptionsSchema = z.object({
	name: resourceNameSchema.max(43),
	iamService: resourceNameSchema,
	controlService: resourceNameSchema.optional(),
	builderDatabaseId: nativeUuidSchema,
	executionDatabaseId: nativeUuidSchema,
}).strict().refine((names) => names.builderDatabaseId !== names.executionDatabaseId, 'Builder and execution custody require separate D1 databases')

export async function cloudflareBuilderResourceRecipe(options: {
	name: string
	iamService: string
	controlService?: string
	builderDatabaseId: string
	executionDatabaseId: string
	configuration: z.input<typeof cloudflareBuilderConfigurationSchema>
	execution: CloudflareExecutionConfig
	runtimeRollout?: z.input<typeof runtimeRolloutResourceSchema>
}) {
	const { configuration, execution, runtimeRollout, ...names } = options
	const resources = resourceRecipeOptionsSchema.parse(names)
	const config = cloudflareBuilderConfigurationSchema.parse(configuration)
	const rollout = runtimeRolloutResourceSchema.optional().parse(runtimeRollout)
	if (rollout && [resources.builderDatabaseId, resources.executionDatabaseId].includes(rollout.databaseId)) {
		throw new Error('Runtime rollout requires separate D1 custody')
	}
	if (config.FABRIKA_BUILDER_HOSTED_CONFIG) {
		assertHostedBindings(
			config.FABRIKA_BUILDER_HOSTED_CONFIG,
			config.FABRIKA_BUILDER_BINDINGS,
			config.FABRIKA_IAM_ISSUER,
			config.FABRIKA_BUILDER_ORIGIN,
		)
		if (!rollout) throw new Error('Native hosted builder requires runtime rollout resources')
		if (!resources.controlService) throw new Error('Native hosted builder requires the private Control provisioning service')
		if (!rollout.artifactPins || !rollout.proxyInitialVersions) {
			throw new Error('Native hosted builder requires pinned build catalog and proxy predecessors')
		}
		const scopes = config.FABRIKA_BUILDER_HOSTED_CONFIG.registrations.map(registration => {
			if (registration.deployment.provider !== 'cloudflare') throw new Error('Native hosted builder requires native Cloudflare runtime registrations')
			if (registration.deployment.iamWorker !== resources.iamService) {
				throw new Error('Native hosted builder IAM service does not match trusted compilation')
			}
			return `${rollout.accountId}/${registration.binding.application.appId}/${registration.binding.application.environment}`
		})
		if (rollout.probeRouters.length !== scopes.length || rollout.probeRouters.some(router => !scopes.includes(router.scope))) {
			throw new Error('Native private probe routers do not match the hosted application bindings')
		}
		if (
			rollout.proxyInitialVersions.length !== scopes.length || new Set(rollout.proxyInitialVersions.map(proxy => proxy.scope)).size !== scopes.length
			|| rollout.proxyInitialVersions.some(proxy =>
				!rollout.probeRouters.some(router => router.scope === proxy.scope && router.proxyName === proxy.proxyName)
			)
		) {
			throw new Error('Native proxy predecessors do not match private router ownership')
		}
	}
	const { config: native } = await approvedConfiguration(execution)
	if (
		rollout?.artifactPins
		&& (rollout.artifactPins.brokerSourceDigest !== native.brokerSourceDigest || rollout.artifactPins.catalogDigest !== native.catalogDigest)
	) {
		throw new Error('Native runtime artifact pins do not match the approved execution build catalog')
	}
	if (
		native.installationId !== config.FABRIKA_BUILDER_INSTALLATION_ID
		|| native.operatorPresetReference !== config.FABRIKA_BUILDER_OPERATOR_PRESET_REFERENCE
		|| native.recipeDigest !== RECIPE_DIGEST || JSON.stringify(native.recipe) !== JSON.stringify(CHECK_RECIPE)
	) throw new Error('Builder and native execution configuration do not match')
	const executionName = `${resources.name}-execution`
	const queueName = `${resources.name}-checks`
	return {
		builder: {
			name: resources.name,
			main: rollout ? './dist/cloudflare-native.js' : './dist/cloudflare.js',
			compatibility_date: '2026-10-04',
			compatibility_flags: ['nodejs_compat'],
			workers_dev: false,
			preview_urls: false,
			d1_databases: [
				{
					binding: 'BUILDER_DB',
					database_name: `${resources.name}-builder`,
					database_id: resources.builderDatabaseId,
					migrations_dir: './src/persistence/migrations',
				},
				...(rollout
					? [
						{ binding: 'RUNTIME_ROLLOUT_DB', database_name: `${resources.name}-rollout`, database_id: rollout.databaseId },
						{ binding: 'EXECUTION_DB', database_name: `${resources.name}-execution`, database_id: resources.executionDatabaseId },
					]
					: []),
			],
			r2_buckets: [
				{ binding: 'BUILDER_ARTIFACTS', bucket_name: `${resources.name}-builder-artifacts` },
				...(rollout ? [{ binding: 'EXECUTION_ARTIFACTS', bucket_name: `${resources.name}-execution-artifacts` }] : []),
			],
			...(rollout
				? {
					durable_objects: {
						bindings: [
							{ name: 'RUNTIME_PROXY_SELECTIONS', class_name: 'NativeRuntimeProxySelection' },
							{ name: 'RUNTIME_PROBE_ROUTING', class_name: 'NativeRuntimeProbeRouting' },
						],
					},
					migrations: [
						{ tag: 'runtime-proxy-selections-v1', new_sqlite_classes: ['NativeRuntimeProxySelection'] },
						{ tag: 'runtime-probe-routing-v1', new_sqlite_classes: ['NativeRuntimeProbeRouting'] },
					],
				}
				: {}),
			queues: {
				producers: [{ binding: 'BUILDER_QUEUE', queue: queueName }],
				consumers: [{ queue: queueName, max_batch_size: 1, max_retries: 5, retry_delay: 30, dead_letter_queue: `${queueName}-dlq` }],
			},
			services: [
				{ binding: 'IAM', service: resources.iamService, entrypoint: 'Propustka' },
				{
					binding: 'EXECUTION',
					service: executionName,
					entrypoint: 'CloudflareExecutionWorker',
				},
				...(config.FABRIKA_BUILDER_HOSTED_CONFIG ? [{ binding: 'IAM_DELEGATION', service: resources.iamService, entrypoint: 'Propustka' }] : []),
				...(rollout ? [{ binding: 'EXECUTION_BUILDS', service: executionName, entrypoint: 'CloudflareExecutionWorker' }] : []),
				...(config.FABRIKA_BUILDER_HOSTED_CONFIG
					? [{ binding: 'IAM_DATA_ENROLLMENT_INSPECTION', service: resources.iamService, entrypoint: 'IamDataAuthorityInspection' }]
					: []),
				...(resources.controlService
					? [{ binding: 'CONTROL_REVISION_PROVISIONING', service: resources.controlService, entrypoint: 'ControlRevisionProvisioning' }]
					: []),
				...(config.FABRIKA_BUILDER_HOSTED_CONFIG && resources.controlService
					? [{ binding: 'CONTROL_PUBLISHED_DEPLOYMENT', service: resources.controlService, entrypoint: 'ControlPublishedDeployment' }]
					: []),
				...(rollout ? rollout.probeRouters.map(router => ({ binding: router.binding, service: router.routerName })) : []),
			],
			assets: { directory: './dist/cloudflare-assets', binding: 'ASSETS', run_worker_first: true },
			triggers: { crons: ['* * * * *'] },
			vars: {
				...config,
				...(rollout
					? {
						CLOUDFLARE_ACCOUNT_ID: rollout.accountId,
						RUNTIME_PROBE_ROUTER_CONFIG: JSON.stringify(rollout.probeRouters),
						...(rollout.proxyInitialVersions ? { RUNTIME_PROXY_SELECTION_CONFIG: JSON.stringify(rollout.proxyInitialVersions) } : {}),
						...(rollout.artifactPins ? { FABRIKA_BUILDER_NATIVE_ARTIFACT_PINS: JSON.stringify(rollout.artifactPins) } : {}),
					}
					: {}),
				...(config.FABRIKA_BUILDER_HOSTED_CONFIG ? { FABRIKA_BUILDER_NATIVE_IAM_SERVICE: resources.iamService } : {}),
				FABRIKA_BUILDER_BINDINGS: JSON.stringify(config.FABRIKA_BUILDER_BINDINGS),
				...(config.FABRIKA_BUILDER_HOSTED_CONFIG ? { FABRIKA_BUILDER_HOSTED_CONFIG: JSON.stringify(config.FABRIKA_BUILDER_HOSTED_CONFIG) } : {}),
			},
		},
		execution: {
			name: executionName,
			main: '../provider-execution-cloudflare/src/worker.ts',
			compatibility_date: '2026-10-04',
			compatibility_flags: ['nodejs_compat'],
			workers_dev: false,
			preview_urls: false,
			d1_databases: [{
				binding: 'EXECUTION_DB',
				database_name: `${resources.name}-execution`,
				database_id: resources.executionDatabaseId,
				migrations_dir: '../provider-execution-cloudflare/migrations',
			}],
			r2_buckets: [{ binding: 'EXECUTION_ARTIFACTS', bucket_name: `${resources.name}-execution-artifacts` }],
			durable_objects: { bindings: [{ name: 'EXECUTION_CONTAINERS', class_name: 'ExecutionContainer' }] },
			migrations: [{ tag: 'execution-containers-v1', new_sqlite_classes: ['ExecutionContainer'] }],
			containers: [{
				class_name: 'ExecutionContainer',
				image: native.brokerImage,
				instance_type: { vcpu: native.resources.vcpu, memory_mib: native.resources.memoryMiB, disk_mb: native.resources.diskMB },
				max_instances: native.resources.maxInstances,
			}],
			vars: { EXECUTION_CONFIG: native },
		},
		secrets: {
			builder: [
				'FABRIKA_EXECUTION_KEY',
				...(config.FABRIKA_BUILDER_HOSTED_CONFIG
					? [
						'FABRIKA_BUILDER_COMPILER_KEY',
						'FABRIKA_BUILDER_REVISION_PROVISIONING_KEY',
						'FABRIKA_BUILDER_PUBLISHED_DEPLOYMENT_KEY',
						'FABRIKA_BUILDER_TRUSTED_RUNTIME_SECRETS',
					]
					: []),
				...(rollout ? ['CLOUDFLARE_API_TOKEN', 'FABRIKA_ROLLOUT_KEY', 'FABRIKA_PROBE_KEY'] : []),
			],
			execution: ['FABRIKA_EXECUTION_KEY'],
		},
		builderMigrations: [
			'0001_builder.sql',
			'0002_execution_handles.sql',
			'0003_project_bindings.sql',
			'0004_hosted_lifecycle.sql',
			'0005_hosted_published_artifacts.sql',
		],
		executionMigrations: ['0001-custody.sql', '0002-worker-artifacts.sql'],
		operatorInitialization: {
			...(config.FABRIKA_BUILDER_HOSTED_CONFIG
				? {
					iamInspectionConfiguration: 'DATA_AUTHORITY_INSPECTION_CONFIG',
					iamInspectionMigrations: {
						native: '../iam/migrations/0019_data_authority_inspection.sql',
						postgres: '../iam/migrations-postgres/0013_data_authority_inspection.sql',
					},
					iamProvisioningConfiguration: 'DATA_AUTHORITY_PROVISIONING_CONFIG',
					inspectionProvisionerPolicyField: 'provisioningRegistrationIds',
					provisionerInspectionPolicyField: 'inspectionRegistrationIds',
					controlRevisionProvisioningConfiguration: 'FABRIKA_CONTROL_REVISION_BINDINGS',
					controlInspectionReaderPolicyField: 'inspectionReaders',
					trustedInspectionSecrets: ['FABRIKA_DATA_INSPECTION_ID', 'FABRIKA_DATA_INSPECTION_KEY', 'FABRIKA_PROBE_SOURCE_KEY'],
					controlPublishedDeploymentConfiguration: 'FABRIKA_CONTROL_PUBLISHED_DEPLOYMENT_CALLERS',
				}
				: {}),
			...(rollout
				? {
					runtimeRolloutDatabaseBinding: 'RUNTIME_ROLLOUT_DB',
					runtimeRolloutMigrationBundles: [{
						bundle: 'cloudflare-runtime-rollout',
						filename: '0001_runtime_rollout.sql',
						statements: [RUNTIME_ROLLOUT_CUSTODY_SQL],
					}, {
						bundle: 'cloudflare-runtime-probe-router',
						filename: '0002_runtime_probe_router.sql',
						statements: [RUNTIME_PROBE_ROUTER_CUSTODY_SQL],
					}],
					privateProbeRouters: rollout.probeRouters.map(router => ({
						name: router.routerName,
						initialVersion: router.initialVersion,
						scope: router.scope,
						proxyName: router.proxyName,
						source: NATIVE_PRIVATE_PROBE_ROUTER_SOURCE,
						workers_dev: false,
						preview_urls: false,
						routes: [],
						services: [],
						secrets: ['FABRIKA_PROBE_KEY'],
						vars: { ROUTER_NAME: router.routerName },
						version_metadata: { binding: 'ROUTER_VERSION' },
					})),
				}
				: {}),
			iamMigrationsDirectory: '../iam/migrations',
			controlMigrationsDirectory: '../control/migrations',
			sourceDatabaseBinding: 'SOURCE_MUTATION_DB',
			sourceMigrationBundles: [...SOURCE_MUTATION_MIGRATIONS, ...SOURCE_REVISION_BINDING_MIGRATIONS],
			controlCompilerBinding: { binding: 'DELIVERY_COMPILER', service: resources.name },
			controlCompilerSecret: 'FABRIKA_DELIVERY_COMPILER_KEY',
			controlCompilerSemantics: { name: 'FABRIKA_DELIVERY_COMPILER_SEMANTICS', value: READ_ONLY_DELIVERY_COMPILATION },
			controlIamProvisioningBinding: { binding: 'IAM_DATA_PROVISIONING', service: resources.iamService, entrypoint: 'IamDataAuthorityProvisioning' },
		},
	}
}

export function createCloudflareBuilderWorker(options: CloudflareBuilderOptions = {}) {
	return {
		async fetch(request: Request, bindings: CloudflareBuilderBindings, context: Pick<ExecutionContext, 'waitUntil'>): Promise<Response> {
			try {
				const builder = createCloudflareBuilder(bindings, options)
				const response = await builder.handler(request)
				context.waitUntil(
					builder.store.dispatch(builder.queue, 25).catch(() => {
						console.error('Builder outbox dispatch requires durable recovery')
					}),
				)
				return response
			} catch {
				console.error('Native builder configuration or request failed')
				return Response.json({ error: 'The operation could not complete.' }, { status: 503 })
			}
		},
		async queue(batch: MessageBatch<unknown>, bindings: CloudflareBuilderBindings): Promise<void> {
			const builder = createCloudflareBuilder(bindings, options)
			await consumeBuilderDeliveries(builder.runtime, batch.messages)
		},
		async scheduled(_event: ScheduledController, bindings: CloudflareBuilderBindings): Promise<void> {
			const builder = createCloudflareBuilder(bindings, options)
			await maintainCloudflareBuilder(builder.store, builder.runtime, builder.queue, builder.hosted?.lifecycle)
		},
	}
}

export default createCloudflareBuilderWorker()

export { cloudflareBuilderBlobStore } from './consumer/cloudflare-ports'
