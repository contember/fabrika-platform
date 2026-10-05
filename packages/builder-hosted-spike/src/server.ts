import { createIam, type FetchLike, HttpIamDelegationRpc, HttpIamRpc } from '@fabrika/auth'
import type { BlobStore, SqlDatabase } from '@fabrika/platform'
import { applyPostgresMigrations, PostgresDatabase, type PostgresMigrationPlan, S3BlobStore } from '@fabrika/platform-node'
import type { ExecutionProvider, ProviderEnvelope } from '@fabrika/provider-contract'
import { dockerExecutionPostgresMigrationPlan } from '@fabrika/provider-execution-docker'
import { swarmVmExecutionMigrationPlan } from '@fabrika/provider-execution-swarmvm'
import { join } from 'node:path'
import { HttpZeropsPreparedArtifactClient } from '../../source-zerops/src/prepared-transport'
import { createCheckedCompilationHttp } from './consumer/checked-compilation-http'
import { parseServerConfiguration } from './consumer/config'
import {
	createHostedBuilderComposition,
	createHostedRuntimeAuthentication,
	type HostedBuilderCompositionOptions,
} from './consumer/hosted-composition'
import { createHttpHostedRevisionProvisioner } from './consumer/hosted-provisioning'
import { createHttpHostedZeropsPreview } from './consumer/hosted-zerops-preview'
import { startBuilderWorker } from './consumer/worker'
import { BuilderExecutionRuntime } from './execution-coordinator'
import { type BuilderHandlerOptions, createBuilderHandler as portableBuilderHandler } from './handler'
import type { HostedPreviewPort } from './hosted-lifecycle-contracts'
import { createHostedZeropsPublishedArtifacts } from './hosted-zerops-published-artifacts'
import { createHostedPublishedDeploymentHttpResolver, createHostedZeropsPublishedArtifactsHttp } from './hosted-zerops-published-transport'
import { createNodeExecution, type NodeExecutionOptions } from './node-execution'
import { builderMigrationPlan } from './persistence/migrate'
import { SqlBuilderStore } from './persistence/repository'
import { BUILDER_APP_ID } from './schema'
import { BuilderService } from './service'

export function createBuilderHandler(options: Omit<BuilderHandlerOptions, 'assets'> & Partial<Pick<BuilderHandlerOptions, 'assets'>>) {
	return portableBuilderHandler({
		...options,
		assets: options.assets ?? {
			fetch: async (request) => new Response(Bun.file(join(import.meta.dir, new URL(request.url).pathname.slice(1)))),
		},
	})
}

