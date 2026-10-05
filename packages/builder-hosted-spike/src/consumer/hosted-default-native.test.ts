import { HttpIamDataAuthorityRpc } from '@fabrika/auth'
import { PROXY_TOKEN_HEADER, uuidv7 } from '@fabrika/auth-core'
import { dataResultSchema } from '@fabrika/data-contract'
import { RUNTIME_PROBE_ROUTER_CUSTODY_SQL, RUNTIME_ROLLOUT_CUSTODY_SQL } from '@fabrika/provider-cloudflare/runtime-rollout-native/root'
import { Database } from 'bun:sqlite'
import { expect, spyOn, test } from 'bun:test'
import { z } from 'zod'
import { READ_ONLY_DELIVERY_COMPILATION } from '../../../control/src/delivery-compilation'
import { HttpDeliverySourceCompiler } from '../../../control/src/node/delivery-compiler'
import { cloudflareControlProvider } from '../../../control/src/platform-cf'
import { resolvePublishedDeployment } from '../../../control/src/published-deployment'
import { authenticatePublishedDeploymentCaller, parsePublishedDeploymentCallers } from '../../../control/src/published-deployment-transport'
import { enrollPrivateControlRevision } from '../../../control/src/revision-provisioning-transport'
import { createIamDataAuthorityInspectionRpc } from '../../../iam/src/data-authority-provisioning'
import { createIamDelegationRpc } from '../../../iam/src/delegation'
import { hashToken } from '../../../iam/src/secret'
import { WorkerArtifactController } from '../../../provider-execution-cloudflare/src/artifact-controller'
import { ExecutionController } from '../../../provider-execution-cloudflare/src/controller'
import { assertExecutionKey } from '../../../provider-execution-cloudflare/src/protocol'
import { encodeProxyManifestJson } from '../../../proxy-contract/src/index'
import { connectedProjectSchema } from '../../e2e/connected-builder'
import { connectedDefaultDelivery, connectedDefaultExpiredDelivery } from '../../e2e/connected-default-delivery'
import { ConnectedNativeCloud } from '../../e2e/connected-native-cloud'
import { connectedDocker, ConnectedNativeContainer, ConnectedNativeId, ConnectedNativeStorage } from '../../e2e/connected-native-platform'
import { connectedOperationSchema, connectedProduct, controlResource } from '../../e2e/connected-product'
import { type CloudflareBuilderBindings, createCloudflareBuilder } from '../cloudflare'
import { RECIPE_DIGEST, sha256 } from '../persistence/contracts'
import { SqliteTestDatabase } from '../persistence/test-harness'
import { TRUSTED_COMPILER_PATH } from '../trusted-compiler-http'
import { cloudflareBuilderBlobStore } from './cloudflare-ports'
import { nativeBuilderHarness, NativeSqlite } from './cloudflare-test-harness'
import { publicJobSchema, testPlan } from './test-harness'

const { CloudflareExecutionWorker } = await import('../../../provider-execution-cloudflare/src/worker')
const { NativeRuntimeProxySelection, NativeRuntimeProbeRouting } = await import('../../../provider-cloudflare/src/runtime-rollout-native-worker')
const externalFetch = globalThis.fetch
const environment = z.object({ FABRIKA_TEST_CLOUDFLARE_BROKER_IMAGE: z.string().regex(/^sha256:[a-f0-9]{64}$/) }).parse(process.env)

class ConnectedD1 extends NativeSqlite {
	async exec(sql: string) {
		this.sqlite.exec(sql)
		return { count: 1, duration: 0 }
	}
	withSession() {
		return {
			prepare: (sql: string) => this.prepare(sql),
			batch: <T = unknown>(statements: Parameters<NativeSqlite['batch']>[0]) => this.batch<T>(statements),
			getBookmark: () => null,
		}
	}
	async dump(): Promise<ArrayBuffer> {
		return new Uint8Array(this.sqlite.serialize()).buffer
	}
}

