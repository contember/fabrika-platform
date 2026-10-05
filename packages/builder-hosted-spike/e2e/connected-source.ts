import type { SqlDatabase } from '@fabrika/platform'
import type { DeliveryRegistrationIdentityDto, DeliverySourceBindingDto } from '../../control-contract/src/index'
import { cloudflareSourceCredentialSha256, createCloudflareDeliverySource } from '../../control/src/cloudflare-delivery-source'
import { unavailableSourceConnection } from '../../control/src/source-connection-port'
import { GitHubAppClient } from '../../github-app/src/index'
import {
	buildZeropsSourceCredentialBundleV2,
	serializeZeropsSourceCredentialBundleV2,
	sha256ZeropsSourceCredentialBundleV2,
	zeropsSourceCredentialEnvV2,
} from '../../provider-zerops/src/source'
import { createSourceRuntime, type SourceEnvironment } from '../../source-zerops/src/config'
import { GitHubConnection, mintSourceBuilderRepositoryClient } from '../../source-zerops/src/github-connection'
import {
	parseSourceMergeRequest,
	parseSourceObservationRequest,
	parseSourceOperationStatusRequest,
	parseSourcePublishRequest,
	parseSourcePullRequestRequest,
} from '../../source-zerops/src/kernel'
import { applySourceMigrations } from '../../source-zerops/src/migrate'
import { ZeropsSourceMutationClient } from '../../source-zerops/src/mutation-client'
import {
	SOURCE_MERGE_PATH,
	SOURCE_MUTATION_STATUS_PATH,
	SOURCE_OBSERVE_PATH,
	SOURCE_PUBLISH_PATH,
	SOURCE_PULL_REQUEST_PATH,
} from '../../source-zerops/src/mutation-codecs'
import type { SourceBuilderBinding } from '../../source-zerops/src/mutation-config'
import { SourceMutationError, SqlSourceMutationStore } from '../../source-zerops/src/mutation-store'
import { SqlSourceRevisionBindings } from '../../source-zerops/src/revision-binding'
import { createRevisionBoundSourceKernels } from '../../source-zerops/src/revision-binding-kernel'
import {
	createSourceRevisionEnrollmentHandler,
	HttpSourceRevisionEnrollmentClient,
	SOURCE_REVISION_ENROLL_PATH,
} from '../../source-zerops/src/revision-binding-transport'
import { ConnectedGitHub } from './connected-github'

const allowedPaths = [
	'src/app.ts',
	'src/server.ts',
	'src/app.test.ts',
	'.fabrika/intent/brief.md',
	'.fabrika/runtime/config.ts',
	'.fabrika/runtime/trusted.ts',
	'.fabrika/runtime/generated.ts',
	'.fabrika/runtime/generated-entry.ts',
	'.fabrika/runtime/trusted-entry.ts',
	'.fabrika/runtime/trusted-startup.ts',
	'.fabrika/runtime/candidate-probe.ts',
	'.fabrika/runtime/dispatch-loop.ts',
	'package.json',
	'.fabrika/trusted/migrations/0001_fresh_preview.sql',
	'migrations/0001_fresh_preview.sql',
	'.fabrika/placement.json',
	'.fabrika/trusted/entry.ts',
	'.fabrika/generated/entry.ts',
	'.fabrika/build.ts',
	'fabrika.config.ts',
	'zerops.yaml',
	'.fabrika/execution.config.ts',
	'.fabrika/companion-services.json',
]

