import {
	type EnrollDataAuthorityInspectionTargetInput,
	type EnrollDataAuthorityTargetInput,
	type InspectDataAuthorityEnrollmentInput,
	type InspectDataAuthorityEnrollmentResult,
	parseEnrollDataAuthorityInspectionTargetResult,
	parseInspectDataAuthorityEnrollmentResult,
} from '@fabrika/auth-core'
import type { SqlDatabase } from '@fabrika/platform'
import { PostgresDatabase } from '@fabrika/platform-node'
import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test'
import { HttpIamDataAuthorityInspectionRpc } from '../../../auth/src/data-authority-inspection-http'
import { HttpIamDataAuthorityProvisioningRpc } from '../../../auth/src/data-authority-provisioning-http'
import type { DataAuthorityRegistration } from '../data-authority-config'
import { parseDataAuthorityInspectionConfig } from '../data-authority-inspection-config'
import {
	createIamDataAuthorityInspectionRpc,
	createIamDataAuthorityProvisioningRpc,
	provisioningPolicyDigest,
	resolveEnrolledAuthorityTarget,
} from '../data-authority-provisioning'
import type { DataAuthorityProvisioningPolicy } from '../data-authority-provisioning-config'
import { DATA_AUTHORITY_INSPECTION_PATH, DATA_AUTHORITY_PROVISIONING_REGISTRATION_HEADER } from '../data-authority-provisioning-http'
import { createIamRepositories } from '../db'
import type { RequestContext } from '../env'
import { createRuntime } from '../node/runtime'
import { createFetchHandler } from '../node/server'
import { DATA_AUTHORITY_INSPECTION_LIMITS } from '../repositories/data-authority-inspection'
import { buildServices } from '../services'
import { createHarness, TestSqlDatabase } from './helpers/harness'
import { oauthFixture } from './helpers/oauth'
import { createPostgres, hasPostgres, postgresUrl, skipReason } from './helpers/postgres'

mock.module('cloudflare:workers', () => ({
	WorkerEntrypoint: class<E> {
		constructor(public readonly ctx: RequestContext, public readonly env: E) {}
	},
}))
const { IamDataAuthorityProvisioning, IamDataAuthorityInspection, Propustka, IamDataAuthority } = await import('../index')
if (!hasPostgres) console.warn(`data-authority-inspection.test.ts ${skipReason}`)

