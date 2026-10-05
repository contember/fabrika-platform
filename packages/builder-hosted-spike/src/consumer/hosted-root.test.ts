import { type FetchLike, TokenVerifier } from '@fabrika/auth'
import { PROXY_TOKEN_HEADER, uuidv7 } from '@fabrika/auth-core'
import { dataResultSchema } from '@fabrika/data-contract'
import { swarmVmExecutionMigrationPlan } from '@fabrika/provider-execution-swarmvm'
import { expect, spyOn, test } from 'bun:test'
import { z } from 'zod'
import {
	deliveryModelRevisionSha256,
	parseDeliveryDecision,
	parseDeliveryPublication,
	parseDeliveryPublishedRevision,
	parseDeliverySourceMutationResult,
} from '../../../control-contract/src/index'
import { HttpDeliverySourceCompiler } from '../../../control/src/node/delivery-compiler'
import { createIamDelegationRpc } from '../../../iam/src/delegation'
import { handleDelegationHttp } from '../../../iam/src/delegation-http'
import { providerConfig } from '../../../provider-execution-swarmvm/broker/fixtures'
import { Authorizer, compileGates, type ResolvedApp } from '../../../proxy-core/src/index'
import { connectedProjectSchema } from '../../e2e/connected-builder'
import { connectedOperationSchema, connectedProduct, controlResource } from '../../e2e/connected-product'
import { createCloudflareBuilder } from '../cloudflare'
import { createNodeExecution } from '../node-execution'
import { SwarmHttpFixture } from '../node-execution-test-harness'
import { CHECK_RECIPE, RECIPE_DIGEST } from '../persistence/contracts'
import { sqliteHarness } from '../persistence/test-harness'
import { BUILDER_APP_ID, runtimeGates } from '../schema'
import { createNodeBuilder } from '../server'
import { TRUSTED_COMPILER_PATH } from '../trusted-compiler-http'
import { nativeBuilderHarness } from './cloudflare-test-harness'
import { maintainCloudflareBuilder } from './cloudflare-worker'
import { parseServerConfiguration } from './config'
import { publicJobSchema, testPlan } from './test-harness'