const cases: readonly { consent: 'delivery' | 'pull-request'; expired: boolean }[] = [
	{ consent: 'delivery', expired: false },
	{ consent: 'pull-request', expired: false },
	{ consent: 'pull-request', expired: true },
]
for (const { consent, expired } of cases) {
	test(
		`native default root ${consent} consent${expired ? ' after expiry' : ''} executes actual CHECK/build/provisioning/rollout and immutable delivery`,
		async () => {
			const h = await connectedProduct('cloudflare', consent, 'services-only')
			const native = await nativeBuilderHarness()
			const rolloutSqlite = new Database(':memory:')
			const rollout = new ConnectedD1(rolloutSqlite)
			const databases: Database[] = []
			const containers: ConnectedNativeContainer[] = []
			let restoreFetch = () => {}
			let cloud: ConnectedNativeCloud | undefined
			try {
				rolloutSqlite.exec(RUNTIME_ROLLOUT_CUSTODY_SQL)
				rolloutSqlite.exec(RUNTIME_PROBE_ROUTER_CUSTODY_SQL)
				native.builderSqlite.exec(await Bun.file(`${import.meta.dir}/../persistence/migrations/0004_hosted_lifecycle.sql`).text())
				const b = h.builder
				const seed = connectedProjectSchema.parse(
					(await b.call('create_project', {
						bindingId: b.binding.id,
						name: 'Native default operator seed',
						brief: 'Read the fixed operator registration.',
						definition: h.model.definition,
						plan: testPlan,
						idempotencyKey: 'default-native-seed',
					})).structuredContent,
				)
				const registered = await h.compiler.registration(seed.project.id)
				const { projectId: _projectId, ...compilerRegistration } = registered
				const binding = {
					...b.binding,
					executionTarget: {
						provider: 'cloudflare-execution',
						version: 1,
						payload: { operatorPresetReference: native.env.FABRIKA_BUILDER_OPERATOR_PRESET_REFERENCE },
					},
				}
				const hosted = {
					organizationId: binding.organizationId,
					controlApp: 'vozka',
					controlResource,
					registrations: [{ ...compilerRegistration, binding }],
				}
				const accountId = 'a'.repeat(32), proxyName = `${binding.application.appId}-proxy`, routerName = 'connected-private-probe'
				const scope = `${accountId}/${binding.application.appId}/${binding.application.environment}`
				const initialVersion = uuidv7()
				const rolloutKey = 'connected-native-private-rollout-key-32-bytes'
				const probeKey = 'connected-native-private-candidate-key-32-bytes'
				const compilerKey = 'connected-native-private-compiler-key-32-bytes'
				const publishedKey = 'connected-native-private-published-key-32-bytes'
				const sourceKey = 'px_connected-native-probe-source-key-32-bytes'
				await b.auth.harness.repositories.credentials.createCredential({
					tokenHash: await hashToken(sourceKey),
					principalId: h.alice.principal.id,
					app: binding.application.appId,
					issuedBy: b.auth.fixture.principal.id,
					grants: [],
				})
				const inspection = createIamDataAuthorityInspectionRpc(b.auth.fixture.env)
				cloud = new ConnectedNativeCloud(() => {
					const sqlite = new Database(':memory:')
					sqlite.exec('PRAGMA foreign_keys = ON')
					databases.push(sqlite)
					const database = new SqliteTestDatabase(sqlite)
					return {
						database,
						async query(sql, params) {
							if (params.length === 0) {
								sqlite.exec(sql)
								return { success: true, results: [], meta: { changes: 0 } }
							}
							return { success: true, ...await database.prepare(sql).bind(...params).all() }
						},
					}
				}, {
					'propustka-worker:default': b.auth.rpc,
					'propustka-worker:IamDataAuthority': new HttpIamDataAuthorityRpc({ origin: b.auth.iamServer.url.origin }),
					'propustka-worker:IamDataAuthorityInspection': inspection,
				})
				const backend = cloud
				const routedFetch = spyOn(globalThis, 'fetch').mockImplementation(
					Object.assign((input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
						const url = new URL(input instanceof Request ? input.url : input.toString())
						if (input === b.auth.fixture.clientId) return Promise.resolve(Response.json(b.auth.fixture.metadata))
						if (url.origin === 'https://api.cloudflare.com') return backend.transport(url.href, init ?? {})
						if (url.hostname !== '127.0.0.1' && url.hostname !== 'localhost') throw new Error('Acceptance tests prohibit external HTTP requests')
						return externalFetch(input, init)
					}, { preconnect: externalFetch.preconnect }),
				)
				restoreFetch = () => routedFetch.mockRestore()
				const image = z.string().regex(/^sha256:[a-f0-9]{64}$/).parse(
					await connectedDocker([
						'image',
						'inspect',
						environment.FABRIKA_TEST_CLOUDFLARE_BROKER_IMAGE,
						'--format',
						'{{.Id}}',
					]),
				)
				const pins = (await connectedDocker([
					'run',
					'--rm',
					'--pull=never',
					'--network=none',
					'--entrypoint',
					'/bin/sh',
					image,
					'-c',
					'sha256sum /broker/main.js; cat /broker/catalog/catalog.sha256',
				])).split('\n')
				const brokerSourceDigest = z.string().regex(/^[a-f0-9]{64}$/).parse(pins[0]?.split(' ')[0])
				const catalogDigest = z.string().regex(/^[a-f0-9]{64}$/).parse(pins[1])
				const proxySource = z.string().parse(
					JSON.parse(
						await connectedDocker([
							'run',
							'--rm',
							'--pull=never',
							'--network=none',
							'--entrypoint',
							'bun',
							image,
							'-e',
							"await Bun.write('/worker-build/proxy.js', await Bun.file('/broker/catalog/proxy.js').text()); const built = await Bun.build({entrypoints:['/worker-build/proxy.js'],target:'browser',external:['cloudflare:workers']}); if (!built.success) throw new Error('Operator proxy build failed'); console.log(JSON.stringify(await built.outputs[0].text()))",
						]),
					),
				)
				backend.seedWorker(proxyName, initialVersion, {
					source: proxySource,
					metadata: {
						annotations: { 'workers/tag': sha256(proxySource) },
						compatibility_date: '2026-07-02',
						compatibility_flags: [],
						bindings: [{ name: 'IAM', type: 'service', service: 'propustka-worker' }, { name: 'APP', type: 'service', service: 'operator-predecessor' }, {
							name: 'FABRIKA_IAM_ISSUER',
							type: 'plain_text',
							text: b.auth.fixture.env.ISSUER,
						}, {
							name: 'FABRIKA_PROXY_MANIFEST_JSON',
							type: 'plain_text',
							text: encodeProxyManifestJson({
								apps: [{
									id: binding.application.appId,
									hosts: ['workshop.example.test'],
									scheme: 'https',
									upstream: 'APP',
									gates: { rules: [{ path: '/*', kind: 'service' }, { path: '/*', kind: 'human' }] },
								}],
							}),
						}],
					},
				})
				const executionConfig = { ...native.config, brokerImage: `registry.example.test/connected-broker@${image}`, brokerSourceDigest, catalogDigest }
				const executionArtifacts = cloudflareBuilderBlobStore(native.executionArtifacts)
				const controllers = new Map<string, { execution: ExecutionController; build: WorkerArtifactController }>()
				const executionEnvironment = {
					EXECUTION_DB: new ConnectedD1(native.executionSqlite),
					EXECUTION_ARTIFACTS: native.executionArtifacts,
					EXECUTION_CONFIG: executionConfig,
					FABRIKA_EXECUTION_KEY: native.env.FABRIKA_EXECUTION_KEY,
					EXECUTION_CONTAINERS: {
						idFromName: (name: string) => new ConnectedNativeId(name),
						get: (id: ConnectedNativeId) => {
							let controller = controllers.get(id.name)
							if (!controller) {
								const sdk = new ConnectedNativeContainer(image, `fabrika-connected-native-${uuidv7()}`)
								containers.push(sdk)
								const storage = new ConnectedNativeStorage()
								const db = new NativeSqlite(native.executionSqlite)
								controller = {
									execution: new ExecutionController(db, executionConfig, executionArtifacts, storage, sdk),
									build: new WorkerArtifactController(db, executionConfig, executionArtifacts, storage, sdk),
								}
								controllers.set(id.name, controller)
							}
							const active = controller
							return {
								execute: async (key: string, request: unknown) => {
									await assertExecutionKey(native.env.FABRIKA_EXECUTION_KEY, key)
									return active.execution.execute(request)
								},
								terminate: async (key: string, request: unknown) => {
									await assertExecutionKey(native.env.FABRIKA_EXECUTION_KEY, key)
									return active.execution.terminate(request)
								},
								buildWorkers: async (key: string, request: unknown) => {
									await assertExecutionKey(native.env.FABRIKA_EXECUTION_KEY, key)
									return active.build.execute(request)
								},
							}
						},
					},
				}
				const execution: unknown = Reflect.construct(CloudflareExecutionWorker, [{}, executionEnvironment])
				if (!(execution instanceof CloudflareExecutionWorker)) throw new Error('Native execution entrypoint missing')
				const proxyStorage = new ConnectedNativeStorage(), routingStorage = new ConnectedNativeStorage()
				let proxyObject: InstanceType<typeof NativeRuntimeProxySelection>
				let routingObject: InstanceType<typeof NativeRuntimeProbeRouting>
				const proxyNamespace = { idFromName: (name: string) => new ConnectedNativeId(name), get: (_id: ConnectedNativeId) => proxyObject }
				const routingNamespace = { idFromName: (name: string) => new ConnectedNativeId(name), get: (_id: ConnectedNativeId) => routingObject }
				const proxies = JSON.stringify([{ scope, proxyName, initialVersion }])
				const routers = JSON.stringify([{ scope, proxyName, routerName, binding: 'APP_ENV_PROBE', initialVersion: null }])
				const platform = {
					FABRIKA_ROLLOUT_KEY: rolloutKey,
					FABRIKA_PROBE_KEY: probeKey,
					CLOUDFLARE_ACCOUNT_ID: accountId,
					CLOUDFLARE_API_TOKEN: backend.apiToken,
					RUNTIME_ROLLOUT_DB: rollout,
					RUNTIME_PROXY_SELECTIONS: proxyNamespace,
					RUNTIME_PROBE_ROUTING: routingNamespace,
					RUNTIME_PROXY_SELECTION_CONFIG: proxies,
					RUNTIME_PROBE_ROUTER_CONFIG: routers,
					APP_ENV_PROBE: { fetch: (request: Request) => backend.workerFetch(routerName, request) },
				}
				function reconstructDurableObjects() {
					const selected: unknown = Reflect.construct(NativeRuntimeProxySelection, [{
						storage: proxyStorage,
						id: new ConnectedNativeId(JSON.stringify({ accountId, proxyName })),
					}, platform])
					const routed: unknown = Reflect.construct(NativeRuntimeProbeRouting, [{
						storage: routingStorage,
						id: new ConnectedNativeId(JSON.stringify({ accountId, routerName })),
					}, platform])
					if (!(selected instanceof NativeRuntimeProxySelection) || !(routed instanceof NativeRuntimeProbeRouting)) {
						throw new Error(
							'Native durable objects missing',
						)
					}
					proxyObject = selected
					routingObject = routed
				}
				reconstructDurableObjects()
				const source = h.source.port
				if (source.provider !== 'cloudflare' || !('publishedArtifacts' in source) || !source.publishedArtifacts) {
					throw new Error(
						'Native published Source reader missing',
					)
				}
				const publishedArtifacts = source.publishedArtifacts
				const callers = parsePublishedDeploymentCallers(
					JSON.stringify([{ key: publishedKey, bindingId: binding.id, appId: binding.application.appId, env: binding.application.environment }]),
					[h.provisioningKey, compilerKey],
				)
				const published = {
					async resolvePublishedDeployment(caller: { secret: string }, input: { runId: string }) {
						const scopes = await authenticatePublishedDeploymentCaller(callers, caller)
						return resolvePublishedDeployment(h.controlEnv, publishedArtifacts, input, scopes, AbortSignal.timeout(120_000))
					},
				}
				const enrollmentResults: string[] = []
				const provisioner = {
					async enrollRevision(caller: { secret: string }, input: unknown) {
						try {
							const receipt = await enrollPrivateControlRevision(h.provisioningEnv, caller, input)
							enrollmentResults.push('completed')
							return receipt
						} catch (error) {
							enrollmentResults.push(error instanceof Error ? error.message : 'unavailable')
							throw error
						}
					},
				}
				const bindings: CloudflareBuilderBindings = {
					...native.env,
					...platform,
					IAM: b.auth.rpc,
					IAM_DELEGATION: createIamDelegationRpc(b.auth.fixture.env),
					EXECUTION: execution,
					EXECUTION_DB: new ConnectedD1(native.executionSqlite),
					EXECUTION_ARTIFACTS: native.executionArtifacts,
					EXECUTION_BUILDS: execution,
					IAM_DATA_ENROLLMENT_INSPECTION: inspection,
					CONTROL_PUBLISHED_DEPLOYMENT: published,
					CONTROL_REVISION_PROVISIONING: provisioner,
					FABRIKA_IAM_ISSUER: b.auth.fixture.env.ISSUER,
					FABRIKA_BUILDER_ORIGIN: b.server.url.origin,
					FABRIKA_BUILDER_BINDINGS: JSON.stringify([binding]),
					FABRIKA_BUILDER_HOSTED_CONFIG: JSON.stringify(hosted),
					FABRIKA_BUILDER_COMPILER_KEY: compilerKey,
					FABRIKA_BUILDER_REVISION_PROVISIONING_KEY: h.provisioningKey,
					FABRIKA_BUILDER_PUBLISHED_DEPLOYMENT_KEY: publishedKey,
					FABRIKA_BUILDER_NATIVE_IAM_SERVICE: registered.deployment.provider === 'cloudflare' ? registered.deployment.iamWorker : '',
					FABRIKA_BUILDER_NATIVE_ARTIFACT_PINS: JSON.stringify({ brokerSourceDigest, catalogDigest }),
					FABRIKA_BUILDER_TRUSTED_RUNTIME_SECRETS: JSON.stringify([{
						bindingId: binding.id,
						secrets: {
							FABRIKA_DATA_IAM_KEY: 'connected-private-data-authority-key-32-bytes',
							FABRIKA_CURSOR_KEY: 'connected-native-private-cursor-key-32-bytes',
							FABRIKA_DATA_INSPECTION_ID: h.inspector.registrationId,
							FABRIKA_DATA_INSPECTION_KEY: h.inspector.secret,
							FABRIKA_PROBE_SOURCE_KEY: sourceKey,
						},
					}]),
				}
				const options = {
					nativeTransport: backend.transport,
					controlFetch: h.controlFetch,
					runtimeFetch: async (url: string | URL | Request, init?: RequestInit) => {
						const request = new Request(url, init)
						if (new URL(request.url).origin !== 'https://workshop.example.test') throw new Error('Selected forwarding changed origin')
						return backend.workerFetch(proxyName, request)
					},
				}
				let root = createCloudflareBuilder(bindings, options)
				b.mountDefaultRoot(() => {
					root = createCloudflareBuilder(bindings, options)
					return root
				})
				expect(root.nativeRuntime).toBeDefined()
				async function artifacts(path: string, body: unknown, key = rolloutKey) {
					return root.handler(
						new Request(`https://builder.internal/private/cloudflare-artifacts/${path}`, {
							method: 'POST',
							headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
							body: JSON.stringify(body),
						}),
					)
				}
				expect((await artifacts('prepare-published', { runId: uuidv7() }, publishedKey)).status).toBe(403)
				for (
					const [path, input] of [['prepare-published', { runId: uuidv7(), approval: {} }], ['load-published', { reference: 'invalid' }]] satisfies [
						string,
						unknown,
					][]
				) {
					const refused = await artifacts(path, input)
					expect(refused.status).toBe(400)
					expect(z.object({ error: z.string() }).strict().parse(await refused.json())).toEqual({ error: 'invalid_input' })
				}
				const missing = await artifacts('load-published', { reference: uuidv7() })
				expect(missing.status).toBe(503)
				expect(z.object({ error: z.string() }).strict().parse(await missing.json())).toEqual({ error: 'unavailable' })
				const privateCompiler = new HttpDeliverySourceCompiler({
					endpoint: `https://private-compiler.example.test${TRUSTED_COMPILER_PATH}`,
					key: compilerKey,
					compilationSemantics: READ_ONLY_DELIVERY_COMPILATION,
					fetch: (input, init) => root.handler(new Request(input, init)),
				})
				h.provisioningEnv.DELIVERY_SOURCE_COMPILER = privateCompiler
				h.controlEnv.DELIVERY_SOURCE_COMPILER = privateCompiler
				h.controlEnv.DELIVERY_PUBLISHED_ARTIFACT_SOURCE = publishedArtifacts
				h.controlEnv.FABRIKA_CONTROL_HOSTED_BINDINGS = h.provisioningEnv.FABRIKA_CONTROL_HOSTED_BINDINGS
				h.installDeliveryProvider(cloudflareControlProvider(
					{
						GITHUB_APP_ID: '123',
						GITHUB_APP_PRIVATE_KEY: h.source.github.privateKeyPem,
						GITHUB_WEBHOOK_SECRET: 'connected-webhook-secret',
						CLOUDFLARE_ACCOUNT_ID: accountId,
						CLOUDFLARE_API_TOKEN: backend.apiToken,
						FABRIKA_ROLLOUT_KEY: rolloutKey,
						FABRIKA_PROBE_KEY: probeKey,
						FABRIKA_DELIVERY_COMPILER_KEY: compilerKey,
						RUNTIME_ROLLOUT_DB: rollout,
						EXECUTION_ARTIFACTS: native.executionArtifacts,
						RUNTIME_PROXY_SELECTIONS: proxyNamespace,
						RUNTIME_PROBE_ROUTING: routingNamespace,
						RUNTIME_PUBLISHED_ARTIFACTS: { fetch: request => root.handler(request) },
						FABRIKA_CONTROL_NATIVE_RUNTIME_SECRETS: bindings.FABRIKA_BUILDER_TRUSTED_RUNTIME_SECRETS,
						FABRIKA_CONTROL_NATIVE_RUNTIME_BINDINGS: JSON.stringify([{
							bindingId: binding.id,
							appId: binding.application.appId,
							env: binding.application.environment,
							iamService: bindings.FABRIKA_BUILDER_NATIVE_IAM_SERVICE,
							checkRecipeDigest: RECIPE_DIGEST,
							probeRouter: { name: routerName, initialVersion: null },
						}]),
					},
					h.controlEnv,
					{ nativeTransport: backend.transport },
				))
				const created = connectedProjectSchema.parse(
					(await b.call('create_project', {
						bindingId: binding.id,
						name: 'Native default preview',
						brief: 'Use the default production composition.',
						definition: h.model.definition,
						plan: testPlan,
						idempotencyKey: 'default-native-create',
					})).structuredContent,
				)
				const changed = connectedProjectSchema.parse(
					(await b.call('apply_changes', {
						projectId: created.project.id,
						baseRevision: created.revision.id,
						definition: h.model.definition,
						plan: testPlan,
						changes: h.model.files,
					})).structuredContent,
				)
				const coordinates = { projectId: changed.project.id, revisionId: changed.revision.id }
				const check = publicJobSchema.parse(
					(await b.call('check_revision', { ...coordinates, idempotencyKey: 'default-native-check' })).structuredContent,
				)
				await root.runtime.execute({ operationId: check.id })
				const checkedJob = await root.store.job(check.id)
				expect(
					checkedJob.status,
					JSON.stringify({ checkedJob, custody: native.executionSqlite.query('SELECT result_json FROM execution_cloudflare_records').all() }),
				).toBe('passed')
				if (!root.hosted || !root.nativeRuntime) throw new Error('Default native composition missing')
				expect(Object.keys(inspection)).toEqual(['inspectEnrollment'])
				backend.loseSelectedRead = async () => {
					if (rolloutSqlite.query("SELECT operation FROM runtime_rollouts WHERE json_extract(record, '$.completed') = 8").get() === null) return false
					const routing = z.object({ pending: z.unknown().nullable() }).parse(await routingStorage.get('routing'))
					return routing.pending === null
				}
				const started = connectedOperationSchema.parse(
					(await b.call('start_preview', { ...coordinates, idempotencyKey: 'default-native-preview' })).structuredContent,
				)
				expect(started.status).toBe('unknown')
				expect(
					z.array(z.object({ targets: z.array(z.unknown()) })).parse(JSON.parse(b.auth.fixture.env.DATA_AUTHORITY_INSPECTION_CONFIG ?? '[]'))[0]?.targets,
				).toEqual([])
				expect(
					b.auth.harness.sqlite.query('SELECT action_id FROM iam_data_authority_inspection_targets WHERE revision_id = ? ORDER BY action_id').all(
						coordinates.revisionId,
					),
				)
					.toEqual(
						h.model.definition.actions.map(action => ({ action_id: action.id })).sort((left, right) => left.action_id.localeCompare(right.action_id)),
					)
				expect(
					rolloutSqlite.query("SELECT operation FROM runtime_rollouts WHERE json_extract(record, '$.completed') = 8").all(),
					JSON.stringify({
						started,
						approvals: native.executionSqlite.query('SELECT reference, approval_json FROM execution_cloudflare_worker_approvals').all(),
						calls: backend.calls,
						rollouts: rolloutSqlite.query('SELECT record FROM runtime_rollouts').all(),
						enrollmentResults,
						runtimeCalls: backend.runtimeCalls,
					}),
				).toHaveLength(1)
				async function publicRuntime(path: string, session: string, input: object = { title: null, rowId: null, version: null }, forgedToken?: string) {
					return backend.workerFetch(
						proxyName,
						new Request(`https://workshop.example.test${path}`, {
							method: 'POST',
							headers: {
								cookie: `__Host-px_session=${session}`,
								origin: 'https://workshop.example.test',
								'sec-fetch-mode': 'cors',
								'sec-fetch-dest': 'empty',
								accept: 'application/json',
								'content-type': 'application/json',
								...(forgedToken ? { [PROXY_TOKEN_HEADER]: forgedToken } : {}),
							},
							body: JSON.stringify(input),
						}),
					)
				}
				async function publicResult(path: string, session: string, input?: object) {
					const response = await publicRuntime(path, session, input)
					expect(response.status, await response.clone().text()).toBe(200)
					return dataResultSchema.parse(await response.json())
				}
				const fresh = await publicResult('/list', h.alice.session)
				if (fresh.type !== 'query') throw new Error('Native fresh SQL query missing')
				expect(fresh.page.rows).toEqual([])
				const createdRow = await publicResult('/create', h.alice.session, { title: 'Native record', rowId: null, version: null })
				if (createdRow.type !== 'mutation' || !createdRow.receipt.changes[0]) throw new Error('Native mutation receipt missing')
				const row = createdRow.receipt.changes[0]
				const isolated = await publicResult('/list', h.bob.session)
				if (isolated.type !== 'query') throw new Error('Native isolated SQL query missing')
				expect(isolated.page.rows).toEqual([])
				const stolen = await publicRuntime('/update', h.bob.session, { title: 'Stolen', rowId: row.rowId, version: row.version }, h.alice.token)
				expect(stolen.status).toBe(503)
				expect(z.object({ code: z.string() }).strict().parse(await stolen.json())).toEqual({ code: 'unavailable' })
				const unchanged = await publicResult('/list', h.alice.session)
				if (unchanged.type !== 'query') throw new Error('Native unchanged SQL query missing')
				expect(unchanged.page.rows[0]?.values).toContainEqual({ fieldId: h.model.fieldId, value: 'Native record' })
				await publicResult('/update', h.alice.session, { title: 'Native updated', rowId: row.rowId, version: row.version })
				backend.restartWorkers()
				const restarted = await publicResult('/list', h.alice.session)
				if (restarted.type !== 'query' || !restarted.page.rows[0]) throw new Error('Native restart SQL query missing')
				expect(restarted.page.rows[0].values).toContainEqual({ fieldId: h.model.fieldId, value: 'Native updated' })
				await publicResult('/delete', h.alice.session, { title: null, rowId: restarted.page.rows[0].rowId, version: restarted.page.rows[0].version })
				const empty = await publicResult('/list', h.alice.session)
				if (empty.type !== 'query') throw new Error('Native deleted SQL query missing')
				expect(empty.page.rows).toEqual([])
				const custody = z.object({ record: z.string() }).parse(rolloutSqlite.query('SELECT record FROM runtime_rollouts').get())
				const installed = z.object({ trusted: z.object({ name: z.string() }) }).parse(JSON.parse(custody.record))
				async function privateQuery(token: string) {
					return backend.workerFetch(
						installed.trusted.name,
						new Request('https://workshop.example.test/list', {
							method: 'POST',
							headers: { origin: 'https://workshop.example.test', 'content-type': 'application/json', [PROXY_TOKEN_HEADER]: token },
							body: JSON.stringify({ title: null, rowId: null, version: null }),
						}),
					)
				}
				const wrongAudience = await privateQuery(await b.auth.humanToken())
				expect(wrongAudience.status).toBe(403)
				expect(z.object({ code: z.string() }).strict().parse(await wrongAudience.json())).toEqual({ code: 'forbidden' })
				const forged = await publicRuntime('/list', '', undefined, h.alice.token)
				expect(forged.status).toBe(401)
				for (const grant of h.bob.grants) await b.auth.harness.repositories.grants.deleteGrant(grant)
				expect((await privateQuery(h.bob.token)).status).toBe(403)
				const mutations = backend.calls.filter(call => call.method !== 'GET').length
				reconstructDurableObjects()
				b.restart()
				const restoredApproval = await root.nativeRuntime?.artifactCompiler.inspect(started.id, new AbortController().signal)
				expect(restoredApproval?.state).toBe('ready')
				const recovered = connectedOperationSchema.parse(
					(await b.call('reconcile_lifecycle', { projectId: coordinates.projectId, operationId: started.id })).structuredContent,
				)
				expect(
					recovered.status,
					JSON.stringify({
						recovered,
						calls: backend.calls.slice(-10),
						runtimeCalls: backend.runtimeCalls.slice(-10),
						selection: await proxyStorage.get('selection'),
						routing: await routingStorage.get('routing'),
					}),
				).toBe('completed')
				expect(backend.lostSelectedReads).toBe(1)
				expect(backend.calls.filter(call => call.method !== 'GET')).toHaveLength(mutations)
				const selected = (await root.hosted?.lifecycle.journal.selection(coordinates.projectId))?.candidate
				if (!selected || !root.nativeRuntime) throw new Error('Durable native selection missing')
				expect(selected.revisionId).toBe(coordinates.revisionId)
				const response = await root.nativeRuntime.preview.forward(
					selected,
					new Request('https://workshop.example.test/create?native=1', {
						method: 'POST',
						headers: { origin: 'https://workshop.example.test', 'content-type': 'application/json', [PROXY_TOKEN_HEADER]: h.alice.token },
						body: JSON.stringify({ title: 'Native default booking', rowId: null, version: null }),
					}),
				)
				expect(response.status).toBe(200)
				expect(dataResultSchema.parse(await response.json())).toMatchObject({ type: 'mutation' })
				await h.enrollPreviewUsers(coordinates.projectId)
				const protectedPreview = await h.previewRequest(coordinates.projectId, '/list', h.alice.token)
				expect(protectedPreview.status, await protectedPreview.clone().text()).toBe(200)
				const protectedRows = dataResultSchema.parse(await protectedPreview.json())
				if (protectedRows.type !== 'query') throw new Error('Default Builder selected forwarding query missing')
				expect(protectedRows.page.rows[0]?.values).toContainEqual({ fieldId: h.model.fieldId, value: 'Native default booking' })
				expect(backend.calls.filter(call => call.method !== 'GET')).toHaveLength(mutations)
				if (expired) {
					await connectedDefaultExpiredDelivery({ h, coordinates, builderDatabase: root.store.db })
					return
				}
				await connectedDefaultDelivery({ h, coordinates, builderDatabase: root.store.db, consent })
				if (consent === 'pull-request') return
				const publishedMutations = backend.calls.filter(call => call.method !== 'GET').length
				const approved = await root.nativeRuntime.artifactCompiler.inspect(started.id, new AbortController().signal)
				expect(approved.state).toBe('ready')
				await expect(root.nativeRuntime.preview.stop(selected, new AbortController().signal)).rejects.toThrow('positive authority and dispatch closure')
				expect((await root.nativeRuntime.artifactCompiler.inspect(started.id, new AbortController().signal)).state).toBe('withdrawn')
				expect((await root.nativeRuntime.preview.inspect(selected, new AbortController().signal)).state).toBe('unhealthy')
				await expect(root.nativeRuntime.preview.forward(selected, new Request('https://workshop.example.test/list'))).rejects.toThrow(
					'no longer selected',
				)
				expect(backend.calls.filter(call => call.method !== 'GET')).toHaveLength(publishedMutations)
			} finally {
				for (const container of containers) await container.destroy()
				await cloud?.close()
				restoreFetch()
				for (const database of databases) database.close()
				rolloutSqlite.close()
				native.close()
				await h.close()
			}
		},
		120_000,
	)
}