export async function connectedSource(input: {
	database: SqlDatabase
	source: DeliverySourceBindingDto
	registration: DeliveryRegistrationIdentityDto
	sourceBindingId: string
}) {
	await applySourceMigrations(input.database)
	const github = new ConnectedGitHub(input.source.owner, input.source.repository, input.source.ref.slice('refs/heads/'.length))
	const connectionId = input.source.provider === 'zerops' ? input.source.connectionId : 'cloudflare'
	const bundle = serializeZeropsSourceCredentialBundleV2(
		buildZeropsSourceCredentialBundleV2({ connectionId, githubAppId: '123', privateKeyPem: github.privateKeyPem, capability: 'builder-write' }),
	)
	const credentialSha256 = input.source.provider === 'cloudflare'
		? await cloudflareSourceCredentialSha256('123', github.privateKeyPem)
		: await sha256ZeropsSourceCredentialBundleV2(bundle)
	const binding: SourceBuilderBinding = {
		appId: input.registration.appId,
		env: input.registration.env,
		registrationSha256: input.registration.sha256,
		connectionId,
		githubAppId: '123',
		credentialSha256,
		installationId: 42,
		repositoryId: 100,
		owner: input.source.owner,
		repository: input.source.repository,
		ref: 'refs/heads/fabrika/template',
		baseRef: input.source.baseRef,
		allowedPaths,
		requiredChecks: [{ kind: 'check-run', name: 'test', appId: 11 }],
	}
	if (input.source.provider === 'cloudflare') {
		const native = createCloudflareDeliverySource({
			GITHUB_APP_ID: '123',
			GITHUB_APP_PRIVATE_KEY: github.privateKeyPem,
			FABRIKA_SOURCE_CAPABILITY: 'builder-write',
			FABRIKA_SOURCE_CONNECTION_ID: connectionId,
			SOURCE_MUTATION_DB: input.database,
			FABRIKA_SOURCE_BUILDER_BINDINGS: JSON.stringify([binding]),
			FABRIKA_SOURCE_REVISION_BINDINGS: JSON.stringify([{ sourceBindingId: input.sourceBindingId, appId: binding.appId, env: binding.env }]),
		}, github.transport)
		if (!native.revisionBindings) throw new Error('Native private Source enrollment port missing')
		return { github, port: native, revisionBindings: native.revisionBindings, close: async () => {} }
	}
	const connection = await GitHubConnection.create({
		credentialSlotsV2: [{ name: await zeropsSourceCredentialEnvV2(connectionId), credentialBundle: bundle }],
		createClient: options => GitHubAppClient.create({ ...options, fetch: github.transport }),
	})
	const revisions = new SqlSourceRevisionBindings({
		db: input.database,
		provider: 'zerops',
		ceilings: () => [{ sourceBindingId: input.sourceBindingId, provider: 'zerops', binding }],
	})
	const repositoryClient = (binding: SourceBuilderBinding, signal: AbortSignal) => mintSourceBuilderRepositoryClient(connection, binding, signal)
	const mutationStore = new SqlSourceMutationStore(input.database)
	const { mutations, observations } = createRevisionBoundSourceKernels({
		provider: 'zerops',
		repositoryClient,
		store: mutationStore,
		bindings: () => [binding],
		revisions,
	})
	const rpcKey = 'connected-private-source-rpc-key-32-bytes'
	const provisioningKey = 'connected-private-source-provisioning-key-32-bytes'
	const enroll = createSourceRevisionEnrollmentHandler({ enrollment: revisions, provisioningKey, mutationRpcKey: rpcKey })
	let runtime: Awaited<ReturnType<typeof createSourceRuntime>> | undefined
	const environment = {
		FABRIKA_SOURCE_RPC_KEY: rpcKey,
		FABRIKA_SOURCE_REVISION_PROVISIONING_KEY: provisioningKey,
		FABRIKA_SOURCE_BUILDER_BINDINGS: JSON.stringify([binding]),
		FABRIKA_SOURCE_REVISION_BINDINGS: JSON.stringify([{ sourceBindingId: input.sourceBindingId, appId: binding.appId, env: binding.env }]),
		[await zeropsSourceCredentialEnvV2(connectionId)]: bundle,
	}
	const server = Bun.serve({
		hostname: '127.0.0.1',
		port: 0,
		fetch: async request => {
			if (runtime) return runtime.service.fetch(request)
			if (new URL(request.url).pathname === SOURCE_REVISION_ENROLL_PATH) return enroll(request)
			if (request.headers.get('authorization') !== `Bearer ${rpcKey}`) return new Response(null, { status: 401 })
			const path = new URL(request.url).pathname
			try {
				const body: unknown = await request.json()
				if (path === SOURCE_PUBLISH_PATH) return Response.json(await mutations.publishRevision(parseSourcePublishRequest(body), request.signal))
				if (path === SOURCE_PULL_REQUEST_PATH) {
					return Response.json(await mutations.createPullRequest(parseSourcePullRequestRequest(body), request.signal))
				}
				if (path === SOURCE_MERGE_PATH) return Response.json(await mutations.mergePullRequest(parseSourceMergeRequest(body), request.signal))
				if (path === SOURCE_MUTATION_STATUS_PATH) return Response.json(await mutations.status(parseSourceOperationStatusRequest(body), request.signal))
				if (path === SOURCE_OBSERVE_PATH) return Response.json(await observations.observe(parseSourceObservationRequest(body), request.signal))
				return new Response(null, { status: 404 })
			} catch (error) {
				return Response.json({ error: { code: error instanceof SourceMutationError ? error.code : 'unavailable' } }, { status: 503 })
			}
		},
	})
	const http = new ZeropsSourceMutationClient({ baseUrl: server.url.origin, rpcKey })
	const port = {
		...unavailableSourceConnection(input.source.provider),
		mutations: http,
		observations: http,
	}
	return {
		github,
		origin: server.url.origin,
		environment,
		async installDefaultRoot(additionalEnvironment: SourceEnvironment) {
			if (runtime) throw new Error('Default Source runtime already installed')
			runtime = await createSourceRuntime({
				mutationDatabase: input.database,
				env: { ...additionalEnvironment, ...environment },
				githubFetch: github.transport,
				metadataFetch: (request, init) => github.transport(request instanceof Request ? request.url : request.toString(), init),
				downloadFetch: github.downloadTransport,
			})
			return runtime
		},
		port,
		revisionBindings: new HttpSourceRevisionEnrollmentClient({ baseUrl: server.url.origin, provisioningKey }),
		async close() {
			await server.stop(true)
			await runtime?.close()
		},
	}
}