for (const hosting of ['node', 'native']) {
	test(
		`${hosting} production root connects operator registrations, private compilation, real trusted runtime bodies and IAM-delegated Control requests`,
		async () => {
			const h = await connectedProduct('cloudflare')
			const native = hosting === 'native' ? await nativeBuilderHarness() : null
			const node = hosting === 'node' ? sqliteHarness() : null
			let restoreCompiler = () => {}
			let restoreDelegation = () => {}
			let restoreForwarding = () => {}
			try {
				const b = h.builder
				async function operation(name: string, input: object) {
					const result = await b.call(name, input)
					expect(result.isError).not.toBe(true)
					return connectedOperationSchema.parse(result.structuredContent)
				}
				const creation = {
					bindingId: b.binding.id,
					name: 'Root composition',
					brief: 'Exercise the production root.',
					plan: testPlan,
					definition: h.model.definition,
					idempotencyKey: 'root-create',
				}
				const seed = connectedProjectSchema.parse(
					(await b.call('create_project', { ...creation, idempotencyKey: 'root-registration-seed' })).structuredContent,
				)
				const registration = await h.compiler.registration(seed.project.id)
				const binding = native
					? {
						...b.binding,
						executionTarget: {
							provider: 'cloudflare-execution',
							version: 1,
							payload: { operatorPresetReference: native.env.FABRIKA_BUILDER_OPERATOR_PRESET_REFERENCE },
						},
					}
					: {
						...b.binding,
						executionTarget: { provider: 'swarmvm-execution', version: 1, payload: { poolBindingReference: providerConfig.poolBindingReference } },
					}
				const hosted = {
					organizationId: b.binding.organizationId,
					controlApp: 'vozka',
					controlResource,
					registrations: [{
						allowedActors: registration.allowedActors,
						binding,
						source: registration.source,
						registration: registration.registration,
						deployment: registration.deployment,
						integrations: registration.integrations,
					}],
				}
				const compilerKey = 'offline-production-root-compiler-key-32-bytes'
				const delegationKey = 'offline-production-root-delegation-key-32-bytes'
				const delegation = createIamDelegationRpc(b.auth.fixture.env)
				const delegated = spyOn(delegation, 'delegateAccess')
				restoreDelegation = () => delegated.mockRestore()
				const controlFetch: FetchLike = (input, init) => {
					expect(input).toBe(controlResource)
					const headers = new Headers(init.headers)
					expect(headers.get('authorization')).toStartWith('Bearer ')
					expect(headers.has(PROXY_TOKEN_HEADER)).toBe(false)
					return h.controlFetch(input, init)
				}
				const nodeConfiguration = native ? null : parseServerConfiguration({
					FABRIKA_BUILDER_BINDINGS: JSON.stringify([binding]),
					FABRIKA_BUILDER_HOSTED_CONFIG: JSON.stringify(hosted),
					FABRIKA_BUILDER_COMPILER_KEY: compilerKey,
					FABRIKA_IAM_DELEGATION_KEY: delegationKey,
					FABRIKA_BUILDER_DATABASE_URL: 'postgres://operator@localhost/builder',
					FABRIKA_BUILDER_S3_BUCKET: 'builder',
					FABRIKA_BUILDER_S3_ACCESS_KEY_ID: 'offline-key',
					FABRIKA_BUILDER_S3_SECRET_ACCESS_KEY: 'offline-secret',
					FABRIKA_BUILDER_S3_ENDPOINT: 'http://localhost:8333',
					FABRIKA_BUILDER_S3_REGION: 'local',
					FABRIKA_BUILDER_INSTALLATION_ID: providerConfig.installationId,
					FABRIKA_BUILDER_EXECUTION_CONFIG: JSON.stringify({
						provider: 'swarmvm-execution',
						config: {
							...providerConfig,
							encryptionKey: Buffer.from(providerConfig.encryptionKey).toString('base64'),
							recipe: CHECK_RECIPE,
							recipeDigest: RECIPE_DIGEST,
						},
					}),
					FABRIKA_BUILDER_ORIGIN: b.server.url.origin,
					FABRIKA_BUILDER_PREVIEW_ORIGIN: 'https://preview.example.test',
					FABRIKA_BUILDER_STAGING_ORIGIN: 'https://staging.example.test',
					FABRIKA_IAM_ISSUER: b.auth.fixture.env.ISSUER,
					FABRIKA_IAM_RPC_ORIGIN: b.auth.iamServer.url.origin,
					FABRIKA_IAM_RPC_KEY: b.auth.rpcKey,
				})
				const swarmHttp = new SwarmHttpFixture()
				if (node) {
					for (const file of ['0003_project_bindings.sql', '0004_hosted_lifecycle.sql']) {
						node.sqlite.exec(await Bun.file(`${import.meta.dir}/../persistence/migrations/${file}`).text())
					}
					for (const bundle of swarmVmExecutionMigrationPlan().bundles) for (const migration of bundle.migrations) node.sqlite.exec(migration.sql)
				}
				const nodeExecution = nodeConfiguration && node
					? await createNodeExecution({
						database: node.db,
						configuration: nodeConfiguration.executionConfiguration,
						swarmFetch: (url, init) => swarmHttp.fetch(url, init),
					})
					: null
				const root = native
					? createCloudflareBuilder({
						...native.env,
						IAM: b.auth.rpc,
						IAM_DELEGATION: delegation,
						FABRIKA_IAM_ISSUER: b.auth.fixture.env.ISSUER,
						FABRIKA_BUILDER_ORIGIN: b.server.url.origin,
						FABRIKA_BUILDER_BINDINGS: JSON.stringify([binding]),
						FABRIKA_BUILDER_HOSTED_CONFIG: JSON.stringify(hosted),
						FABRIKA_BUILDER_COMPILER_KEY: compilerKey,
					}, { preview: h.preview, controlFetch })
					: (() => {
						if (!nodeConfiguration || !nodeExecution || !node) throw new Error('Missing configured Node root')
						return createNodeBuilder({
							configuration: nodeConfiguration,
							database: node.db,
							blobs: b.blobs,
							execution: nodeExecution.runtime,
							target: nodeExecution.target,
							preview: h.preview,
							controlFetch,
							iamFetch: (url, init) =>
								new URL(url).pathname === '/delegation/delegateAccess'
									? handleDelegationHttp(new Request(url, init), delegation, delegationKey)
									: fetch(url, init),
						})
					})()
				if (native) native.builderSqlite.exec(await Bun.file(`${import.meta.dir}/../persistence/migrations/0004_hosted_lifecycle.sql`).text())
				const compiler = new HttpDeliverySourceCompiler({
					endpoint: `https://compiler-private.example.test${TRUSTED_COMPILER_PATH}`,
					key: compilerKey,
					fetch: (input, init) => root.handler(new Request(input, init)),
				})
				const compilerRoute = spyOn(h.compiler, 'compile').mockImplementation(input => compiler.compile(input))
				restoreCompiler = () => compilerRoute.mockRestore()
				b.server.reload({ fetch: request => b.auth.proxy(request, root.handler) })
				const createdProject = connectedProjectSchema.parse((await b.call('create_project', creation)).structuredContent)
				const state = connectedProjectSchema.parse(
					(await b.call('apply_changes', {
						projectId: createdProject.project.id,
						baseRevision: createdProject.revision.id,
						plan: testPlan,
						definition: h.model.definition,
						changes: h.model.files,
					})).structuredContent,
				)
				const coordinates = { projectId: state.project.id, revisionId: state.revision.id }
				const check = publicJobSchema.parse((await b.call('check_revision', { ...coordinates, idempotencyKey: 'root-check' })).structuredContent)
				await root.runtime.execute({ operationId: check.id })
				expect((await root.store.job(check.id)).status).toBe('passed')
				if (!root.hosted) throw new Error('Missing production lifecycle')
				h.preview.loseNextResponse = true
				const pending = connectedOperationSchema.parse(
					(await b.call('start_preview', { ...coordinates, idempotencyKey: 'root-preview' })).structuredContent,
				)
				expect(pending.status, JSON.stringify(h.enrollmentReceipts)).toBe('unknown')
				await maintainCloudflareBuilder(root.store, root.runtime, { send: message => root.runtime.execute(message) }, root.hosted.lifecycle)
				const enrollmentStates = h.enrollmentReceipts.map(receipt =>
					z.object({ status: z.number().optional(), sourceEnrollmentError: z.string().optional() }).parse(receipt)
				)
				expect(
					(await root.hosted.lifecycle.journal.get(pending.id)).status,
					JSON.stringify({ enrollmentStates, candidates: h.preview.candidates.size, preparationFailures: h.preview.preparationFailures }),
				)
					.toBe('completed')
				expect(h.preview.prepares).toBe(1)
				const pinned = await root.hosted.compiler.registration(coordinates.projectId, coordinates.revisionId)
				const revision = await root.store.revision(coordinates.revisionId)
				const compileInput = {
					sourceBindingId: b.binding.sourceBindingId,
					source: pinned.source,
					registration: pinned.registration,
					revisionId: revision.id,
					revisionDigest: revision.digest,
					modelFiles: revision.files,
				}
				const compile = (key?: string) =>
					root.handler(
						new Request(`https://compiler-private.example.test${TRUSTED_COMPILER_PATH}`, {
							method: 'POST',
							headers: { 'content-type': 'application/json', ...(key ? { authorization: `Bearer ${key}` } : {}) },
							body: JSON.stringify(compileInput),
						}),
					)
				expect((await compile()).status).toBe(403)
				const compiled = await compile(compilerKey)
				expect(compiled.status).toBe(200)
				const evidence = z.object({ compiledFiles: z.array(z.object({ path: z.string(), content: z.string() })) }).parse(await compiled.json())
				expect(evidence.compiledFiles).toContainEqual(expect.objectContaining({ path: '.fabrika/placement.json' }))
				const proxy = new Authorizer({ iam: b.auth.rpc, issuer: b.auth.fixture.env.ISSUER, cache: null })
				const forwarded = spyOn(h.preview, 'forward')
				restoreForwarding = () => forwarded.mockRestore()
				const app: ResolvedApp = {
					app: { id: b.binding.application.appId, hosts: ['workshop.example.test'], upstream: 'runtime', scheme: 'http', gates: runtimeGates },
					gates: compileGates(runtimeGates),
				}
				async function runtimeRequest(path: string, token: string, input: object) {
					const request = new Request(`https://workshop.example.test/p/${coordinates.projectId}${path}`, {
						method: 'POST',
						headers: { authorization: `Bearer ${token}`, origin: 'https://workshop.example.test', 'content-type': 'application/json' },
						body: JSON.stringify(input),
					})
					const decision = await proxy.authorize(app, { url: new URL(request.url), method: request.method, headers: request.headers, requestId: uuidv7() })
					if (decision.outcome !== 'allow' || !decision.token) throw new Error('Application proxy refused the request')
					const headers = new Headers(request.headers)
					headers.delete(PROXY_TOKEN_HEADER)
					headers.set(PROXY_TOKEN_HEADER, decision.token)
					headers.set('cookie', 'unrelated=caller-cookie')
					headers.set('x-forwarded-host', 'caller-selected.example.test')
					return root.handler(new Request(request, { headers }))
				}
				const created = await runtimeRequest('/create?trace=root', h.alice.token, { title: 'Production root record', rowId: null, version: null })
				expect(created.status, await created.clone().text()).toBe(200)
				expect(dataResultSchema.parse(await created.json()).type).toBe('mutation')
				const firstForwarded = forwarded.mock.calls[0]?.[1]
				if (!firstForwarded) throw new Error('Trusted frontdoor request missing')
				expect(firstForwarded.url).toBe('https://workshop.example.test/create?trace=root')
				expect(firstForwarded.headers.get('origin')).toBe('https://workshop.example.test')
				expect(firstForwarded.headers.has(PROXY_TOKEN_HEADER)).toBe(true)
				for (const header of ['authorization', 'cookie', 'x-forwarded-host']) expect(firstForwarded.headers.has(header)).toBe(false)
				const wrongAudience = await root.handler(
					new Request(`https://workshop.example.test/p/${coordinates.projectId}/list`, {
						method: 'POST',
						headers: { [PROXY_TOKEN_HEADER]: await b.auth.humanToken(), origin: 'https://workshop.example.test', 'content-type': 'application/json' },
						body: JSON.stringify({ title: null, rowId: null, version: null }),
					}),
				)
				expect(wrongAudience.status).toBe(401)
				expect(forwarded.mock.calls).toHaveLength(1)
				const listed = await runtimeRequest('/list', h.alice.token, { title: null, rowId: null, version: null })
				expect(listed.status).toBe(200)
				const result = dataResultSchema.parse(await listed.json())
				if (result.type !== 'query') throw new Error('Expected data query')
				expect(result.page.rows[0]?.values).toContainEqual({ fieldId: h.model.fieldId, value: 'Production root record' })
				const publication = await operation('create_publication', {
					...coordinates,
					idempotencyKey: 'root-publication',
					commitMessage: 'Publish a checked production-root revision',
				})
				expect(publication.status).toBe('completed')
				expect(parseDeliveryPublication(publication.result).publication.revisionId).toBe(coordinates.revisionId)
				expect(h.controlRequests.some(request => request.path === '/api/automation/rpc' && request.status === 200)).toBe(true)
				const publishDecision = parseDeliveryDecision(
					(await operation('decide_delivery', {
						...coordinates,
						upstreamOperationId: publication.id,
						action: 'publish',
						idempotencyKey: 'root-publish-decision',
					})).result,
				)
				expect(publishDecision.outcome).toBe('approval-required')
				await h.reviewRpc.deliveryAutomation.recordApproval({ decisionId: publishDecision.decisionId, outcome: 'approved' })
				h.source.github.loseNextRefResponse = true
				const pendingPublish = await operation('publish_revision', {
					...coordinates,
					upstreamOperationId: publication.id,
					decisionId: publishDecision.decisionId,
					idempotencyKey: 'root-publish',
				})
				expect(pendingPublish.status).toBe('unknown')
				const published = await operation('reconcile_lifecycle', { projectId: coordinates.projectId, operationId: pendingPublish.id })
				const sourceReceipt = z.object({ receipt_json: z.string() }).parse(
					await h.sourceDatabase.prepare('SELECT receipt_json FROM source_revision_bindings WHERE enrollment_id = ?')
						.bind(`${b.binding.sourceBindingId}:${coordinates.revisionId}`).first<unknown>(),
				)
				const enrolled = z.object({ modelDigest: z.string() }).parse(JSON.parse(sourceReceipt.receipt_json))
				expect(
					published.status,
					JSON.stringify({
						statuses: h.controlRequests.map(request => request.status),
						refWrites: h.source.github.count('/git/refs', 'POST'),
						modelDigestMatches: enrolled.modelDigest === await deliveryModelRevisionSha256(revision.files),
					}),
				).toBe('completed')
				const publishedRevision = parseDeliveryPublishedRevision(published.result).revision
				expect(publishedRevision.revisionId).toBe(coordinates.revisionId)
				expect(h.source.github.count('/git/refs', 'POST')).toBe(1)
				const prDecision = parseDeliveryDecision(
					(await operation('decide_delivery', {
						...coordinates,
						upstreamOperationId: published.id,
						action: 'pull-request',
						idempotencyKey: 'root-pr-decision',
					})).result,
				)
				const prInput = {
					...coordinates,
					upstreamOperationId: published.id,
					decisionId: prDecision.decisionId,
					idempotencyKey: 'root-pr',
					title: 'Production root revision',
					body: 'Checked trusted runtime.',
				}
				expect((await b.call('create_pull_request', prInput)).isError).toBe(true)
				expect(h.source.github.prCreated).toBe(false)
				await h.reviewRpc.deliveryAutomation.recordApproval({ decisionId: prDecision.decisionId, outcome: 'approved' })
				const pr = await operation('create_pull_request', prInput)
				expect(pr.status).toBe('completed')
				if (!h.source.port.observations) throw new Error('Private Source observation port missing')
				const evidenceChecks = await h.source.port.observations.observe({
					sourceBinding: publishedRevision.source,
					registration: h.registration,
					pullRequestNumber: parseDeliverySourceMutationResult(pr.result).pullRequest.number,
					signal: AbortSignal.timeout(5000),
				})
				const checks = [...evidenceChecks.checks]
				const mergeDecision = parseDeliveryDecision(
					(await operation('decide_delivery', {
						...coordinates,
						upstreamOperationId: pr.id,
						action: 'merge',
						method: 'squash',
						checks,
						idempotencyKey: 'root-merge-decision',
					})).result,
				)
				const merged = await operation('merge_pull_request', {
					...coordinates,
					upstreamOperationId: pr.id,
					decisionId: mergeDecision.decisionId,
					method: 'squash',
					checks,
					idempotencyKey: 'root-merge',
				})
				expect(merged.status).toBe('completed')
				expect(parseDeliverySourceMutationResult(merged.result).pullRequest.mergeCommitSha).toBe(h.source.github.merged)
				const deployDecision = parseDeliveryDecision(
					(await operation('decide_delivery', {
						...coordinates,
						upstreamOperationId: merged.id,
						action: 'deploy',
						idempotencyKey: 'root-deploy-decision',
					})).result,
				)
				const deployment = await operation('deploy_revision', {
					...coordinates,
					upstreamOperationId: merged.id,
					decisionId: deployDecision.decisionId,
					idempotencyKey: 'root-deploy',
				})
				expect(deployment.status).toBe('completed')
				expect(h.cloudDeploys).toHaveLength(0)
				expect((await h.deployQueued()).map(run => run.status)).toEqual(['succeeded'])
				expect(h.cloudDeploys[0]?.app.source.ref).toBe(h.source.github.merged)
				const sourceVerifier = new TokenVerifier(b.auth.rpc, b.auth.fixture.env.ISSUER, {
					kind: 'resource',
					app: BUILDER_APP_ID,
					resource: `${b.server.url.origin}/mcp`,
				})
				expect(delegated.mock.calls.length).toBeGreaterThan(1)
				expect(new Set(delegated.mock.calls.map(([input]) => input.requestId)).size).toBe(1)
				for (const [input] of delegated.mock.calls) expect((await sourceVerifier.verify(input.credential)).ok).toBe(true)
				const delegationRows = z.array(z.object({ delegation_id: z.string(), request: z.string() }))
					.parse((native?.builderSqlite ?? node?.sqlite ?? b.sqlite).query('SELECT delegation_id, request FROM builder_hosted_delegations').all())
				expect(delegationRows).toHaveLength(1)
				const minted = z.array(z.object({ delegation_id: z.string() })).parse(
					b.auth.harness.sqlite.query('SELECT delegation_id FROM iam_delegation_mints').all(),
				)
				expect(new Set(minted.map(mint => mint.delegation_id))).toEqual(new Set(delegationRows.map(row => row.delegation_id)))
				const sqlite = native?.builderSqlite ?? node?.sqlite ?? b.sqlite
				const custody = JSON.stringify(sqlite.query('SELECT * FROM builder_hosted_delegations').all())
					+ JSON.stringify(sqlite.query('SELECT * FROM builder_hosted_operations').all())
				for (const secret of [b.issued.access_token, b.issued.refresh_token, compilerKey, delegationKey, b.auth.refreshCaller.secret]) {
					expect(custody).not.toContain(secret)
				}
				for (const [input] of delegated.mock.calls) expect(custody).not.toContain(input.credential)
				expect(custody).not.toContain('sourceJwt')
			} finally {
				restoreForwarding()
				restoreDelegation()
				restoreCompiler()
				native?.close()
				node?.sqlite.close()
				await h.close()
			}
		},
		60_000,
	)
}