for (const backend of ['sqlite', 'postgres']) {
	describe.skipIf(backend === 'postgres' && !hasPostgres)(`exact read-only enrollment inspection on ${backend}`, () => {
		let db: SqlDatabase, close: () => Promise<void>, f: Awaited<ReturnType<typeof oauthFixture>>
		let input: EnrollDataAuthorityTargetInput, inspectInput: InspectDataAuthorityEnrollmentInput
		let policy: DataAuthorityProvisioningPolicy, registration: DataAuthorityRegistration
		let rpc: ReturnType<typeof createIamDataAuthorityProvisioningRpc>, worker: InstanceType<typeof IamDataAuthorityProvisioning>
		let narrow: InstanceType<typeof IamDataAuthorityInspection>
		let http: ReturnType<typeof createFetchHandler>, sdk: HttpIamDataAuthorityInspectionRpc
		const provisioner = { registrationId: 'provisioner', secret: 'operator-provisioner-credential-not-inspector' }
		const caller = { registrationId: 'candidate-inspector', secret: 'px_operator-inspection-credential-not-data' }
		beforeEach(async () => {
			if (backend === 'sqlite') {
				const harness = createHarness()
				db = new TestSqlDatabase(harness.sqlite)
				close = async () => harness.sqlite.close()
			} else {
				if (postgresUrl === null) throw new Error('Missing Postgres configuration')
				const fixture = await createPostgres('iam_inspection')
				const pool = PostgresDatabase.connect(postgresUrl, { max: 2, connection: { search_path: fixture.schema } })
				db = pool
				close = async () => {
					await pool.close()
					await fixture.close()
				}
			}
			f = await oauthFixture(createIamRepositories(db))
			f.env.DB = db
			registration = {
				registrationId: 'trusted-data',
				secret: 'operator-data-credential-not-inspection',
				appId: 'builder',
				environment: 'preview',
				sources: [{ app: 'builder', audience: 'builder' }],
				targets: [],
				integrations: [],
				maxDispatchSeconds: 600,
				maxDispatchAttempts: 3,
			}
			policy = {
				...provisioner,
				dataRegistrationId: registration.registrationId,
				appId: registration.appId,
				environment: registration.environment,
				publishedSource: { sourceBindingId: 'approved-source', registrationSha256: 'a'.repeat(64) },
				constraintsDigest: 'b'.repeat(64),
				sources: registration.sources,
				permissions: [{ action: 'project.write', scope: { type: 'project', value: 'alpha' } }],
			}
			input = {
				requestId: 'immutable-compilation',
				dataRegistrationId: registration.registrationId,
				publishedSource: policy.publishedSource,
				target: {
					appId: registration.appId,
					environment: registration.environment,
					datasetId: 'fresh-dataset',
					revisionId: 'compiled-revision',
					actionId: 'read-health',
					constraintsDigest: policy.constraintsDigest,
				},
				permissions: policy.permissions,
				metadata: { actionModelDigest: 'c'.repeat(64) },
			}
			inspectInput = {
				dataRegistrationId: input.dataRegistrationId,
				publishedSource: input.publishedSource,
				target: input.target,
				source: { app: 'builder', audience: 'builder' },
			}
			configure()
			rpc = createIamDataAuthorityProvisioningRpc(f.env)
			const ctx = { waitUntil: (_task: Promise<unknown>) => {} }, instance: unknown = Reflect.construct(IamDataAuthorityProvisioning, [ctx, f.env])
			if (!(instance instanceof IamDataAuthorityProvisioning)) throw new Error('Missing native provisioning entrypoint')
			worker = instance
			const inspection: unknown = Reflect.construct(IamDataAuthorityInspection, [ctx, f.env])
			if (!(inspection instanceof IamDataAuthorityInspection)) throw new Error('Missing native inspection entrypoint')
			narrow = inspection
			http = createFetchHandler({ env: f.env, ctx, config: { port: 0, rpcKey: 'generic-key', proxyKey: 'proxy-key' }, shutdown: async () => {} })
			sdk = new HttpIamDataAuthorityInspectionRpc({ origin: f.env.ISSUER, fetch: async (url, init) => http(new Request(url, init)) })
		})
		afterEach(async () => close())
		function configure() {
			f.env.DATA_AUTHORITY_CONFIG = JSON.stringify([registration])
			f.env.DATA_AUTHORITY_PROVISIONING_CONFIG = JSON.stringify([policy])
			f.env.DATA_AUTHORITY_INSPECTION_CONFIG = JSON.stringify([{ ...caller, targets: [inspectInput] }])
		}
		function configureDynamic() {
			policy.inspectionRegistrationIds = [caller.registrationId]
			configure()
			f.env.DATA_AUTHORITY_INSPECTION_CONFIG = JSON.stringify([{ ...caller, targets: [], provisioningRegistrationIds: [policy.registrationId] }])
		}
		function admission(exactInput = inspectInput, requestId = 'admit-inspection'): EnrollDataAuthorityInspectionTargetInput {
			return { requestId, inspectionRegistrationId: caller.registrationId, exactInput }
		}
		async function snapshot() {
			const tables = [
				'iam_data_authority_targets',
				'iam_data_authority_enrollments',
				'iam_data_authority_inspection_targets',
				'iam_data_authority_inspection_enrollments',
				'iam_data_authorities',
				'iam_data_authority_operations',
				'iam_data_authority_refs',
				'iam_data_authority_lock',
			]
			return Promise.all(tables.map(async table => (await db.prepare(`SELECT * FROM ${table}`).all()).results))
		}
		async function enroll() {
			expect((await rpc.enrollTarget(provisioner, input)).ok).toBe(true)
		}
		async function refused() {
			expect(await rpc.inspectEnrollment(caller, inspectInput)).toEqual({ ok: false, code: 'forbidden' })
			expect(await worker.inspectEnrollment(caller, inspectInput)).toEqual({ ok: false, code: 'forbidden' })
			expect(await sdk.inspectEnrollment(caller, inspectInput)).toEqual({ ok: false, code: 'forbidden' })
		}
		test('actual immutable metadata and live policy produce identical native/shared/HTTP DTOs without effects', async () => {
			expect(Object.hasOwn(Propustka.prototype, 'inspectEnrollment')).toBe(false)
			expect(Object.hasOwn(IamDataAuthority.prototype, 'inspectEnrollment')).toBe(false)
			await refused()
			await enroll()
			const before = await snapshot(),
				row = await f.repositories.dataAuthority.enrolledTarget(
					input.dataRegistrationId,
					input.target.datasetId,
					input.target.revisionId,
					input.target.actionId,
				)
			if (row === null) throw new Error('Missing enrolled row')
			if (input.metadata === undefined) throw new Error('Missing trusted model metadata')
			const expected: InspectDataAuthorityEnrollmentResult = {
				ok: true,
				enrollment: {
					registrationId: registration.registrationId,
					appId: input.target.appId,
					env: input.target.environment,
					datasetId: input.target.datasetId,
					revisionId: input.target.revisionId,
					actionId: input.target.actionId,
					constraintsDigest: input.target.constraintsDigest,
					actionModelDigest: input.metadata.actionModelDigest,
					iamGeneration: await provisioningPolicyDigest(policy),
					enrollmentKey: row.input_digest,
					enabled: true,
					publishedSource: policy.publishedSource,
					source: inspectInput.source,
				},
			}
			expect(await rpc.inspectEnrollment(caller, inspectInput)).toEqual(expected)
			expect(await worker.inspectEnrollment(caller, inspectInput)).toEqual(expected)
			expect(await sdk.inspectEnrollment(caller, inspectInput)).toEqual(expected)
			expect(await narrow.inspectEnrollment(caller, inspectInput)).toEqual(expected)
			const server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: http })
			try {
				expect(await new HttpIamDataAuthorityProvisioningRpc({ origin: server.url.origin }).inspectEnrollment(caller, inspectInput)).toEqual(expected)
			} finally {
				await server.stop(true)
			}
			expect(await snapshot()).toEqual(before)
			expect(await resolveEnrolledAuthorityTarget(buildServices(f.env), registration, input.target, inspectInput.source)).toMatchObject({
				enrollmentPolicyDigest: row.policy_digest,
			})
		})
		test('metadata participates in immutable enrollment identity; legacy rows remain usable but cannot certify a model', async () => {
			await enroll()
			expect(await rpc.enrollTarget(provisioner, { ...input, metadata: { actionModelDigest: 'd'.repeat(64) } })).toEqual({ ok: false, code: 'conflict' })
			await db.prepare('DELETE FROM iam_data_authority_targets').run()
			await db.prepare('DELETE FROM iam_data_authority_enrollments').run()
			const { metadata: _metadata, ...legacy } = input
			expect((await rpc.enrollTarget(provisioner, legacy)).ok).toBe(true)
			expect(await resolveEnrolledAuthorityTarget(buildServices(f.env), registration, input.target, inspectInput.source)).toBeDefined()
			await refused()
		})
		test('foreign registration/source/app/environment/dataset/revision/action/constraint coordinates refuse before any datastore access', async () => {
			await enroll()
			const before = await snapshot(), read = spyOn(db, 'prepare')
			const targets = [
				{ ...inspectInput, dataRegistrationId: 'foreign' },
				{ ...inspectInput, publishedSource: { ...inspectInput.publishedSource, sourceBindingId: 'foreign' } },
				{ ...inspectInput, publishedSource: { ...inspectInput.publishedSource, registrationSha256: 'd'.repeat(64) } },
				{ ...inspectInput, source: { ...inspectInput.source, app: 'foreign' } },
				{ ...inspectInput, source: { ...inspectInput.source, audience: 'foreign' } },
				...['appId', 'environment', 'datasetId', 'revisionId', 'actionId'].map(field => ({
					...inspectInput,
					target: { ...inspectInput.target, [field]: 'foreign' },
				})),
				{ ...inspectInput, target: { ...inspectInput.target, constraintsDigest: 'd'.repeat(64) } },
			]
			try {
				for (const target of targets) {
					expect(await worker.inspectEnrollment(caller, target)).toEqual({ ok: false, code: 'forbidden' })
					expect(await sdk.inspectEnrollment(caller, target)).toEqual({ ok: false, code: 'forbidden' })
				}
				expect(read).not.toHaveBeenCalled()
				read.mockRestore()
				expect(await snapshot()).toEqual(before)
			} finally {
				read.mockRestore()
			}
		})
		test('wrong, revoked and other-purpose credentials yield a constant refusal before parsing or reading targets', async () => {
			await enroll()
			const read = spyOn(db, 'prepare')
			const invalid = new Proxy(inspectInput, {
				get() {
					throw new Error('Caller-controlled target must not be read')
				},
			})
			try {
				for (const secret of ['wrong', provisioner.secret, registration.secret, 'generic-key', 'proxy-key']) {
					expect(await worker.inspectEnrollment({ ...caller, secret }, invalid)).toEqual({ ok: false, code: 'unauthenticated' })
					const response = await http(
						new Request(f.env.ISSUER + DATA_AUTHORITY_INSPECTION_PATH, {
							method: 'POST',
							headers: {
								authorization: `Bearer ${secret}`,
								[DATA_AUTHORITY_PROVISIONING_REGISTRATION_HEADER]: caller.registrationId,
								'content-type': 'application/json',
							},
							body: '{bad',
						}),
					)
					expect(response.status).toBe(401)
					expect(parseInspectDataAuthorityEnrollmentResult(await response.json())).toEqual({ ok: false, code: 'unauthenticated' })
				}
				f.env.DATA_AUTHORITY_INSPECTION_CONFIG = '[]'
				expect(await worker.inspectEnrollment(caller, invalid)).toEqual({ ok: false, code: 'unauthenticated' })
				expect(read).not.toHaveBeenCalled()
			} finally {
				read.mockRestore()
			}
		})
		test('live policy changes, disabled sources, revoked keys and deleted rows never fall back to a static target', async () => {
			await enroll()
			for (const change of ['policy', 'permissions', 'source', 'registration-source', 'key', 'removed']) {
				configure()
				if (change === 'policy') f.env.DATA_AUTHORITY_PROVISIONING_CONFIG = JSON.stringify([{ ...policy, constraintsDigest: 'd'.repeat(64) }])
				if (change === 'permissions') {
					f.env.DATA_AUTHORITY_PROVISIONING_CONFIG = JSON.stringify([{
						...policy,
						permissions: [{ action: 'project.read', scope: { type: 'project', value: 'alpha' } }],
					}])
				}
				if (change === 'source') {
					f.env.DATA_AUTHORITY_PROVISIONING_CONFIG = JSON.stringify([{ ...policy, sources: [{ app: 'foreign', audience: 'foreign' }] }])
				}
				if (change === 'registration-source') {
					f.env.DATA_AUTHORITY_CONFIG = JSON.stringify([{ ...registration, sources: [{ app: 'foreign', audience: 'foreign' }] }])
				}
				if (change === 'key') {
					f.env.DATA_AUTHORITY_PROVISIONING_CONFIG = JSON.stringify([{ ...policy, secret: 'rotated-provisioning-key-invalidates-policy' }])
				}
				if (change === 'removed') f.env.DATA_AUTHORITY_PROVISIONING_CONFIG = '[]'
				const before = await snapshot()
				await refused()
				expect(await snapshot()).toEqual(before)
			}
			configure()
			await db.prepare('DELETE FROM iam_data_authority_targets').run()
			f.env.DATA_AUTHORITY_CONFIG = JSON.stringify([{
				...registration,
				targets: [{ ...input.target, permissions: policy.permissions, appId: undefined, environment: undefined }],
			}])
			await refused()
		})
		test('tampered stored metadata cannot echo a caller pin as verified live evidence', async () => {
			await enroll()
			await db.prepare('UPDATE iam_data_authority_targets SET target_json = ?').bind(
				JSON.stringify({ target: input.target, metadata: { actionModelDigest: 'd'.repeat(64) } }),
			).run()
			await refused()
		})
		test('arrays, extra proof fields and over-limit streams fail closed with no writes', async () => {
			await enroll()
			const before = await snapshot()
			for (const body of [[], { ...inspectInput, iamGeneration: 'd'.repeat(64) }, { ...inspectInput, target: [] }, { ...inspectInput, source: [] }]) {
				const response = await http(
					new Request(f.env.ISSUER + DATA_AUTHORITY_INSPECTION_PATH, {
						method: 'POST',
						headers: {
							authorization: `Bearer ${caller.secret}`,
							[DATA_AUTHORITY_PROVISIONING_REGISTRATION_HEADER]: caller.registrationId,
							'content-type': 'application/json',
						},
						body: JSON.stringify(body),
					}),
				)
				expect(response.status).toBe(400)
				expect(parseInspectDataAuthorityEnrollmentResult(await response.json())).toEqual({ ok: false, code: 'invalid_input' })
			}
			const stream = new ReadableStream<Uint8Array>({
				start(controller) {
					controller.enqueue(new TextEncoder().encode(' '.repeat(65537)))
					controller.close()
				},
			})
			const response = await http(
				new Request(f.env.ISSUER + DATA_AUTHORITY_INSPECTION_PATH, {
					method: 'POST',
					headers: {
						authorization: `Bearer ${caller.secret}`,
						[DATA_AUTHORITY_PROVISIONING_REGISTRATION_HEADER]: caller.registrationId,
						'content-type': 'application/json',
					},
					body: stream,
				}),
			)
			expect(response.status).toBe(413)
			expect(await snapshot()).toEqual(before)
		})
		test('inspection and enrollment credentials cannot be configured for the other purpose', async () => {
			await enroll()
			f.env.DATA_AUTHORITY_INSPECTION_CONFIG = JSON.stringify([{ ...caller, secret: provisioner.secret, targets: [inspectInput] }])
			expect(() => buildServices(f.env)).toThrow('IAM inspection requires a separate credential')
			expect(await worker.inspectEnrollment({ ...caller, secret: provisioner.secret }, inspectInput)).toEqual({ ok: false, code: 'unavailable' })
			expect(await worker.enrollTarget(provisioner, input)).toEqual({ ok: false, code: 'unavailable' })
		})
		test('exact and padded admin collisions reject shared Worker and Bun assembly before database, ports or authority effects', async () => {
			configureDynamic()
			const before = await snapshot(), read = spyOn(db, 'prepare'), batch = spyOn(db, 'batch')
			const connect = spyOn(PostgresDatabase, 'connect').mockImplementation(() => {
				throw new Error('Database pool opened before configuration refusal')
			})
			const listen = spyOn(Bun, 'serve'), log = spyOn(console, 'error').mockImplementation(() => {})
			const ctx = { waitUntil: (_task: Promise<unknown>) => {} }, instance: unknown = Reflect.construct(Propustka, [ctx, f.env])
			if (!(instance instanceof Propustka)) throw new Error('Missing native IAM entrypoint')
			try {
				for (const adminKey of [caller.secret, `  ${caller.secret}  `, `\t${caller.secret}\n`]) {
					f.env.FABRIKA_IAM_PROVISIONING_KEY = adminKey
					expect(() => buildServices(f.env)).toThrow('IAM inspection requires a separate credential')
					expect(() =>
						createRuntime({
							FABRIKA_IAM_DATABASE_URL: 'postgres://unused',
							ISSUER: f.env.ISSUER,
							ENVIRONMENT: f.env.ENVIRONMENT,
							FABRIKA_IAM_OIDC_ENABLED: 'false',
							FABRIKA_IAM_PASSWORD_ENABLED: 'true',
							FABRIKA_IAM_PROVISIONING_KEY: adminKey,
							FABRIKA_IAM_DATA_AUTHORITY_CONFIG: f.env.DATA_AUTHORITY_CONFIG,
							FABRIKA_IAM_DATA_AUTHORITY_PROVISIONING_CONFIG: f.env.DATA_AUTHORITY_PROVISIONING_CONFIG,
							FABRIKA_IAM_DATA_AUTHORITY_INSPECTION_CONFIG: f.env.DATA_AUTHORITY_INSPECTION_CONFIG,
						})
					).toThrow('IAM inspection requires a separate credential')
					expect(await worker.enrollTarget(provisioner, input)).toEqual({ ok: false, code: 'unavailable' })
					expect(await worker.enrollInspectionTarget(provisioner, admission())).toEqual({ ok: false, code: 'unavailable' })
					expect(await narrow.inspectEnrollment(caller, inspectInput)).toEqual({ ok: false, code: 'unavailable' })
					for (const fetch of [http, (request: Request) => instance.fetch(request)]) {
						const request = new Request(`${f.env.ISSUER}/admin/apps/foreign-app/schema`, {
							method: 'PUT',
							headers: { authorization: `Bearer ${caller.secret}`, 'content-type': 'application/json' },
							body: JSON.stringify({ actions: [{ action: 'foreign.write' }], scopes: [], roles: {} }),
						})
						expect((await fetch(request)).status).toBe(500)
						expect(request.bodyUsed).toBe(false)
					}
				}
				expect(read).not.toHaveBeenCalled()
				expect(batch).not.toHaveBeenCalled()
				expect(connect).not.toHaveBeenCalled()
				expect(listen).not.toHaveBeenCalled()
			} finally {
				read.mockRestore()
				batch.mockRestore()
				connect.mockRestore()
				listen.mockRestore()
				log.mockRestore()
			}
			expect(await snapshot()).toEqual(before)
			expect((await db.prepare('SELECT * FROM app_actions WHERE app = ?').bind('foreign-app').all()).results).toEqual([])
		})
		test('shared and Bun configuration refuse inspection collisions with data, provisioner and source refresh keys before resource access', () => {
			configureDynamic()
			const refresh = {
				registrationId: 'source-refresh',
				secret: 'distinct-source-refresh-credential-only',
				sourceApps: ['builder'],
				targetApp: 'vozka',
				resource: 'https://vozka.example.test/api/automation/rpc',
				targets: [{ action: 'deploy.trigger', target: { appId: 'builder', env: 'preview' } }],
				maxTokenSeconds: 300,
			}
			const read = spyOn(db, 'prepare'),
				connect = spyOn(PostgresDatabase, 'connect').mockImplementation(() => {
					throw new Error('Database pool opened before configuration refusal')
				})
			try {
				for (const secret of [registration.secret, provisioner.secret, refresh.secret]) {
					f.env.DELEGATION_REFRESH_CONFIG = JSON.stringify([refresh])
					f.env.DATA_AUTHORITY_INSPECTION_CONFIG = JSON.stringify([{
						...caller,
						secret,
						targets: [],
						provisioningRegistrationIds: [policy.registrationId],
					}])
					expect(() => buildServices(f.env)).toThrow('IAM inspection requires a separate credential')
					expect(() =>
						createRuntime({
							FABRIKA_IAM_DATABASE_URL: 'postgres://unused',
							ISSUER: f.env.ISSUER,
							ENVIRONMENT: f.env.ENVIRONMENT,
							FABRIKA_IAM_OIDC_ENABLED: 'false',
							FABRIKA_IAM_PASSWORD_ENABLED: 'true',
							FABRIKA_IAM_DATA_AUTHORITY_CONFIG: f.env.DATA_AUTHORITY_CONFIG,
							FABRIKA_IAM_DATA_AUTHORITY_PROVISIONING_CONFIG: f.env.DATA_AUTHORITY_PROVISIONING_CONFIG,
							FABRIKA_IAM_DATA_AUTHORITY_INSPECTION_CONFIG: f.env.DATA_AUTHORITY_INSPECTION_CONFIG,
							FABRIKA_IAM_DELEGATION_REFRESH_CONFIG: f.env.DELEGATION_REFRESH_CONFIG,
						})
					).toThrow('IAM inspection requires a separate credential')
				}
				expect(read).not.toHaveBeenCalled()
				expect(connect).not.toHaveBeenCalled()
			} finally {
				read.mockRestore()
				connect.mockRestore()
			}
		})
		test('distinct padded admin key preserves actual automatic admission and narrow reads while the reader cannot administer a foreign app', async () => {
			configureDynamic()
			const adminKey = 'px_distinct-global-admin-credential-not-reader'
			f.env.FABRIKA_IAM_PROVISIONING_KEY = `  ${adminKey}  `
			expect(buildServices(f.env).config.dataAuthorityInspection?.[0]?.secret).toBe(caller.secret)
			const tasks: Promise<unknown>[] = [],
				ctx = {
					waitUntil: (task: Promise<unknown>) => {
						tasks.push(task)
					},
				}
			const handler = createFetchHandler({
				env: f.env,
				ctx,
				config: { port: 0, rpcKey: 'distinct-rpc', proxyKey: 'distinct-proxy' },
				shutdown: async () => {},
			})
			const server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: handler })
			try {
				const provision = new HttpIamDataAuthorityProvisioningRpc({ origin: server.url.origin })
				const inspect = new HttpIamDataAuthorityInspectionRpc({ origin: server.url.origin })
				expect((await provision.enrollTarget(provisioner, input)).ok).toBe(true)
				const enrolled = await provision.enrollInspectionTarget(provisioner, admission())
				expect(enrolled.ok).toBe(true)
				if (!enrolled.ok) throw new Error('Missing actual inspection admission')
				expect(await inspect.inspectEnrollment(caller, inspectInput)).toEqual(enrolled)
				const schema = { actions: [{ action: 'foreign.write' }], scopes: [], roles: {} }
				const request = (secret: string) =>
					new Request(`${server.url.origin}/admin/apps/foreign-app/schema`, {
						method: 'PUT',
						headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json' },
						body: JSON.stringify(schema),
					})
				expect((await fetch(request(caller.secret))).status).toBe(401)
				expect((await db.prepare('SELECT * FROM app_actions WHERE app = ?').bind('foreign-app').all()).results).toEqual([])
				const instance: unknown = Reflect.construct(Propustka, [ctx, f.env])
				if (!(instance instanceof Propustka)) throw new Error('Missing native IAM entrypoint')
				expect((await instance.fetch(request(caller.secret))).status).toBe(401)
				expect((await fetch(request(adminKey))).status).toBe(200)
				expect((await db.prepare('SELECT action FROM app_actions WHERE app = ?').bind('foreign-app').all()).results).toEqual([{
					action: 'foreign.write',
				}])
				expect(await narrow.inspectEnrollment(caller, inspectInput)).toEqual(enrolled)
			} finally {
				await Promise.all(tasks)
				await server.stop(true)
			}
		})
		test('read outages expose only the bounded unavailable code and cannot mutate custody', async () => {
			await enroll()
			const before = await snapshot(),
				read = spyOn(db, 'prepare').mockImplementation(() => {
					throw new Error(caller.secret)
				})
			try {
				expect(await worker.inspectEnrollment(caller, inspectInput)).toEqual({ ok: false, code: 'unavailable' })
				expect(await sdk.inspectEnrollment(caller, inspectInput)).toEqual({ ok: false, code: 'unavailable' })
				read.mockRestore()
				expect(await snapshot()).toEqual(before)
			} finally {
				read.mockRestore()
			}
		})
		test('operator ceilings authorize exact new revisions automatically, while native/kernel/HTTP readers expose no mutations', async () => {
			configureDynamic()
			await enroll()
			await refused()
			const result = await worker.enrollInspectionTarget(provisioner, admission())
			expect(result.ok).toBe(true)
			if (!result.ok) throw new Error('Missing automatic inspection enrollment')
			const before = await snapshot()
			expect(Object.keys(createIamDataAuthorityInspectionRpc(f.env))).toEqual(['inspectEnrollment'])
			expect(Object.getOwnPropertyNames(IamDataAuthorityInspection.prototype).sort()).toEqual(['constructor', 'inspectEnrollment'])
			expect(Object.getOwnPropertyNames(HttpIamDataAuthorityInspectionRpc.prototype).sort()).toEqual(['constructor', 'inspectEnrollment'])
			expect(await narrow.inspectEnrollment(caller, inspectInput)).toEqual(result)
			expect(await sdk.inspectEnrollment(caller, inspectInput)).toEqual(result)
			expect(await snapshot()).toEqual(before)
			const next = {
				...input,
				requestId: 'new-compiled-revision',
				target: { ...input.target, datasetId: 'new-dataset', revisionId: 'new-revision' },
				metadata: { actionModelDigest: 'd'.repeat(64) },
			}
			const exactInput = { ...inspectInput, target: next.target }
			expect((await rpc.enrollTarget(provisioner, next)).ok).toBe(true)
			expect(await sdk.inspectEnrollment(caller, exactInput)).toEqual({ ok: false, code: 'forbidden' })
			const transport = new HttpIamDataAuthorityProvisioningRpc({ origin: f.env.ISSUER, fetch: async (url, init) => http(new Request(url, init)) })
			const nextResult = await transport.enrollInspectionTarget(provisioner, admission(exactInput, 'admit-new-revision'))
			expect(nextResult.ok).toBe(true)
			if (!nextResult.ok) throw new Error('Missing new revision permission')
			expect(nextResult.enrollment.actionModelDigest).toBe(next.metadata.actionModelDigest)
			expect(nextResult.enrollment.enrollmentKey).not.toBe(result.enrollment.enrollmentKey)
			expect(await sdk.inspectEnrollment(caller, exactInput)).toEqual(nextResult)
		})
		test('inspection credentials cannot enroll themselves or call a mutation route on the narrow surface', async () => {
			configureDynamic()
			await enroll()
			const before = await snapshot(), read = spyOn(db, 'prepare')
			try {
				const invalid = new Proxy(admission(), {
					get() {
						throw new Error('Must authenticate first')
					},
				})
				expect(await worker.enrollInspectionTarget(caller, invalid)).toEqual({ ok: false, code: 'unauthenticated' })
				expect(await worker.enrollInspectionTarget({ ...provisioner, secret: caller.secret }, invalid)).toEqual({ ok: false, code: 'unauthenticated' })
				expect(read).not.toHaveBeenCalled()
			} finally {
				read.mockRestore()
			}
			for (const method of ['enrollTarget', 'enrollInspectionTarget']) {
				const response = await http(
					new Request(`${f.env.ISSUER}/data-authority-inspection/${method}`, {
						method: 'POST',
						headers: {
							authorization: `Bearer ${caller.secret}`,
							'X-Fabrika-Data-Inspection-Registration': caller.registrationId,
							'content-type': 'application/json',
						},
						body: JSON.stringify(admission()),
					}),
				)
				expect(response.status).toBe(404)
			}
			expect(await snapshot()).toEqual(before)
		})
		test('unapproved reader/source/binding/app/constraints cannot cause automatic permission writes', async () => {
			configureDynamic()
			await enroll()
			const before = await snapshot()
			const attempts = [
				{ ...admission(), inspectionRegistrationId: 'foreign-reader' },
				admission({ ...inspectInput, dataRegistrationId: 'foreign-data' }),
				admission({ ...inspectInput, publishedSource: { ...inspectInput.publishedSource, sourceBindingId: 'foreign' } }),
				admission({ ...inspectInput, publishedSource: { ...inspectInput.publishedSource, registrationSha256: 'e'.repeat(64) } }),
				admission({ ...inspectInput, source: { app: 'foreign', audience: 'foreign' } }),
				...['appId', 'environment', 'datasetId', 'revisionId', 'actionId'].map(field =>
					admission({ ...inspectInput, target: { ...inspectInput.target, [field]: 'foreign' } })
				),
				admission({ ...inspectInput, target: { ...inspectInput.target, constraintsDigest: 'e'.repeat(64) } }),
			]
			for (const attempt of attempts) expect(await worker.enrollInspectionTarget(provisioner, attempt)).toEqual({ ok: false, code: 'forbidden' })
			expect(await snapshot()).toEqual(before)
		})
		test('automatic admission needs both reciprocal operator registries and actual immutable model custody', async () => {
			configureDynamic()
			await enroll()
			f.env.DATA_AUTHORITY_INSPECTION_CONFIG = JSON.stringify([{ ...caller, targets: [inspectInput] }])
			expect(await worker.enrollInspectionTarget(provisioner, admission())).toEqual({ ok: false, code: 'forbidden' })
			configureDynamic()
			const before = await snapshot()
			await db.prepare('UPDATE iam_data_authority_targets SET target_json = ?').bind(JSON.stringify(input.target)).run()
			expect(await worker.enrollInspectionTarget(provisioner, admission())).toEqual({ ok: false, code: 'forbidden' })
			expect((await db.prepare('SELECT * FROM iam_data_authority_inspection_targets').all()).results).toHaveLength(0)
			expect((await db.prepare('SELECT * FROM iam_data_authority_inspection_enrollments').all()).results).toHaveLength(0)
			expect(before).toHaveLength(8)
		})
		test('exact concurrent retries converge and conflicting request identities never mint a second permission', async () => {
			configureDynamic()
			await enroll()
			const results = await Promise.all(Array.from({ length: 12 }, () => rpc.enrollInspectionTarget(provisioner, admission())))
			expect(results.every(result => result.ok)).toBe(true)
			expect((await db.prepare('SELECT * FROM iam_data_authority_inspection_targets').all()).results).toHaveLength(1)
			expect((await db.prepare('SELECT * FROM iam_data_authority_inspection_enrollments').all()).results).toHaveLength(1)
			const next = { ...input, requestId: 'new-target', target: { ...input.target, revisionId: 'different-revision' } }
			expect((await rpc.enrollTarget(provisioner, next)).ok).toBe(true)
			expect(await rpc.enrollInspectionTarget(provisioner, admission({ ...inspectInput, target: next.target }))).toEqual({ ok: false, code: 'conflict' })
			expect(await sdk.inspectEnrollment(caller, { ...inspectInput, target: next.target })).toEqual({ ok: false, code: 'forbidden' })
		})
		test('policy/key/reader changes invalidate dynamic grants, including attempts to restore access through a static fallback', async () => {
			configureDynamic()
			await enroll()
			expect((await rpc.enrollInspectionTarget(provisioner, admission())).ok).toBe(true)
			for (const change of ['policy', 'reader', 'source', 'key', 'removed']) {
				configureDynamic()
				if (change === 'policy') f.env.DATA_AUTHORITY_PROVISIONING_CONFIG = JSON.stringify([{ ...policy, inspectionRegistrationIds: ['foreign-reader'] }])
				if (change === 'reader') f.env.DATA_AUTHORITY_INSPECTION_CONFIG = JSON.stringify([{ ...caller, targets: [inspectInput] }])
				if (change === 'source') {
					f.env.DATA_AUTHORITY_PROVISIONING_CONFIG = JSON.stringify([{ ...policy, sources: [{ app: 'foreign', audience: 'foreign' }] }])
				}
				if (change === 'key') {
					f.env.DATA_AUTHORITY_PROVISIONING_CONFIG = JSON.stringify([{ ...policy, secret: 'rotated-provisioner-credential-invalidates-policy' }])
				}
				if (change === 'removed') f.env.DATA_AUTHORITY_PROVISIONING_CONFIG = '[]'
				const before = await snapshot()
				await refused()
				expect(await snapshot()).toEqual(before)
			}
			configureDynamic()
			f.env.DATA_AUTHORITY_INSPECTION_CONFIG = JSON.stringify([{
				...caller,
				secret: 'new-inspection-private-key-distinct',
				targets: [],
				provisioningRegistrationIds: [policy.registrationId],
			}])
			expect(await sdk.inspectEnrollment(caller, inspectInput)).toEqual({ ok: false, code: 'unauthenticated' })
			expect(await sdk.inspectEnrollment({ ...caller, secret: 'new-inspection-private-key-distinct' }, inspectInput)).toEqual({
				ok: false,
				code: 'forbidden',
			})
		})
		test('tampered permission custody and request records cannot certify or rebind enrollment', async () => {
			configureDynamic()
			await enroll()
			expect((await rpc.enrollInspectionTarget(provisioner, admission())).ok).toBe(true)
			await db.prepare('UPDATE iam_data_authority_inspection_targets SET enrollment_input_digest = ?').bind('e'.repeat(64)).run()
			await refused()
			expect(await rpc.enrollInspectionTarget(provisioner, admission())).toEqual({ ok: false, code: 'forbidden' })
		})
		test('permission and receipt quotas are atomic; recorded retries survive full admission', async () => {
			configureDynamic()
			await enroll()
			const limits = { ...DATA_AUTHORITY_INSPECTION_LIMITS }
			try {
				DATA_AUTHORITY_INSPECTION_LIMITS.deployment = 0
				expect(await rpc.enrollInspectionTarget(provisioner, admission())).toEqual({ ok: false, code: 'quota' })
				expect((await db.prepare('SELECT * FROM iam_data_authority_inspection_enrollments').all()).results).toHaveLength(0)
				DATA_AUTHORITY_INSPECTION_LIMITS.deployment = limits.deployment
				expect((await rpc.enrollInspectionTarget(provisioner, admission())).ok).toBe(true)
				DATA_AUTHORITY_INSPECTION_LIMITS.deployment = 0
				expect((await rpc.enrollInspectionTarget(provisioner, admission())).ok).toBe(true)
			} finally {
				Object.assign(DATA_AUTHORITY_INSPECTION_LIMITS, limits)
			}
		})
		test('request/permission batches roll back together on late SQL failure', async () => {
			configureDynamic()
			await enroll()
			const before = await snapshot()
			const batch = db.batch.bind(db),
				fail = spyOn(db, 'batch').mockImplementation(statements => batch([...statements, db.prepare('SELECT * FROM missing_inspection_admission_table')]))
			try {
				expect(await rpc.enrollInspectionTarget(provisioner, admission())).toEqual({ ok: false, code: 'unavailable' })
			} finally {
				fail.mockRestore()
			}
			expect(await snapshot()).toEqual(before)
			expect((await rpc.enrollInspectionTarget(provisioner, admission())).ok).toBe(true)
		})
	})
}

