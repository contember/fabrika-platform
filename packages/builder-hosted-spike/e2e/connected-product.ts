/// <reference types="@cloudflare/workers-types" />
import { createIam, HttpIamDataAuthorityProvisioningRpc, TokenVerifier } from '@fabrika/auth'
import { type DownstreamDelegationGrant, PROXY_TOKEN_HEADER, uuidv7 } from '@fabrika/auth-core'
import type { SqlDatabase } from '@fabrika/platform'
import type { ControlProvider, ProviderDeployInput } from '@fabrika/provider-contract'
import { Database } from 'bun:sqlite'
import { z } from 'zod'
import { createRpcClient } from '../../app/src/client'
import { defaultDeliveryAutomationRules, type DeliveryControlRpcContract, type DeliverySourceBindingDto } from '../../control-contract/src/index'
import { CONTROL_PROXY_GATES } from '../../control/fabrika.gates'
import { createHarness } from '../../control/src/__tests__/helpers/harness'
import { toAppDto } from '../../control/src/api/registry/apps'
import { controlApp } from '../../control/src/app'
import { connectedRevisionReceiptSchema } from '../../control/src/db/revision-source-enrollments'
import { RefreshingDeliveryActorAuthorizer } from '../../control/src/delivery-actor-authorizer'
import { deliveryRegistrationIdentity } from '../../control/src/delivery-registration'
import type { Env } from '../../control/src/env'
import { enrollTrustedHostedDeliveryBinding } from '../../control/src/hosted-delivery-binding'
import { GitHubAppRepoSource } from '../../control/src/repo-source'
import { handlePrivateRevisionProvisioning, type RevisionProvisioningEnv } from '../../control/src/revision-provisioning-transport'
import { type ControlJobMessage, executeDeploy } from '../../control/src/run-lifecycle'
import { buildRunDeps } from '../../control/src/services'
import { fetchImplementation } from '../../iam/src/__tests__/helpers/oauth'
import { createIamDelegationRpc } from '../../iam/src/delegation'
import { cloudflareArtifact, cloudflareArtifactCodec } from '../../provider-cloudflare/src/codec'
import { Authorizer, compileGates, type ResolvedApp } from '../../proxy-core/src/index'
import { hostedBuilderConfigurationSchema } from '../src/consumer/hosted-config'
import { createHttpHostedRevisionProvisioner } from '../src/consumer/hosted-provisioning'
import { createHttpHostedZeropsPreview } from '../src/consumer/hosted-zerops-preview'
import { createBuilderHandler } from '../src/handler'
import { HostedTrustedCompiler } from '../src/hosted-compiler'
import { HostedControlConnector } from '../src/hosted-control'
import { HostedBuilderLifecycle } from '../src/hosted-lifecycle'
import type { HostedPreviewInput } from '../src/hosted-lifecycle-contracts'
import { MemoryBlobs, SqliteTestDatabase } from '../src/persistence/test-harness'
import { runtimeGates } from '../src/schema'
import { BUILDER_APP_ID } from '../src/schema'
import type { TrustedDeployment } from '../src/trusted-compiler'
import { connectedBuilder } from './connected-builder'
import { connectedBookingModel } from './connected-data'
import type { ConnectedNativeDatabaseNetwork } from './connected-native-database'
import { ConnectedPreview } from './connected-preview'
import { connectedRuntimeAllocations, connectedZeropsNamespace, connectedZeropsNamespaceTarget } from './connected-runtime-allocation'
import { connectedSource } from './connected-source'
import { ConnectedZeropsCloud } from './connected-zerops-cloud'

export const controlResource = 'https://control.example.test/api/automation/rpc'
const deliveryActions = ['delivery.decide', 'source.pull-request.create', 'source.pull-request.merge', 'deploy.trigger']

type ConnectedBuilder = Awaited<ReturnType<typeof connectedBuilder>>
interface ConnectedPerson {
	principal: Awaited<ReturnType<ConnectedBuilder['auth']['harness']['repositories']['principals']['createUser']>>
	grants: string[]
	session: string
	token: string
}

