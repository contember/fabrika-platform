import type { BlobStore, SqlDatabase } from '@fabrika/platform'
import { READ_ONLY_DELIVERY_COMPILATION } from '../../control/src/delivery-compilation'
import { HttpDeliverySourceCompiler } from '../../control/src/node/delivery-compiler'
import { parseServerConfiguration } from '../src/consumer/config'
import { testPlan } from '../src/consumer/test-harness'
import { createConfiguredNodeBuilder, createNodeBuilder } from '../src/server'
import { TRUSTED_COMPILER_PATH } from '../src/trusted-compiler-http'
import { connectedProjectSchema } from './connected-builder'
import type { ConnectedProduct } from './connected-product'
import type { ConnectedSwarmApi } from './connected-swarm'

export async function connectedDefaultNode(options: {
	h: ConnectedProduct
	database: SqlDatabase
	databaseUrl: string
	blobs: BlobStore
	storage: { bucket: string; accessKeyId: string; secretAccessKey: string; endpoint: string; region: string }
	swarm: ConnectedSwarmApi
}) {
	const { h, database, blobs, swarm } = options
	if (h.composition !== 'services-only' || !h.runtimeAllocations || !('origin' in h.source)) {
		throw new Error('Actual Zerops default composition required')
	}
	const seed = connectedProjectSchema.parse(
		(await h.builder.call('create_project', {
			bindingId: h.builder.binding.id,
			name: 'Default Node installation registration',
			brief: 'Read the operator registration for the production Node composition.',
			plan: testPlan,
			definition: h.model.definition,
			idempotencyKey: 'default-node-operator-registration',
		})).structuredContent,
	)
	const { projectId: _projectId, ...registration } = await h.compiler.registration(seed.project.id)
	const binding = {
		...registration.binding,
		executionTarget: { provider: 'swarmvm-execution', version: 1, payload: { poolBindingReference: swarm.configuration.poolBindingReference } },
	}
	const compilerKey = 'connected-default-node-private-compiler-key-32-bytes'
	const checkedKey = 'connected-default-node-private-checked-key-32-bytes'
	const preparedKey = 'connected-default-node-source-prepared-key-32-bytes'
	const publishedKey = 'connected-default-node-published-evidence-key-32-bytes'
	const readKey = 'connected-default-node-published-read-key-32-bytes'
	const prepareKey = 'connected-default-node-published-prepare-key-32-bytes'
	const environment = {
		FABRIKA_BUILDER_BINDINGS: JSON.stringify([binding]),
		FABRIKA_BUILDER_HOSTED_CONFIG: JSON.stringify({
			organizationId: binding.organizationId,
			controlApp: 'vozka',
			controlResource: 'https://control.example.test/api/automation/rpc',
			registrations: [{ ...registration, binding }],
		}),
		FABRIKA_BUILDER_COMPILER_KEY: compilerKey,
		FABRIKA_BUILDER_CHECKED_COMPILATION_KEY: checkedKey,
		FABRIKA_IAM_DELEGATION_KEY: h.builder.auth.delegationKey,
		FABRIKA_BUILDER_REVISION_PROVISIONING_KEY: h.provisioningKey,
		FABRIKA_BUILDER_REVISION_PROVISIONING_ORIGIN: h.provisioningOrigin,
		FABRIKA_BUILDER_PUBLISHED_DEPLOYMENT_ORIGIN: h.provisioningOrigin,
		FABRIKA_BUILDER_PUBLISHED_DEPLOYMENT_KEY: publishedKey,
		FABRIKA_BUILDER_ZEROPS_PREPARED_SOURCE_ORIGIN: h.source.origin,
		FABRIKA_BUILDER_ZEROPS_PREPARED_SOURCE_KEY: preparedKey,
		FABRIKA_BUILDER_ZEROPS_PUBLISHED_READ_KEY: readKey,
		FABRIKA_BUILDER_ZEROPS_PUBLISHED_PREPARE_KEY: prepareKey,
		FABRIKA_BUILDER_ZEROPS_RUNTIME_CALLERS: JSON.stringify([{
			bindingId: binding.id,
			origin: h.runtimeAllocations.origin,
			key: h.runtimeAllocations.key,
		}]),
		FABRIKA_BUILDER_DATABASE_URL: options.databaseUrl,
		FABRIKA_BUILDER_S3_BUCKET: options.storage.bucket,
		FABRIKA_BUILDER_S3_ACCESS_KEY_ID: options.storage.accessKeyId,
		FABRIKA_BUILDER_S3_SECRET_ACCESS_KEY: options.storage.secretAccessKey,
		FABRIKA_BUILDER_S3_ENDPOINT: options.storage.endpoint,
		FABRIKA_BUILDER_S3_REGION: options.storage.region,
		FABRIKA_BUILDER_INSTALLATION_ID: swarm.configuration.installationId,
		FABRIKA_BUILDER_EXECUTION_CONFIG: JSON.stringify({
			provider: 'swarmvm-execution',
			config: { ...swarm.configuration, encryptionKey: Buffer.from(swarm.configuration.encryptionKey).toString('base64') },
		}),
		FABRIKA_BUILDER_ORIGIN: h.builder.server.url.origin,
		FABRIKA_BUILDER_PREVIEW_ORIGIN: 'https://preview.example.test',
		FABRIKA_BUILDER_STAGING_ORIGIN: 'https://staging.example.test',
		FABRIKA_IAM_ISSUER: h.builder.auth.fixture.env.ISSUER,
		FABRIKA_IAM_RPC_ORIGIN: h.builder.auth.iamServer.url.origin,
		FABRIKA_IAM_RPC_KEY: h.builder.auth.rpcKey,
	}
	const configuration = parseServerConfiguration(environment)
	const compose = () => createConfiguredNodeBuilder({ configuration, database, blobs, swarmFetch: swarm.fetch, controlFetch: h.controlFetch })
	let executionRoot = await compose()
	let root = executionRoot
	h.builder.mountDefaultRoot(() => {
		root = {
			...createNodeBuilder({
				configuration,
				database,
				blobs,
				execution: executionRoot.execution.runtime,
				target: executionRoot.execution.target,
				controlFetch: h.controlFetch,
			}),
			execution: executionRoot.execution,
		}
		return root
	})
	const compiler = new HttpDeliverySourceCompiler({
		endpoint: new URL(TRUSTED_COMPILER_PATH, h.builder.server.url).href,
		key: compilerKey,
		compilationSemantics: READ_ONLY_DELIVERY_COMPILATION,
		fetch: (input, init) => root.handler(new Request(input, init)),
	})
	h.provisioningEnv.DELIVERY_SOURCE_COMPILER = compiler
	h.controlEnv.DELIVERY_SOURCE_COMPILER = compiler
	return {
		async restart() {
			executionRoot = await compose()
			h.builder.restart()
		},
		get root() {
			return root
		},
		environment,
		binding,
		registration,
		compilerKey,
		checkedKey,
		preparedKey,
		publishedKey,
		readKey,
		prepareKey,
	}
}