test('inspection startup config rejects arrays, wildcard scope and extra properties', () => {
	for (
		const value of [
			[{ registrationId: 'inspector', secret: 'a'.repeat(32), targets: [] }],
			[{ registrationId: 'inspector', secret: 'a'.repeat(32), targets: [[]] }],
			[{ registrationId: 'inspector', secret: ' '.repeat(64), targets: [], provisioningRegistrationIds: ['provisioner'] }],
			[{ registrationId: 'inspector', secret: `  ${'a'.repeat(64)}  `, targets: [], provisioningRegistrationIds: ['provisioner'] }],
			[{ registrationId: '*', secret: 'a'.repeat(32), targets: [{}] }],
			{ targets: [] },
		]
	) {
		expect(() => parseDataAuthorityInspectionConfig(JSON.stringify(value))).toThrow('Invalid DATA_AUTHORITY_INSPECTION_CONFIG')
	}
})

test('Bun startup attaches the inspection configuration and refuses generic transport key reuse', async () => {
	const source = {
		FABRIKA_IAM_DATABASE_URL: 'postgres://unused',
		ISSUER: 'http://localhost:18191',
		ENVIRONMENT: 'local',
		FABRIKA_IAM_OIDC_ENABLED: 'false',
		FABRIKA_IAM_PASSWORD_ENABLED: 'true',
		FABRIKA_IAM_DATA_AUTHORITY_INSPECTION_CONFIG: '[]',
	}
	const runtime = createRuntime(source)
	try {
		expect(runtime.env.DATA_AUTHORITY_INSPECTION_CONFIG).toBe('[]')
		expect(buildServices(runtime.env).config.dataAuthorityInspection).toEqual([])
	} finally {
		await runtime.shutdown()
	}
	expect(() => createRuntime({ ...source, FABRIKA_IAM_DATA_AUTHORITY_INSPECTION_CONFIG: '[{}]' })).toThrow('Invalid DATA_AUTHORITY_INSPECTION_CONFIG')
	const secret = 'private-inspector-credential-only-not-generic'
	const config = JSON.stringify([{
		registrationId: 'inspector',
		secret,
		targets: [{
			dataRegistrationId: 'data',
			publishedSource: { sourceBindingId: 'source', registrationSha256: 'a'.repeat(64) },
			target: {
				appId: 'app',
				environment: 'preview',
				datasetId: 'dataset',
				revisionId: 'revision',
				actionId: 'action',
				constraintsDigest: 'b'.repeat(64),
			},
			source: { app: 'app', audience: 'app' },
		}],
	}])
	const distinct = createRuntime({
		...source,
		FABRIKA_IAM_DATA_AUTHORITY_INSPECTION_CONFIG: config,
		FABRIKA_IAM_PROVISIONING_KEY: '  px_distinct-admin-for-valid-startup  ',
		FABRIKA_IAM_RPC_KEY: 'distinct-management-transport-credential',
		FABRIKA_IAM_PROXY_KEY: 'distinct-proxy-transport-credential',
		FABRIKA_IAM_DELEGATION_KEY: 'distinct-delegation-transport-credential',
	})
	try {
		expect(buildServices(distinct.env).config.dataAuthorityInspection?.[0]?.secret).toBe(secret)
	} finally {
		await distinct.shutdown()
	}
	const connect = spyOn(PostgresDatabase, 'connect').mockImplementation(() => {
			throw new Error('Database pool opened before configuration refusal')
		}),
		listen = spyOn(Bun, 'serve')
	try {
		for (const key of ['FABRIKA_IAM_RPC_KEY', 'FABRIKA_IAM_PROXY_KEY', 'FABRIKA_IAM_DELEGATION_KEY']) {
			expect(() => createRuntime({ ...source, FABRIKA_IAM_DATA_AUTHORITY_INSPECTION_CONFIG: config, [key]: secret })).toThrow(
				'IAM inspection requires a separate credential',
			)
		}
		expect(connect).not.toHaveBeenCalled()
		expect(listen).not.toHaveBeenCalled()
	} finally {
		connect.mockRestore()
		listen.mockRestore()
	}
})