export interface ConnectedProduct {
	composition: 'local-preview' | 'services-only'
	builder: ConnectedBuilder
	control: ReturnType<typeof createHarness>
	compiler: HostedTrustedCompiler
	provisioningEnv: RevisionProvisioningEnv
	provisioningKey: string
	provisioningOrigin: string
	inspector: { registrationId: string; secret: string }
	controlEnv: Env
	preview: ConnectedPreview
	installDeliveryProvider(value: ControlProvider): void
	source: Awaited<ReturnType<typeof connectedSource>>
	sourceDatabase: SqlDatabase
	sourceSqlite: Database | null
	zeropsCloud: ConnectedZeropsCloud | null
	runtimeAllocations: Awaited<ReturnType<typeof connectedRuntimeAllocations>> | null
	registration: Awaited<ReturnType<typeof deliveryRegistrationIdentity>>
	model: ReturnType<typeof connectedBookingModel>
	enrollRevision(input: HostedPreviewInput): ReturnType<ReturnType<typeof createHttpHostedRevisionProvisioner>['enroll']>
	enrollmentReceipts: unknown[]
	alice: ConnectedPerson
	bob: ConnectedPerson
	reviewer: ConnectedPerson
	reviewRpc: ReturnType<typeof createRpcClient<DeliveryControlRpcContract>>
	controlRequests: { path: string; status: number; body: string }[]
	controlFetch: typeof fetch
	queue: ControlJobMessage[]
	cloudDeploys: ProviderDeployInput[]
	previewRequest(projectId: string, path: string, token: string, input?: object): Promise<Response>
	enrollPreviewUsers(projectId: string): Promise<void>
	deployQueued(): Promise<Awaited<ReturnType<typeof executeDeploy>>[]>
	close(): Promise<void>
}

