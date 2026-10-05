import { uuidv7 } from '@fabrika/auth-core'
import { swarmVmExecutionMigrationPlan } from '@fabrika/provider-execution-swarmvm'
import { expect, test } from 'bun:test'
import { z } from 'zod'
import { createRuntimeAllocationHttp } from '../../../control/src/node/runtime-allocation-http'
import { runtimeProxyArtifactBindingLookupSchema } from '../../../control/src/runtime-preview-contract'
import { providerConfig } from '../../../provider-execution-swarmvm/broker/fixtures'
import { zeropsRuntimeAllocationSha256 } from '../../../provider-zerops/src/runtime-placement'
import { connectedProjectSchema } from '../../e2e/connected-builder'
import { connectedProduct } from '../../e2e/connected-product'
import { CHECK_RECIPE, RECIPE_DIGEST } from '../persistence/contracts'
import { sqliteHarness } from '../persistence/test-harness'
import { createConfiguredNodeBuilder } from '../server'
import { CHECKED_COMPILATION_PATH } from './checked-compilation-http'
import { parseServerConfiguration } from './config'
import { hostedBuilderConfigurationSchema } from './hosted-config'
import { createHttpHostedRevisionProvisioner } from './hosted-provisioning'
import { createHttpHostedZeropsPreview } from './hosted-zerops-preview'
import { testPlan } from './test-harness'