export function createNodeBuilder(options: {
	configuration: ReturnType<typeof parseServerConfiguration>
	database: SqlDatabase
	blobs: BlobStore
	execution: ExecutionProvider
	target: ProviderEnvelope
	preview?: HostedPreviewPort
	iamFetch?: FetchLike
	controlFetch?: FetchLike
	runtimeFetch?: FetchLike
	resolveZeropsAllocation?: HostedBuilderCompositionOptions['resolveZeropsAllocation']
	proxyArtifactBindings?: HostedBuilderCompositionOptions['proxyArtifactBindings']
	zeropsAllocation?: HostedBuilderCompositionOptions['zeropsAllocation']
}) {
	const { env, execution } = options.configuration
	const store = new SqlBuilderStore(options.database)
	const runtime = new BuilderExecutionRuntime({
		store,
		blobs: options.blobs,
		execution: options.execution,
		installationId: execution.installationId,
		target: options.target,
	})
	const iam = new HttpIamRpc({ origin: env.FABRIKA_IAM_RPC_ORIGIN, key: env.FABRIKA_IAM_RPC_KEY, fetch: options.iamFetch })
	let hosted: ReturnType<typeof createHostedBuilderComposition> | undefined
	let publishedArtifacts: ReturnType<typeof createHostedZeropsPublishedArtifactsHttp> | undefined
	if (env.FABRIKA_BUILDER_HOSTED_CONFIG) {
		const config = env.FABRIKA_BUILDER_HOSTED_CONFIG
		let zerops: ReturnType<typeof createHttpHostedZeropsPreview> | undefined
		if (!options.preview) {
			if (
				!env.FABRIKA_BUILDER_ZEROPS_RUNTIME_CALLERS || !env.FABRIKA_BUILDER_REVISION_PROVISIONING_ORIGIN
				|| !env.FABRIKA_BUILDER_REVISION_PROVISIONING_KEY || !env.FABRIKA_BUILDER_CHECKED_COMPILATION_KEY
				|| config.registrations.some(registration => registration.deployment.provider !== 'zerops')
			) {
				throw new Error('Node hosted Zerops runtime callers are not configured')
			}
			zerops = createHttpHostedZeropsPreview({
				store,
				config,
				iam,
				issuer: env.FABRIKA_IAM_ISSUER,
				callers: env.FABRIKA_BUILDER_ZEROPS_RUNTIME_CALLERS,
				provisioner: createHttpHostedRevisionProvisioner({
					origin: env.FABRIKA_BUILDER_REVISION_PROVISIONING_ORIGIN,
					key: env.FABRIKA_BUILDER_REVISION_PROVISIONING_KEY,
					fetch: options.runtimeFetch,
				}),
				fetch: options.runtimeFetch,
			})
		}
		const preview = options.preview ?? zerops?.preview
		if (!env.FABRIKA_BUILDER_COMPILER_KEY || !env.FABRIKA_IAM_DELEGATION_KEY || !preview) {
			throw new Error('Node hosted builder collaborators are not configured')
		}
		hosted = createHostedBuilderComposition({
			store,
			blobs: options.blobs,
			config: env.FABRIKA_BUILDER_HOSTED_CONFIG,
			bindings: env.FABRIKA_BUILDER_BINDINGS,
			iam,
			issuer: env.FABRIKA_IAM_ISSUER,
			builderOrigin: env.FABRIKA_BUILDER_ORIGIN,
			delegation: new HttpIamDelegationRpc({
				origin: env.FABRIKA_IAM_RPC_ORIGIN,
				delegationKey: env.FABRIKA_IAM_DELEGATION_KEY,
				fetch: options.iamFetch,
			}),
			compilerKey: env.FABRIKA_BUILDER_COMPILER_KEY,
			preview,
			controlFetch: options.controlFetch,
			resolveZeropsAllocation: options.resolveZeropsAllocation ?? zerops?.resolveZeropsAllocation,
			proxyArtifactBindings: options.proxyArtifactBindings ?? zerops?.proxyArtifactBindings,
			zeropsAllocation: options.zeropsAllocation ?? zerops?.zeropsAllocation,
		})
		const publishedOrigin = env.FABRIKA_BUILDER_PUBLISHED_DEPLOYMENT_ORIGIN
		const publishedKey = env.FABRIKA_BUILDER_PUBLISHED_DEPLOYMENT_KEY
		const preparedOrigin = env.FABRIKA_BUILDER_ZEROPS_PREPARED_SOURCE_ORIGIN
		const preparedKey = env.FABRIKA_BUILDER_ZEROPS_PREPARED_SOURCE_KEY
		const readKey = env.FABRIKA_BUILDER_ZEROPS_PUBLISHED_READ_KEY
		const prepareKey = env.FABRIKA_BUILDER_ZEROPS_PUBLISHED_PREPARE_KEY
		if (publishedOrigin && publishedKey && preparedOrigin && preparedKey && readKey && prepareKey) {
			const runtimeFetch = options.runtimeFetch
			const prepared = new HttpZeropsPreparedArtifactClient({
				baseUrl: preparedOrigin,
				provisioningKey: preparedKey,
				fetch: runtimeFetch
					? (input, init) => {
						const request = new Request(input, init)
						return runtimeFetch(request.url, request)
					}
					: undefined,
			})
			const artifacts = createHostedZeropsPublishedArtifacts({
				store,
				compiler: hosted.compiler,
				prepared,
				resolvePublishedDeployment: createHostedPublishedDeploymentHttpResolver({
					origin: publishedOrigin,
					key: publishedKey,
					fetch: options.runtimeFetch,
				}),
			})
			publishedArtifacts = createHostedZeropsPublishedArtifactsHttp({
				artifacts,
				readKey,
				prepareKey,
				forbiddenKeys: [
					env.FABRIKA_BUILDER_COMPILER_KEY,
					env.FABRIKA_BUILDER_CHECKED_COMPILATION_KEY,
					env.FABRIKA_BUILDER_REVISION_PROVISIONING_KEY,
					env.FABRIKA_IAM_DELEGATION_KEY,
					env.FABRIKA_IAM_RPC_KEY,
					publishedKey,
					preparedKey,
					...(env.FABRIKA_BUILDER_ZEROPS_RUNTIME_CALLERS?.map(caller => caller.key) ?? []),
				].filter(value => value !== undefined),
			})
		} else if (!options.preview) throw new Error('Default hosted Node published custody readers are not configured')
	}
	const service = new BuilderService(
		store,
		runtime,
		{ bindings: env.FABRIKA_BUILDER_BINDINGS, lifecycle: hosted?.lifecycle },
		env.FABRIKA_BUILDER_ORIGIN,
	)
	const iamEnv = { IAM: iam, FABRIKA_IAM_ISSUER: env.FABRIKA_IAM_ISSUER }
	const runtimeAuthentication = createHostedRuntimeAuthentication(iamEnv, env.FABRIKA_BUILDER_HOSTED_CONFIG)
	const checkedCompiler = hosted?.compiler
	const handler = createBuilderHandler({
		service,
		builderIam: createIam(iamEnv, { appId: BUILDER_APP_ID }),
		mcpIam: createIam(iamEnv, {
			appId: BUILDER_APP_ID,
			tokenAudience: { kind: 'resource', app: BUILDER_APP_ID, resource: `${service.builderOrigin}/mcp` },
		}),
		runtimeIam: runtimeAuthentication,
		previewOrigins: [env.FABRIKA_BUILDER_PREVIEW_ORIGIN, env.FABRIKA_BUILDER_STAGING_ORIGIN, ...runtimeAuthentication.origins],
		compiler: hosted?.privateCompiler,
		zeropsPublishedArtifacts: publishedArtifacts,
		checkedCompilation: checkedCompiler && env.FABRIKA_BUILDER_CHECKED_COMPILATION_KEY
			? createCheckedCompilationHttp({
				key: env.FABRIKA_BUILDER_CHECKED_COMPILATION_KEY,
				load: (request, signal) => checkedCompiler.checkedZeropsCompilation(request, signal),
			})
			: undefined,
	})
	return { store, runtime, service, handler, hosted, publishedArtifacts }
}

