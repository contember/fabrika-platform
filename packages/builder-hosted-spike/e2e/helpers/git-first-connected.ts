import { HttpIamDelegationRpc, TokenVerifier } from '@fabrika/auth'
import { type DownstreamDelegationGrant, PROXY_TOKEN_HEADER, uuidv7 } from '@fabrika/auth-core'
import { SqlDeployLocks } from '@fabrika/platform'
import { Database } from 'bun:sqlite'
import { generateKeyPairSync } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { z } from 'zod'
import { createHarness } from '../../../control/src/__tests__/helpers/harness'
import { toAppDto } from '../../../control/src/api/registry/apps'
import { controlApp } from '../../../control/src/app'
import { createControlRepositories } from '../../../control/src/db'
import { RefreshingDeliveryActorAuthorizer } from '../../../control/src/delivery-actor-authorizer'
import { deliveryRegistrationIdentity } from '../../../control/src/delivery-registration'
import type { Env } from '../../../control/src/env'
import { HttpZeropsSourceClient } from '../../../control/src/node/source-client'
import { GitHubAppRepoSource } from '../../../control/src/repo-source'
import { type ControlJobMessage, executeDeploy } from '../../../control/src/run-lifecycle'
import { gitWorkspaceRunAuthorizer } from '../../../control/src/services'
import { unavailableSourceConnection } from '../../../control/src/source-connection-port'
import { deploy } from '../../../engine/src/index'
import { GitHubAppClient } from '../../../github-app/src/index'
import { createZeropsControlProvider, zeropsStoredTargetCodec } from '../../../provider-zerops/src/control'
import { compileFabrikaManifest, createZeropsArtifactSourceDescriptor, zeropsArtifactCodec } from '../../../provider-zerops/src/manifest'
import { zeropsNamespaceTargetCodec } from '../../../provider-zerops/src/namespace'
import {
	buildZeropsSourceCredentialBundleV2,
	serializeZeropsSourceCredentialBundleV2,
	sha256ZeropsSourceCredentialBundleV2,
	zeropsSourceCredentialEnvV2,
} from '../../../provider-zerops/src/source'
import { Authorizer, compileGates, type ResolvedApp } from '../../../proxy-core/src/index'
import { GitHubConnection, mintSourceBuilderRepositoryClient, mintSourceReadRepositoryClient } from '../../../source-zerops/src/github-connection'
import { GitHubMetadataClient } from '../../../source-zerops/src/github-metadata'
import { createSourceBindingResolver, type SourceBuilderBinding } from '../../../source-zerops/src/mutation-config'
import { SqlSourceMutationStore } from '../../../source-zerops/src/mutation-store'
import { TarballRepositorySource } from '../../../source-zerops/src/repository'
import { ZeropsSourceService } from '../../../source-zerops/src/service'
import { HttpGitWorkspaceSourceClient } from '../../../source-zerops/src/workspace-client'
import { SourceGitWorkspaces } from '../../../source-zerops/src/workspace-kernel'
import { GitDelegation } from '../../src/git-first/delegation'
import { createGitBuilderHandler } from '../../src/git-first/handler'
import { GitBuilderService } from '../../src/git-first/service'
import { MemoryBlobs, SqliteTestDatabase } from '../../src/persistence/test-harness'
import { BUILDER_APP_ID } from '../../src/schema'
import { connectedAuth } from '../connected-auth'
import { gitFirstGitHub } from './git-first-github'
import { gitFirstZerops } from './git-first-zerops'

export const recipe =
	'zerops:\n  - setup: app\n    build:\n      base: bun@1.3\n      buildCommands: bun build src/app.ts --outdir dist\n      deployFiles: dist\n    run:\n      base: bun@1.3\n      start: bun dist/app.js\n'
const toolResult = z.object({
	result: z.object({
		isError: z.boolean().optional(),
		content: z.array(z.object({ type: z.string(), text: z.string() })),
		structuredContent: z.unknown().optional(),
	}),
})