export async function connectedProduct(
	provider: 'cloudflare' | 'zerops',
	consent: 'delivery' | 'pull-request' = 'delivery',
	composition: 'local-preview' | 'services-only' = 'local-preview',
	options: { sourceDatabase?: SqlDatabase; nativeDatabases?: ConnectedNativeDatabaseNetwork } = {},
): Promise<ConnectedProduct> {
	const model = connectedBookingModel()
	const builder = await connectedBuilder(binding => {
		const actions = consent === 'pull-request' ? ['delivery.decide', 'source.pull-request.create'] : deliveryActions
		const downstream: DownstreamDelegationGrant = {
			app: 'vozka',
			resource: controlResource,
			permissions: actions.map(action => ({ action, scope: { type: 'app', value: binding.application.appId } })),
			targets: actions.map(action => ({ action, target: { appId: binding.application.appId, env: binding.application.environment } })),
		}
		return { issuer: 'https://iam.example.test', downstream: [downstream] }
	})
	const cleanup: (() => Promise<void>)[] = [() => builder.close()]
	async function close() {
		for (const release of cleanup.splice(0).reverse()) await release()
	}
	try {
		const control = createHarness()
		cleanup.push(async () => {
			control.sqlite.close()
		})
		const binding = builder.binding
		const actor = builder.auth.fixture.principal.id
		const appId = binding.application.appId
		if (provider === 'zerops') {
			control.sqlite.query(
				`INSERT INTO github_source_connections_keyed (connection_id, transport_kind, app_id, app_slug, app_html_url, app_owner, app_name,
			app_public, credential_sha256, webhook_url, webhook_secret_ref, installation_id, installation_account_login, installation_selection,
			verified_repositories_json, requested_repositories_json, connected_by, connected_at, verified_at, version, capability)
			VALUES (?, 'keyed-v2', '123', 'connected-source', 'https://github.com/apps/connected-source', 'example', 'Connected source', 0, ?,
			'https://control.example.test/webhooks/github/connected', 'vault:connected-webhook', 42, 'example', 'selected', ?, ?, ?, 1, 1, 1, 'builder-write')`,
			)
				.run(
					binding.repository.connectionId,
					'a'.repeat(64),
					JSON.stringify([`${binding.repository.owner}/${binding.repository.name}`]),
					JSON.stringify([`${binding.repository.owner}/${binding.repository.name}`]),
					actor,
				)
		}
		await control.repositories.registry.createApp({
			id: appId,
			repoUrl: `github.com/${binding.repository.owner}/${binding.repository.name}`,
			githubInstallationId: 42,
			...(provider === 'zerops' ? { githubConnectionId: binding.repository.connectionId } : {}),
			ownerPrincipalId: actor,
		})
		if (provider === 'zerops') {
			await control.repositories.registry.createDeploymentNamespace({
				id: connectedZeropsNamespace.namespaceId,
				env: 'preview',
				provider,
				exclusiveAppId: appId,
				providerTargetJson: JSON.stringify(connectedZeropsNamespaceTarget),
				state: 'ready',
			})
		}
		await control.repositories.registry.upsertAppEnv({
			appId,
			env: 'preview',
			namespaceId: provider === 'zerops' ? connectedZeropsNamespace.namespaceId : null,
			provider,
			providerTargetJson: JSON.stringify({ provider, version: 1, payload: {} }),
			providerArtifactJson: JSON.stringify({
				provider,
				version: 1,
				payload: composition === 'services-only' && provider === 'cloudflare' ? cloudflareArtifactCodec.encode(cloudflareArtifact()) : {},
			}),
		})
		const app = await control.repositories.registry.getApp(appId)
		if (!app) throw new Error('Control registry fixture missing')
		await control.repositories.builderConnections.create(
			{
				version: 1,
				attemptId: binding.sourceBindingId,
				provider,
				app: toAppDto(app),
				environment: { env: 'preview', namespaceId: null, domain: null, publicOrigin: null, triggerRef: null },
			},
			'connected-selection',
			actor,
		)
		const registration = await deliveryRegistrationIdentity(control.repositories, appId, 'preview')
		const commonSource = {
			installationId: 42,
			owner: binding.repository.owner,
			repository: binding.repository.name,
			ref: 'refs/heads/fabrika/template',
			baseRef: 'refs/heads/main',
		}
		const source: DeliverySourceBindingDto = provider === 'cloudflare'
			? { ...commonSource, provider }
			: { ...commonSource, provider, connectionId: binding.repository.connectionId }
		await enrollTrustedHostedDeliveryBinding(control.repositories, { bindingId: binding.id, registration, source })
		const defaults = defaultDeliveryAutomationRules()
		await control.repositories.delivery.setPlatform({
			version: 1,
			revision: 1,
			organization: binding.repository.owner,
			rules: {
				...defaults,
				pullRequest: { enabled: true, approvalRequired: true },
				merge: { enabled: true, approvalRequired: false },
				deployments: { preview: { enabled: true, approvalRequired: false } },
			},
			updatedAt: Math.floor(Date.now() / 1000),
			updatedBy: 'connected-operator',
		}, null)
		const common = {
			mode: 'full',
			publicHost: 'workshop.example.test',
			iamIssuer: builder.auth.fixture.env.ISSUER,
			iamAudience: appId,
			iamRegistrationId: binding.dataRegistrationId,
			credentialRefs: { dataIamKey: 'vault/connected-data', iamRpcKey: 'vault/connected-rpc', cursorKey: 'vault/connected-cursor' },
			operatorPolicy: { owner: 'actor', scopes: null, entityAccess: model.entityAccess },
			routes: [
				...['/create', '/list', '/update', '/delete'].map((path): TrustedDeployment['routes'][number] => ({
					path,
					method: 'POST',
					actionId: model.actionId,
				})),
				{ path: '/health', method: 'GET', actionId: model.healthActionId },
			],
		} satisfies Partial<TrustedDeployment>
		const deployment: TrustedDeployment = provider === 'cloudflare' ? { ...common, provider, iamWorker: 'propustka-worker' } : {
			...common,
			provider,
			trustedProjectId: connectedZeropsNamespace.trustedProjectId,
			executionProjectId: connectedZeropsNamespace.executionProjectId,
			databaseCredentialRef: 'vault/connected-db',
			proxyArtifactBinding: {
				namespaceId: connectedZeropsNamespace.namespaceId,
				projectId: connectedZeropsNamespace.trustedProjectId,
				proxyServiceId: connectedZeropsNamespace.proxyServiceId,
				proxyHostname: 'proxy',
			},
		}
		const sourceSqlite = options.sourceDatabase ? null : new Database(':memory:')
		if (sourceSqlite) cleanup.push(async () => sourceSqlite.close())
		const sourceDatabase = options.sourceDatabase ?? (sourceSqlite ? new SqliteTestDatabase(sourceSqlite) : undefined)
		if (!sourceDatabase) throw new Error('Actual Source database is required')
		const sourcePort = await connectedSource({ database: sourceDatabase, source, registration, sourceBindingId: binding.sourceBindingId })
		cleanup.push(() => sourcePort.close())
		const zeropsCloud = provider === 'zerops' ? new ConnectedZeropsCloud(sourceDatabase, options.nativeDatabases, control.d1) : null
		if (zeropsCloud) cleanup.push(() => zeropsCloud.close())
		const runtimeAllocations = zeropsCloud
			? await connectedRuntimeAllocations({
				control,
				sourceDatabase,
				binding,
				source,
				registration,
				cloud: zeropsCloud,
				proxyBuildCommitSha: sourcePort.github.base,
			})
			: null
		if (runtimeAllocations) cleanup.push(() => runtimeAllocations.close())
		const compiler = new HostedTrustedCompiler({
			store: builder.store,
			organizationId: binding.organizationId,
			registrations: [{ binding, registration, source, deployment, allowedActors: [actor] }],
			...(runtimeAllocations
				? {
					resolveZeropsAllocation: (binding, revision, signal) =>
						runtimeAllocations.allocations.read({
							bindingId: binding.id,
							projectId: revision.projectId,
							revisionId: revision.id,
							revisionDigest: revision.digest,
						}, signal),
					proxyArtifactBindings: runtimeAllocations.allocations,
				}
				: {}),
		})
		const dataKey = 'connected-private-data-authority-key-32-bytes'
		const provisioner = { registrationId: 'connected-preview-provisioner', secret: 'connected-private-provisioning-key-32-bytes' }
		const inspector = { registrationId: 'connected-native-inspector', secret: 'connected-native-private-inspection-key-32-bytes' }
		const publishedSource = { sourceBindingId: binding.sourceBindingId, registrationSha256: registration.sha256 }
		const authoritySources = [{ app: appId, audience: appId }]
		builder.auth.fixture.env.DATA_AUTHORITY_CONFIG = JSON.stringify([{
			registrationId: binding.dataRegistrationId,
			secret: dataKey,
			appId,
			environment: 'preview',
			sources: authoritySources,
			targets: [],
			integrations: [],
			maxDispatchSeconds: 600,
			maxDispatchAttempts: 3,
		}])
		builder.auth.fixture.env.DATA_AUTHORITY_PROVISIONING_CONFIG = JSON.stringify([{
			...provisioner,
			inspectionRegistrationIds: [inspector.registrationId],
			dataRegistrationId: binding.dataRegistrationId,
			publishedSource,
			appId,
			environment: 'preview',
			constraintsDigest: binding.dataConstraintsDigest,
			sources: authoritySources,
			permissions: [{ action: 'booking.manage', scope: null }],
		}])
		builder.auth.fixture.env.DATA_AUTHORITY_INSPECTION_CONFIG = JSON.stringify([{
			...inspector,
			targets: [],
			provisioningRegistrationIds: [provisioner.registrationId],
		}])
		const enrollment = new HttpIamDataAuthorityProvisioningRpc({ origin: builder.auth.iamServer.url.origin })
		const enrollmentReceipts: unknown[] = []
		const provisioningKey = 'connected-private-control-provisioning-key-32-bytes'
		const provisioningEnv: RevisionProvisioningEnv = {
			REPOSITORIES: control.repositories,
			IAM_DATA_PROVISIONING: enrollment,
			DELIVERY_SOURCE_COMPILER: compiler,
			DELIVERY_SOURCE_REVISION_ENROLLMENT: sourcePort.revisionBindings,
			FABRIKA_CONTROL_HOSTED_BINDINGS: JSON.stringify([{ bindingId: binding.id, source, registration }]),
			FABRIKA_CONTROL_REVISION_BINDINGS: JSON.stringify([{
				bindingId: binding.id,
				sourceBindingId: binding.sourceBindingId,
				dataRegistrationId: binding.dataRegistrationId,
				constraintsDigest: binding.dataConstraintsDigest,
				permissions: [{ action: 'booking.manage', scope: null }],
				inspectionReaders: [{ inspectionRegistrationId: inspector.registrationId, source: { app: appId, audience: appId } }],
			}]),
			FABRIKA_CONTROL_REVISION_PROVISIONING_KEY: provisioningKey,
			FABRIKA_IAM_DATA_PROVISIONING_REGISTRATION: provisioner.registrationId,
			FABRIKA_IAM_DATA_PROVISIONING_KEY: provisioner.secret,
		}
		const provisioningServer = Bun.serve({
			hostname: '127.0.0.1',
			port: 0,
			fetch: request => handlePrivateRevisionProvisioning(request, provisioningEnv),
		})
		cleanup.push(async () => {
			await provisioningServer.stop(true)
		})
		const revisionProvisioner = createHttpHostedRevisionProvisioner({
			origin: provisioningServer.url.origin,
			key: provisioningKey,
			fetch: async (request, init) => {
				const response = await fetch(request, init)
				const body: unknown = await response.clone().json()
				if (response.status === 200) {
					const receipt = connectedRevisionReceiptSchema.parse(z.object({ result: z.unknown() }).parse(body).result)
					enrollmentReceipts.push({
						status: response.status,
						revisionId: receipt.iam.revisionId,
						datasetId: receipt.iam.datasetId,
						source: receipt.source.source,
						compiledFilesSha256: receipt.source.compiledFilesSha256,
						targets: receipt.iam.targets.length,
					})
				} else enrollmentReceipts.push({ status: response.status, body })
				return response
			},
		})
		const enrollRevision = (input: HostedPreviewInput) => revisionProvisioner.enroll(input)
		const allocationAdapter = runtimeAllocations
			? createHttpHostedZeropsPreview({
				store: builder.store,
				iam: builder.auth.rpc,
				issuer: builder.auth.fixture.env.ISSUER,
				config: hostedBuilderConfigurationSchema.parse({
					organizationId: binding.organizationId,
					controlApp: 'vozka',
					controlResource,
					registrations: [{ binding, source, registration, deployment, allowedActors: [actor] }],
				}),
				callers: [{ bindingId: binding.id, origin: runtimeAllocations.origin, key: runtimeAllocations.key }],
				provisioner: revisionProvisioner,
			})
			: null
		const preview = composition === 'services-only' ? null : new ConnectedPreview({
			provider,
			iamOrigin: builder.auth.iamServer.url.origin,
			rpcKey: builder.auth.rpcKey,
			dataKey,
			enroll: async input => {
				await enrollRevision(input)
			},
		})
		if (preview) cleanup.push(() => preview.close())
		const queue: ControlJobMessage[] = []
		const cloudDeploys: ProviderDeployInput[] = []
		let deliveryProvider: ControlProvider | null = null
		const localProvider: ControlProvider | null = composition === 'services-only' ? null : {
			id: provider,
			normalizeRegistration: input => input,
			deploy: async input => {
				cloudDeploys.push(input)
				return { state: 'succeeded' }
			},
			deployWithBinding: async input => {
				cloudDeploys.push(input)
				return { state: 'succeeded' }
			},
			resolveSourceWithBinding: async input => ({ commitSha: input.expectedCommitSha ?? sourcePort.github.merged }),
		}
		function cloud() {
			if (localProvider) return localProvider
			if (!deliveryProvider) throw new Error('Default Control provider has not been composed')
			return deliveryProvider
		}
		const background: Promise<unknown>[] = []
		const controlEnv: Env = {
			DB: control.d1,
			REPOSITORIES: control.repositories,
			ASSETS: { fetch: async () => new Response('Control') },
			RUN_LOGS: new MemoryBlobs(),
			DEPLOY_QUEUE: {
				send: async message => {
					queue.push(message)
				},
			},
			WAIT_UNTIL: promise => {
				background.push(promise)
			},
			REPO_EVENTS: new GitHubAppRepoSource({
				appId: '123',
				privateKeyPem: sourcePort.github.privateKeyPem,
				webhookSecret: 'connected-webhook-secret',
				fetch: sourcePort.github.transport,
			}),
			ENVIRONMENT: 'stage',
			IAM: builder.auth.rpc,
			FABRIKA_IAM_ISSUER: builder.auth.fixture.env.ISSUER,
			FABRIKA_CONTROL_DOMAIN: 'https://control.example.test',
			FABRIKA_CONTROL_RESOURCE: controlResource,
			DELIVERY_SOURCE: sourcePort.port,
			DELIVERY_SOURCE_COMPILER: compiler,
		}
		controlEnv.DELIVERY_ACTOR_AUTHORIZER = new RefreshingDeliveryActorAuthorizer({
			env: controlEnv,
			rpc: builder.auth.refreshRpc,
			caller: builder.auth.refreshCaller,
		})
		const controlRequests: { path: string; status: number; body: string }[] = []
		const proxy = new Authorizer({ iam: builder.auth.rpc, issuer: builder.auth.fixture.env.ISSUER, cache: null })
		const gates = {
			rules: [{ kind: 'oauth', path: '/api/automation/rpc', resource: controlResource, scopes: ['builder'] }, ...CONTROL_PROXY_GATES.rules],
		} satisfies ResolvedApp['app']['gates']
		const controlAppConfig: ResolvedApp = {
			app: {
				id: 'vozka',
				hosts: ['control.example.test'],
				upstream: 'control',
				scheme: 'http',
				gates,
				oauthResources: [{
					resource: controlResource,
					resourceMetadata: 'https://control.example.test/.well-known/oauth-protected-resource/api/automation/rpc',
					authorizationServers: [builder.auth.fixture.env.ISSUER],
					scopesSupported: ['builder'],
				}],
			},
			gates: compileGates(gates),
		}
		const controlServer = Bun.serve({
			hostname: '127.0.0.1',
			port: 0,
			fetch: async request => {
				const publicRequest = new Request(`https://control.example.test${new URL(request.url).pathname}`, request)
				const decision = await proxy.authorize(controlAppConfig, {
					url: new URL(publicRequest.url),
					method: publicRequest.method,
					headers: publicRequest.headers,
					requestId: uuidv7(),
				})
				if (decision.outcome === 'deny' || decision.outcome === 'login') {
					return Response.json({ error: { type: 'auth', message: decision.reason } }, { status: decision.status })
				}
				if (decision.outcome === 'handoff') return new Response(null, { status: 401 })
				const headers = new Headers(publicRequest.headers)
				headers.delete(PROXY_TOKEN_HEADER)
				if (decision.token) headers.set(PROXY_TOKEN_HEADER, decision.token)
				const trustedRequest = new Request(publicRequest, { headers })
				const response = await controlApp.fetch(trustedRequest, { env: controlEnv, provider: cloud(), sourceConnection: sourcePort.port }, {
					waitUntil: promise => {
						background.push(promise)
					},
				})
				controlRequests.push({ path: new URL(request.url).pathname, status: response.status, body: await response.clone().text() })
				return response
			},
		})
		cleanup.push(async () => {
			await controlServer.stop(true)
			await Promise.all(background)
		})
		const controlFetch = fetchImplementation(async (input, init) => {
			const request = new Request(input, init)
			const url = new URL(request.url)
			if (url.origin !== 'https://control.example.test') throw new Error('Noncanonical public Control origin')
			return fetch(new Request(`${controlServer.url.origin}${url.pathname}`, request))
		})
		const verifier = new TokenVerifier(builder.auth.rpc, builder.auth.fixture.env.ISSUER, { kind: 'resource', app: 'vozka', resource: controlResource })
		if (preview) {
			builder.attachLifecycle(store =>
				new HostedBuilderLifecycle({
					store,
					compiler,
					preview,
					...(allocationAdapter
						? { zeropsAllocation: allocationAdapter.zeropsAllocation }
						: {}),
					delivery: new HostedControlConnector({
						store,
						bindings: [binding],
						sourceApp: BUILDER_APP_ID,
						controlApp: 'vozka',
						controlResource,
						delegation: createIamDelegationRpc(builder.auth.fixture.env),
						verifier,
						fetch: controlFetch,
					}),
				})
			)
		}
		async function person(name: string, app: string, actions: string[]) {
			const principal = await builder.auth.harness.repositories.principals.createUser(uuidv7(), `${name}@example.test`)
			const grants: string[] = []
			for (const action of actions) {
				const grant = await builder.auth.harness.repositories.grants.createGrant({
					principalId: principal.id,
					app,
					permissions: [action],
					...(app === 'vozka' ? { scopeType: 'app', scopeValue: appId } : {}),
				})
				grants.push(grant.id)
			}
			const session = await builder.auth.harness.signSession(principal.id, {
				authenticationMethod: 'password',
				idpSub: null,
				email: `${name}@example.test`,
			})
			return { principal, grants, session, token: await builder.auth.sessionToken(app, session) }
		}
		const alice = await person('alice', appId, ['booking.manage'])
		const bob = await person('bob', appId, ['booking.manage'])
		const reviewer = await person('reviewer', 'vozka', ['delivery.approve'])
		const reviewRpc = createRpcClient<DeliveryControlRpcContract>({
			baseUrl: 'https://control.example.test/api/rpc',
			fetch: (input, init) =>
				controlFetch(input, {
					...init,
					headers: { cookie: `__Host-px_session=${reviewer.session}`, origin: 'https://control.example.test', 'content-type': 'application/json' },
				}),
		})
		const runtimeConfig: ResolvedApp = {
			app: { id: appId, hosts: ['workshop.example.test'], upstream: 'runtime', scheme: 'http', gates: runtimeGates },
			gates: compileGates(runtimeGates),
		}
		const previewServer = Bun.serve({
			hostname: '127.0.0.1',
			port: 0,
			fetch: async request => {
				const publicRequest = new Request(`https://workshop.example.test${new URL(request.url).pathname}`, request)
				const decision = await proxy.authorize(runtimeConfig, {
					url: new URL(publicRequest.url),
					method: request.method,
					headers: request.headers,
					requestId: uuidv7(),
				})
				if (decision.outcome === 'deny' || decision.outcome === 'login') return Response.json({ code: decision.reason }, { status: decision.status })
				if (decision.outcome === 'handoff') return new Response(null, { status: 401 })
				const headers = new Headers(publicRequest.headers)
				headers.delete(PROXY_TOKEN_HEADER)
				if (decision.token) headers.set(PROXY_TOKEN_HEADER, decision.token)
				if (composition === 'services-only') return builder.handleTrustedRequest(new Request(publicRequest, { headers }))
				return createBuilderHandler({
					service: builder.service,
					builderIam: builder.auth.builderIam,
					mcpIam: builder.auth.mcpIam,
					runtimeIam: createIam({ IAM: builder.auth.rpc, FABRIKA_IAM_ISSUER: builder.auth.fixture.env.ISSUER }, { appId }),
					previewOrigins: ['https://workshop.example.test'],
					assets: { fetch: async () => new Response('Asset') },
				})(new Request(publicRequest, { headers }))
			},
		})
		cleanup.push(async () => {
			await previewServer.stop(true)
		})
		return {
			composition,
			builder,
			control,
			compiler,
			provisioningEnv,
			provisioningKey,
			provisioningOrigin: provisioningServer.url.origin,
			inspector,
			controlEnv,
			get preview() {
				if (!preview) throw new Error('Services-only fixture does not compose a local preview')
				return preview
			},
			installDeliveryProvider(value: ControlProvider) {
				if (composition !== 'services-only' || value.id !== provider) throw new Error('Default Control provider identity changed')
				const boundDeploy = value.deployWithBinding
				deliveryProvider = {
					...value,
					deploy: async input => {
						cloudDeploys.push(input)
						return value.deploy(input)
					},
					...(boundDeploy === undefined ? {} : {
						deployWithBinding: async input => {
							cloudDeploys.push(input)
							return boundDeploy.call(value, input)
						},
					}),
				}
			},
			source: sourcePort,
			sourceDatabase,
			sourceSqlite,
			zeropsCloud,
			runtimeAllocations,
			registration,
			model,
			enrollRevision,
			enrollmentReceipts,
			alice,
			bob,
			reviewer,
			reviewRpc,
			controlRequests,
			controlFetch,
			queue,
			cloudDeploys,
			async previewRequest(projectId: string, path: string, token: string, input: object = { title: null, rowId: null, version: null }) {
				return fetch(`${previewServer.url.origin}/p/${projectId}${path}`, {
					method: 'POST',
					headers: {
						origin: 'https://workshop.example.test',
						'content-type': 'application/json',
						authorization: `Bearer ${token}`,
					},
					body: JSON.stringify(input),
				})
			},
			async enrollPreviewUsers(projectId: string) {
				for (const user of [alice, bob]) {
					await builder.auth.harness.repositories.grants.createGrant({
						principalId: user.principal.id,
						app: appId,
						permissions: ['runtime.read'],
						scopeType: 'project',
						scopeValue: projectId,
					})
				}
				alice.token = await builder.auth.sessionToken(appId, alice.session)
				bob.token = await builder.auth.sessionToken(appId, bob.session)
			},
			async deployQueued() {
				const results = []
				for (const message of queue.splice(0)) {
					if (message.kind === 'namespace') throw new Error('Unexpected namespace job')
					results.push(await executeDeploy(await buildRunDeps(controlEnv, cloud()), message))
				}
				return results
			},
			close,
		}
	} catch (error) {
		await close()
		throw error
	}
}

export const connectedOperationSchema = z.object({ id: z.string().uuid(), status: z.string(), revisionId: z.string().uuid(), result: z.unknown() })