export async function createConfiguredNodeBuilder(options: {
	configuration: ReturnType<typeof parseServerConfiguration>
	database: SqlDatabase
	blobs: BlobStore
	iamFetch?: FetchLike
	controlFetch?: FetchLike
	runtimeFetch?: FetchLike
	swarmFetch?: NodeExecutionOptions['swarmFetch']
}) {
	const execution = await createNodeExecution({
		database: options.database,
		configuration: options.configuration.executionConfiguration,
		swarmFetch: options.swarmFetch,
	})
	const builder = createNodeBuilder({ ...options, execution: execution.runtime, target: execution.target })
	return { ...builder, execution }
}

async function migrate(url: string, plan: Readonly<PostgresMigrationPlan>): Promise<void> {
	const executionDb = PostgresDatabase.connect(url, { max: 1 })
	try {
		await applyPostgresMigrations(executionDb, plan)
	} finally {
		await executionDb.close()
	}
	const builderDb = PostgresDatabase.connect(url, { max: 1 })
	try {
		await applyPostgresMigrations(builderDb, builderMigrationPlan())
	} finally {
		await builderDb.close()
	}
}

async function main(): Promise<void> {
	const configuration = parseServerConfiguration(process.env)
	const { env } = configuration
	const migrationPlan = configuration.executionConfiguration.provider === 'docker-execution'
		? dockerExecutionPostgresMigrationPlan()
		: swarmVmExecutionMigrationPlan()
	await migrate(env.FABRIKA_BUILDER_DATABASE_URL, migrationPlan)
	const database = PostgresDatabase.connect(env.FABRIKA_BUILDER_DATABASE_URL, { max: 4 })
	try {
		const blobs = S3BlobStore.connect({
			bucket: env.FABRIKA_BUILDER_S3_BUCKET,
			accessKeyId: env.FABRIKA_BUILDER_S3_ACCESS_KEY_ID,
			secretAccessKey: env.FABRIKA_BUILDER_S3_SECRET_ACCESS_KEY,
			endpoint: env.FABRIKA_BUILDER_S3_ENDPOINT,
			region: env.FABRIKA_BUILDER_S3_REGION,
			virtualHostedStyle: false,
		})
		const execution = await createNodeExecution({ database, configuration: configuration.executionConfiguration })
		const { store, runtime, handler, hosted } = createNodeBuilder({
			configuration,
			database,
			blobs,
			execution: execution.runtime,
			target: execution.target,
		})
		const server = Bun.serve({ hostname: '0.0.0.0', port: 3000, maxRequestBodySize: 160_000, fetch: handler })
		const worker = startBuilderWorker(store, runtime, hosted?.lifecycle)
		let shuttingDown = false
		const shutdown = async () => {
			if (shuttingDown) return
			shuttingDown = true
			await server.stop(false)
			await worker.stop()
			try {
				await runtime.reconcile()
			} catch {
				console.error('Builder shutdown left durable recovery work')
			} finally {
				await database.close()
			}
		}
		for (const signal of ['SIGTERM', 'SIGINT']) {
			process.once(signal, () => {
				void shutdown().catch(() => {
					console.error('Builder shutdown failed')
					process.exitCode = 1
				})
			})
		}
		console.info('Hosted builder listening on its private service port')
	} catch {
		await database.close()
		throw new Error('Builder startup failed')
	}
}

if (import.meta.main) {
	void main().catch(() => {
		console.error('Builder startup failed; check operator configuration and services')
		process.exitCode = 1
	})
}