test('default Node startup constructs real Zerops private callers and checked custody without injected preview ports or external calls', async () => {
	const h = await connectedProduct('zerops', 'delivery', 'services-only')
	const sql = sqliteHarness()
	try {
		const seed = connectedProjectSchema.parse(
			(await h.builder.call('create_project', {
				bindingId: h.builder.binding.id,
				name: 'Default Node root',
				brief: 'Exercise operator construction.',
				plan: testPlan,
				definition: h.model.definition,
				idempotencyKey: 'default-node-registration',
			})).structuredContent,
		)
		const original = await h.compiler.registration(seed.project.id)
		const binding = {
			...original.binding,
			executionTarget: { provider: 'swarmvm-execution', version: 1, payload: { poolBindingReference: providerConfig.poolBindingReference } },
		}
		const { projectId: _projectId, ...registration } = original
		const checkedKey = 'offline-default-node-checked-compilation-key-32-bytes'
		const runtimeKey = 'offline-default-node-runtime-caller-key-32-bytes'
		const env = {
			FABRIKA_BUILDER_BINDINGS: JSON.stringify([binding]),
			FABRIKA_BUILDER_HOSTED_CONFIG: JSON.stringify({
				organizationId: binding.organizationId,
				controlApp: 'vozka',
				controlResource: 'https://control.example.test/api/automation/rpc',
				registrations: [{ ...registration, binding }],
			}),
			FABRIKA_BUILDER_COMPILER_KEY: 'offline-default-node-private-compiler-key-32-bytes',
			FABRIKA_BUILDER_CHECKED_COMPILATION_KEY: checkedKey,
			FABRIKA_IAM_DELEGATION_KEY: 'offline-default-node-private-delegation-key-32-bytes',
			FABRIKA_BUILDER_REVISION_PROVISIONING_KEY: 'offline-default-node-private-provisioning-key-32-bytes',
			FABRIKA_BUILDER_REVISION_PROVISIONING_ORIGIN: 'https://private-control.example.test',
			FABRIKA_BUILDER_PUBLISHED_DEPLOYMENT_ORIGIN: 'https://private-control.example.test',
			FABRIKA_BUILDER_PUBLISHED_DEPLOYMENT_KEY: 'offline-default-node-published-evidence-key-32-bytes',
			FABRIKA_BUILDER_ZEROPS_PREPARED_SOURCE_ORIGIN: 'https://private-source.example.test',
			FABRIKA_BUILDER_ZEROPS_PREPARED_SOURCE_KEY: 'offline-default-node-source-inspection-key-32-bytes',
			FABRIKA_BUILDER_ZEROPS_PUBLISHED_READ_KEY: 'offline-default-node-published-read-key-32-bytes',
			FABRIKA_BUILDER_ZEROPS_PUBLISHED_PREPARE_KEY: 'offline-default-node-published-prepare-key-32-bytes',
			FABRIKA_BUILDER_ZEROPS_RUNTIME_CALLERS: JSON.stringify([{
				bindingId: binding.id,
				origin: 'https://private-control.example.test',
				key: runtimeKey,
			}]),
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
			FABRIKA_BUILDER_ORIGIN: h.builder.server.url.origin,
			FABRIKA_BUILDER_PREVIEW_ORIGIN: 'https://preview.example.test',
			FABRIKA_BUILDER_STAGING_ORIGIN: 'https://staging.example.test',
			FABRIKA_IAM_ISSUER: h.builder.auth.fixture.env.ISSUER,
			FABRIKA_IAM_RPC_ORIGIN: h.builder.auth.iamServer.url.origin,
			FABRIKA_IAM_RPC_KEY: h.builder.auth.rpcKey,
		}
		for (const file of ['0003_project_bindings.sql', '0004_hosted_lifecycle.sql', '0005_hosted_published_artifacts.sql']) {
			sql.sqlite.exec(await Bun.file(`${import.meta.dir}/../persistence/migrations/${file}`).text())
		}
		for (const bundle of swarmVmExecutionMigrationPlan().bundles) for (const migration of bundle.migrations) sql.sqlite.exec(migration.sql)
		let calls = 0
		const forbiddenTransport = async () => {
			calls++
			throw new Error('Construction must not call external ports')
		}
		const root = await createConfiguredNodeBuilder({
			configuration: parseServerConfiguration(env),
			database: sql.db,
			blobs: h.builder.blobs,
			swarmFetch: forbiddenTransport,
			runtimeFetch: forbiddenTransport,
		})
		expect(root.hosted).toBeDefined()
		expect(root.publishedArtifacts).toBeDefined()
		expect(root.execution.provider).toBe('swarmvm-execution')
		expect((await root.handler(new Request(`${env.FABRIKA_BUILDER_ORIGIN}/healthz`))).status).toBe(200)
		const body = {
			operationId: uuidv7(),
			appId: binding.application.appId,
			env: binding.application.environment,
			revisionId: uuidv7(),
			revisionDigest: 'a'.repeat(64),
			compilationDigest: 'b'.repeat(64),
			allocationId: uuidv7(),
			allocationSha256: 'c'.repeat(64),
		}
		async function checked(value: object, key: string) {
			return root.handler(
				new Request(`${env.FABRIKA_BUILDER_ORIGIN}${CHECKED_COMPILATION_PATH}`, {
					method: 'POST',
					headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
					body: JSON.stringify(value),
				}),
			)
		}
		expect((await checked(body, runtimeKey)).status).toBe(403)
		expect((await checked({ ...body, storageKey: 'caller-selected-artifact' }, checkedKey)).status).toBe(400)
		const unavailable = await checked(body, checkedKey)
		expect(unavailable.status).toBe(503)
		expect(z.object({ error: z.string() }).strict().parse(await unavailable.json())).toEqual({ error: 'unavailable' })
		const registrationUrl = `${env.FABRIKA_BUILDER_ORIGIN}/private/zerops-published-artifacts/registration`
		const registrationBody = { sourceIdentity: { kind: 'published', commitSha: 'a'.repeat(40) }, allocationSha256: 'b'.repeat(64) }
		const publishedRequest = (value: object, key: string) =>
			root.handler(
				new Request(registrationUrl, {
					method: 'POST',
					headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
					body: JSON.stringify(value),
				}),
			)
		expect((await publishedRequest(registrationBody, env.FABRIKA_BUILDER_COMPILER_KEY)).status).toBe(403)
		expect(
			(await publishedRequest({ ...registrationBody, sourceBinding: 'caller-selected-source' }, env.FABRIKA_BUILDER_ZEROPS_PUBLISHED_READ_KEY)).status,
		).toBe(400)
		expect((await publishedRequest(registrationBody, env.FABRIKA_BUILDER_ZEROPS_PUBLISHED_READ_KEY)).ok).toBe(false)
		expect(calls).toBe(0)
		expect(() => parseServerConfiguration({ ...env, FABRIKA_BUILDER_CHECKED_COMPILATION_KEY: runtimeKey })).toThrow()
	} finally {
		sql.sqlite.close()
		await h.close()
	}
}, 30_000)