export async function gitFirstConnected() {
	const origin = 'https://git-builder.example.test', resource = 'https://control.example.test/api/automation/rpc'
	const binding = { id: uuidv7(), label: 'Application', appId: 'app', env: 'preview' }
	const actions = ['source.workspace.read', 'source.workspace.write', 'source.pull-request.create', 'deploy.trigger', 'deploy.read']
	const downstream: DownstreamDelegationGrant = {
		app: 'vozka',
		resource,
		permissions: actions.map(action => ({ action, scope: { type: 'app', value: binding.appId } })),
		targets: actions.map(action => ({ action, target: { appId: binding.appId, env: binding.env } })),
	}
	const auth = await connectedAuth(
		`${origin}/mcp`,
		['project.read', 'project.create', 'project.write', 'project.deploy', 'project.pull-request.create'].map(action => ({
			action,
			scope: { type: 'binding', value: binding.id },
		})),
		{ issuer: 'https://iam.example.test', downstream: [downstream] },
	)
	const cleanup: (() => Promise<void>)[] = [() => auth.close()]
	const close = async () => {
		for (const release of cleanup.splice(0).reverse()) await release()
	}
	try {
		const control = createHarness(), sourceSqlite = new Database(':memory:'), builderSqlite = new Database(':memory:')
		cleanup.push(async () => {
			control.sqlite.close()
			sourceSqlite.close()
			builderSqlite.close()
		})
		builderSqlite.exec(readFileSync(`${import.meta.dir}/../../src/git-first/migrations/0001_delegations.sql`, 'utf8'))
		const sourceDb = new SqliteTestDatabase(sourceSqlite), builderDb = new SqliteTestDatabase(builderSqlite)
		await new SqlSourceMutationStore(sourceDb).initialize()
		const github = gitFirstGitHub(recipe), cloud = gitFirstZerops()
		const privateKeyPem = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } }).privateKey
		const bundle = serializeZeropsSourceCredentialBundleV2(
			buildZeropsSourceCredentialBundleV2({ connectionId: 'connection', githubAppId: '123', privateKeyPem, capability: 'builder-write' }),
		)
		const credentialSha256 = await sha256ZeropsSourceCredentialBundleV2(bundle)
		const connection = await GitHubConnection.create({
			credentialSlotsV2: [{ name: await zeropsSourceCredentialEnvV2('connection'), credentialBundle: bundle }],
			createClient: input => GitHubAppClient.create({ ...input, fetch: github.transport }),
		})
		control.sqlite.query(
			`INSERT INTO github_source_connections_keyed (connection_id, transport_kind, app_id, app_slug, app_html_url, app_owner, app_name, app_public, credential_sha256, webhook_url, webhook_secret_ref, installation_id, installation_account_login, installation_selection, verified_repositories_json, requested_repositories_json, connected_by, connected_at, verified_at, version, capability)
			VALUES ('connection', 'keyed-v2', '123', 'workspace', 'https://github.com/apps/workspace', 'example', 'Workspace', 0, ?, 'https://control.example.test/webhooks/github', 'vault:webhook', 42, 'example', 'selected', '["example/app"]', '[]', ?, 1, 1, 1, 'builder-write')`,
		).run(credentialSha256, auth.fixture.principal.id)
		await control.repositories.registry.createApp({
			id: binding.appId,
			repoUrl: 'github.com/example/app',
			githubConnectionId: 'connection',
			githubInstallationId: 42,
			ownerPrincipalId: auth.fixture.principal.id,
		})
		const namespaceTarget = {
			provider: 'zerops',
			version: zeropsNamespaceTargetCodec.version,
			payload: zeropsNamespaceTargetCodec.encode({
				projectId: 'project-1',
				proxyServiceId: 'proxy-1',
				proxyBuildFromGit: 'https://github.com/example/proxy',
				ready: true,
			}),
		}
		await control.repositories.registry.createDeploymentNamespace({
			id: 'workspace-ns',
			env: binding.env,
			provider: 'zerops',
			exclusiveAppId: binding.appId,
			providerTargetJson: JSON.stringify(namespaceTarget),
			state: 'ready',
		})
		const descriptor = await createZeropsArtifactSourceDescriptor(recipe)
		const manifest = compileFabrikaManifest(
			{ id: binding.appId, target: { platform: 'zerops', services: () => [{ hostname: 'app', type: 'alpine/bun@1.3', enableSubdomainAccess: false }] } },
			binding.env,
			descriptor,
		)
		await control.repositories.registry.upsertAppEnv({
			appId: binding.appId,
			env: binding.env,
			namespaceId: 'workspace-ns',
			publicOrigin: 'https://preview.example.test',
			provider: 'zerops',
			providerTargetJson: JSON.stringify({
				provider: 'zerops',
				version: zeropsStoredTargetCodec.version,
				payload: zeropsStoredTargetCodec.encode({ serviceId: 'service-1' }),
			}),
			providerArtifactJson: JSON.stringify({ provider: 'zerops', version: zeropsArtifactCodec.version, payload: zeropsArtifactCodec.encode(manifest) }),
		})
		const app = await control.repositories.registry.getApp(binding.appId)
		await control.repositories.registry.createNamespaceResourceClaim({
			namespaceId: 'workspace-ns',
			resourceKey: 'service:proxy',
			ownerAppId: null,
			ownerEnv: null,
		})
		await control.repositories.registry.createNamespaceResourceClaim({
			namespaceId: 'workspace-ns',
			resourceKey: 'service:app',
			ownerAppId: binding.appId,
			ownerEnv: binding.env,
		})
		if (!app) throw new Error('Application missing')
		await control.repositories.builderConnections.create(
			{
				version: 1,
				attemptId: binding.id,
				provider: 'zerops',
				app: toAppDto(app),
				environment: { env: binding.env, namespaceId: 'workspace-ns', domain: null, publicOrigin: 'https://preview.example.test', triggerRef: null },
			},
			'selection',
			auth.fixture.principal.id,
		)
		const registration = await deliveryRegistrationIdentity(control.repositories, binding.appId, binding.env)
		const sourceBinding: SourceBuilderBinding = {
			appId: binding.appId,
			env: binding.env,
			registrationSha256: registration.sha256,
			connectionId: 'connection',
			githubAppId: '123',
			credentialSha256,
			installationId: 42,
			repositoryId: 100,
			owner: 'example',
			repository: 'app',
			ref: 'refs/heads/approved',
			baseRef: 'refs/heads/main',
			allowedPaths: ['zerops.yaml'],
			workspaceWritableDirectories: ['src', 'migrations'],
			requiredChecks: [],
		}
		const sourceRoot = () =>
			new ZeropsSourceService({
				rpcKey: 'source-private-test-key-32-bytes-long',
				github: connection,
				repository: new TarballRepositorySource({
					github: connection,
					metadata: new GitHubMetadataClient({ fetch: github.transport }),
					downloadFetch: github.transport,
				}),
				uploadFetch: (input, init) => cloud.transport(input, init),
				gitWorkspaces: new SourceGitWorkspaces({
					store: new SqlSourceMutationStore(sourceDb),
					bindingResolver: createSourceBindingResolver({ provider: 'zerops', bindings: [sourceBinding] }),
					repositoryClient: (b, signal) => mintSourceBuilderRepositoryClient(connection, b, signal),
					readRepositoryClient: (b, signal) => mintSourceReadRepositoryClient(connection, b, signal),
				}),
			})
		let source = sourceRoot()
		const sourceServer = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: request => source.fetch(request) })
		cleanup.push(async () => {
			await sourceServer.stop(true)
		})
		const sourcePort = {
			...unavailableSourceConnection('zerops'),
			gitWorkspaces: new HttpGitWorkspaceSourceClient({ baseUrl: sourceServer.url.origin, rpcKey: 'source-private-test-key-32-bytes-long' }),
		}
		const provider = createZeropsControlProvider({
			accessToken: 'external-zerops-test-token',
			api: cloud.api,
			source: new HttpZeropsSourceClient({ origin: sourceServer.url.origin, rpcKey: 'source-private-test-key-32-bytes-long' }),
			namespaces: { clientId: 'client-1', proxyBuildFromGit: 'https://github.com/example/proxy', iamUrl: 'http://iam', iamKey: 'test-private-iam-key' },
			sleep: async () => {},
			execute: async (provider, run) => ({ state: (await deploy(provider, run)).status === 'succeeded' ? 'succeeded' : 'failed' }),
		})
		const queue: ControlJobMessage[] = [], background: Promise<unknown>[] = []
		const env: Env = {
			DB: control.d1,
			REPOSITORIES: control.repositories,
			ASSETS: { fetch: async () => new Response(null, { status: 404 }) },
			RUN_LOGS: new MemoryBlobs(),
			DEPLOY_QUEUE: {
				send: async job => {
					queue.push(job)
				},
			},
			WAIT_UNTIL: work => {
				background.push(work)
			},
			REPO_EVENTS: new GitHubAppRepoSource({ appId: '123', privateKeyPem, webhookSecret: 'test-webhook', fetch: github.transport }),
			ENVIRONMENT: 'stage',
			IAM: auth.rpc,
			FABRIKA_IAM_ISSUER: auth.fixture.env.ISSUER,
			FABRIKA_CONTROL_DOMAIN: 'https://control.example.test',
			FABRIKA_CONTROL_RESOURCE: resource,
			FABRIKA_CONTROL_GIT_WORKSPACE_NAMESPACES: '["workspace-ns"]',
			DELIVERY_SOURCE: sourcePort,
		}
		env.DELIVERY_ACTOR_AUTHORIZER = new RefreshingDeliveryActorAuthorizer({ env, rpc: auth.refreshRpc, caller: auth.refreshCaller })
		const proxy = new Authorizer({ iam: auth.rpc, issuer: auth.fixture.env.ISSUER, cache: null })
		const gates: ResolvedApp['app']['gates'] = { rules: [{ kind: 'oauth', path: '/api/automation/rpc', resource, scopes: ['builder'] }] }
		const resolved: ResolvedApp = {
			app: {
				id: 'vozka',
				hosts: ['control.example.test'],
				upstream: 'control',
				scheme: 'http',
				gates,
				oauthResources: [{
					resource,
					resourceMetadata: 'https://control.example.test/.well-known/oauth-protected-resource/api/automation/rpc',
					authorizationServers: [auth.fixture.env.ISSUER],
					scopesSupported: ['builder'],
				}],
			},
			gates: compileGates(gates),
		}
		const controlRequests: { method: string; status: number; body: string }[] = []
		const controlFetch = async (url: string | URL | Request, init?: RequestInit) => {
			const request = new Request(url, init), input = z.object({ method: z.string() }).parse(await request.clone().json())
			const decision = await proxy.authorize(resolved, {
				url: new URL(request.url),
				method: request.method,
				headers: request.headers,
				requestId: uuidv7(),
			})
			if (decision.outcome !== 'allow') return Response.json({ error: { type: 'auth', message: 'Delegation denied' } }, { status: 401 })
			const headers = new Headers(request.headers)
			headers.delete(PROXY_TOKEN_HEADER)
			if (decision.token) headers.set(PROXY_TOKEN_HEADER, decision.token)
			const response = await controlApp.fetch(new Request(request, { headers }), { env, provider, sourceConnection: sourcePort }, {
				waitUntil: work => {
					background.push(work)
				},
			})
			controlRequests.push({ method: input.method, status: response.status, body: await response.clone().text() })
			return response
		}
		const delegation = () =>
			new GitDelegation({
				db: builderDb,
				sourceApp: BUILDER_APP_ID,
				controlApp: 'vozka',
				resource,
				delegation: new HttpIamDelegationRpc({ origin: auth.iamServer.url.origin, delegationKey: auth.delegationKey }),
				verifier: new TokenVerifier(auth.rpc, auth.fixture.env.ISSUER, { kind: 'resource', app: 'vozka', resource }),
				fetch: controlFetch,
			})
		const builderRoot = () =>
			createGitBuilderHandler({
				origin,
				issuer: auth.fixture.env.ISSUER,
				service: new GitBuilderService([binding], delegation()),
				mcpIam: auth.mcpIam,
				browserIam: auth.builderIam,
			})
		let handler = builderRoot(), sequence = 0
		const issued = await auth.approve()
		async function call(name: string, args: object, token = issued.access_token) {
			const response = await auth.proxy(
				new Request(`${origin}/mcp`, {
					method: 'POST',
					headers: {
						origin,
						authorization: `Bearer ${token}`,
						'content-type': 'application/json',
						accept: 'application/json, text/event-stream',
						'mcp-protocol-version': '2026-07-28',
						'Mcp-Method': 'tools/call',
						'Mcp-Name': name,
					},
					body: JSON.stringify({
						jsonrpc: '2.0',
						id: ++sequence,
						method: 'tools/call',
						params: {
							name,
							arguments: args,
							_meta: {
								'io.modelcontextprotocol/protocolVersion': '2026-07-28',
								'io.modelcontextprotocol/clientInfo': { name: 'connected', version: '1' },
								'io.modelcontextprotocol/clientCapabilities': {},
							},
						},
					}),
				}),
				handler,
			)
			return toolResult.parse(await response.json()).result
		}
		cleanup.push(async () => {
			await Promise.all(background)
		})
		const locks = new SqlDeployLocks(control.d1)
		return {
			binding,
			auth,
			github,
			cloud,
			control,
			sourceDb,
			builderDb,
			call,
			controlRequests,
			queue,
			close,
			foreignToken: async () => {
				const principal = await auth.harness.repositories.principals.createUser(uuidv7(), 'foreign@example.test')
				for (const action of ['project.read', 'project.create', 'project.write', 'project.deploy', 'project.pull-request.create']) {
					await auth.harness.repositories.grants.createGrant({
						principalId: principal.id,
						app: BUILDER_APP_ID,
						permissions: [action],
						scopeType: 'binding',
						scopeValue: binding.id,
					})
				}
				for (const action of actions) {
					await auth.harness.repositories.grants.createGrant({
						principalId: principal.id,
						app: 'vozka',
						permissions: [action],
						scopeType: 'app',
						scopeValue: binding.appId,
					})
				}
				const session = await auth.harness.signSession(principal.id, { authenticationMethod: 'password', idpSub: null, email: 'foreign@example.test' })
				return (await auth.approve(session)).access_token
			},
			restart: () => {
				source = sourceRoot()
				handler = builderRoot()
				env.REPOSITORIES = createControlRepositories(control.d1)
			},
			deployQueued: async () => {
				const results = []
				for (const job of queue.splice(0)) {
					if (job.kind !== undefined) throw new Error('Unexpected namespace provisioning')
					results.push(
						await executeDeploy({
							repositories: env.REPOSITORIES,
							provider,
							authorizeWorkspace: gitWorkspaceRunAuthorizer(env),
							secrets: {
								resolveSecret: async () => {
									throw new Error('No application secrets in this fixture')
								},
							},
							lock: {
								acquire: (key, holder) => locks.acquire(key, holder, 60),
								renew: (key, holder) => locks.renew(key, holder, 60),
								release: (key, holder) => locks.release(key, holder),
							},
							logs: env.RUN_LOGS,
							iamIssuer: auth.fixture.env.ISSUER,
						}, job),
					)
				}
				return results
			},
		}
	} catch (error) {
		await close()
		throw error
	}
}