test('private proxy artifact reader reads actual reserved allocation custody and refuses unauthorized or changed coordinates', async () => {
	const h = await connectedProduct('zerops', 'delivery', 'services-only')
	try {
		const project = connectedProjectSchema.parse(
			(await h.builder.call('create_project', {
				bindingId: h.builder.binding.id,
				name: 'Private proxy reader',
				brief: 'Reject unverified proxy custody.',
				plan: testPlan,
				definition: h.model.definition,
				idempotencyKey: 'private-proxy-reader',
			})).structuredContent,
		)
		const { projectId: _projectId, ...registration } = await h.compiler.registration(project.project.id)
		if (registration.deployment.provider !== 'zerops') throw new Error('Zerops registration required')
		const fixture = h.runtimeAllocations
		if (fixture === null) throw new Error('Actual Control runtime allocation composition required')
		const receipt = await fixture.allocate(project.project.id, project.revision.id, project.revision.digest, AbortSignal.timeout(5000))
		const { proxyArtifactBinding } = registration.deployment
		const config = hostedBuilderConfigurationSchema.parse({
			organizationId: registration.binding.organizationId,
			controlApp: 'vozka',
			controlResource: 'https://control.example.test/api/automation/rpc',
			registrations: [registration],
		})
		const key = 'private-proxy-reader-runtime-caller-key-32-bytes'
		let compositions = 0
		const control = createRuntimeAllocationHttp({
			hostedBindings: fixture.hostedBindings,
			callers: [{
				key,
				bindingId: registration.binding.id,
				appId: registration.binding.application.appId,
				env: registration.binding.application.environment,
			}],
			forbiddenKeys: [],
			allocations: async () => {
				compositions++
				return fixture.allocations
			},
		})
		const lookup = {
			bindingId: registration.binding.id,
			operationId: receipt.request.allocationId,
			revisionId: project.revision.id,
			revisionDigest: project.revision.digest,
			appId: registration.binding.application.appId,
			env: registration.binding.application.environment,
			allocationSha256: zeropsRuntimeAllocationSha256(receipt),
			proxyArtifactBinding,
		}
		let mode: 'healthy' | 'unauthorized' | 'drift' | 'oversized' = 'healthy'
		let calls = 0
		const adapters = createHttpHostedZeropsPreview({
			store: h.builder.store,
			config,
			iam: h.builder.auth.rpc,
			issuer: h.builder.auth.fixture.env.ISSUER,
			callers: [{ bindingId: registration.binding.id, origin: 'https://private-control.example.test', key }],
			provisioner: createHttpHostedRevisionProvisioner({
				origin: 'https://private-control.example.test',
				key: 'separate-private-provisioning-key-32-bytes',
			}),
			fetch: async (input, init) => {
				calls++
				const request = new Request(input, init)
				expect(request.url).toBe('https://private-control.example.test/private/runtime-preview/proxy-artifact-binding')
				expect(request.headers.get('authorization')).toBe(`Bearer ${key}`)
				expect(request.headers.get('x-fabrika-token')).toBeNull()
				expect(runtimeProxyArtifactBindingLookupSchema.parse(await request.clone().json())).toEqual(lookup)
				if (mode === 'healthy') return control.fetch(request)
				if (mode === 'unauthorized') {
					request.headers.set('authorization', 'Bearer different-private-control-runtime-key-32-bytes')
					return control.fetch(request)
				}
				if (mode === 'oversized') return Response.json({ result: proxyArtifactBinding, padding: 'x'.repeat(1_048_576) })
				return Response.json({ result: { ...proxyArtifactBinding, proxyHostname: 'foreignproxy' } })
			},
		})
		const reader = adapters.proxyArtifactBindings
		await expect(reader.resolveProxyArtifactBinding({ ...lookup, appId: 'foreign-app' }, AbortSignal.timeout(5000))).rejects.toThrow('binding changed')
		expect(calls).toBe(0)
		expect(await reader.resolveProxyArtifactBinding(lookup, AbortSignal.timeout(5000))).toEqual(proxyArtifactBinding)
		expect(compositions).toBe(1)
		mode = 'unauthorized'
		await expect(reader.resolveProxyArtifactBinding(lookup, AbortSignal.timeout(5000))).rejects.toThrow('binding changed')
		expect(compositions).toBe(1)
		mode = 'drift'
		await expect(reader.resolveProxyArtifactBinding(lookup, AbortSignal.timeout(5000))).rejects.toThrow('binding changed')
		mode = 'oversized'
		await expect(reader.resolveProxyArtifactBinding(lookup, AbortSignal.timeout(5000))).rejects.toThrow('binding changed')
		expect(calls).toBe(4)
		mode = 'healthy'
		fixture.setHostedBindings('[]')
		await expect(reader.resolveProxyArtifactBinding(lookup, AbortSignal.timeout(5000))).rejects.toThrow('binding changed')
		expect(calls).toBe(5)
	} finally {
		await h.close()
	}
}, 30_000)
