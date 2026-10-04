import { type DataAuthorityResult, type EnrollDataAuthorityTargetInput, parseEnrollDataAuthorityTargetResult } from '@fabrika/auth-core'
import type { SqlDatabase } from '@fabrika/platform'
import { PostgresDatabase } from '@fabrika/platform-node'
import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test'
import { createIamDataAuthorityRpc } from '../data-authority'
import type { DataAuthorityRegistration } from '../data-authority-config'
import { createIamDataAuthorityProvisioningRpc } from '../data-authority-provisioning'
import { type DataAuthorityProvisioningPolicy, parseDataAuthorityProvisioningConfig } from '../data-authority-provisioning-config'
import { DATA_AUTHORITY_PROVISIONING_PATH, DATA_AUTHORITY_PROVISIONING_REGISTRATION_HEADER } from '../data-authority-provisioning-http'
import { createIamRepositories } from '../db'
import type { RequestContext } from '../env'
import { createRuntime } from '../node/runtime'
import { createFetchHandler } from '../node/server'
import { DATA_AUTHORITY_ENROLLMENT_LIMITS } from '../repositories/data-authority'
import { buildServices } from '../services'
import { mintToken } from '../tokens'
import { createHarness, TestSqlDatabase } from './helpers/harness'
import { oauthFixture } from './helpers/oauth'
import { createPostgres, hasPostgres, postgresUrl, skipReason } from './helpers/postgres'

mock.module('cloudflare:workers', () => ({
	WorkerEntrypoint: class<E> {
		constructor(public readonly ctx: RequestContext, public readonly env: E) {}
	},
}))
const { IamDataAuthorityProvisioning, Propustka, IamDataAuthority } = await import('../index')
if (!hasPostgres) console.warn(`data-authority-provisioning.test.ts ${skipReason}`)
function authority(result: DataAuthorityResult) {
	expect(result.ok).toBe(true)
	if (!result.ok) throw new Error('Expected live authority')
	return result.authority
}
for (const backend of ['sqlite', 'postgres']) {
	describe.skipIf(backend === 'postgres' && !hasPostgres)(`private durable authority enrollment on ${backend}`, () => {
		let db: SqlDatabase, close: () => Promise<void>, f: Awaited<ReturnType<typeof oauthFixture>>
		let input: EnrollDataAuthorityTargetInput, policy: DataAuthorityProvisioningPolicy, registration: DataAuthorityRegistration
		let rpc: ReturnType<typeof createIamDataAuthorityProvisioningRpc>, data: ReturnType<typeof createIamDataAuthorityRpc>
		let worker: InstanceType<typeof IamDataAuthorityProvisioning>, http: ReturnType<typeof createFetchHandler>, sourceJwt: string
		const caller = { registrationId: 'provisioner', secret: 'operator-owned-private-provisioner-secret' }
		beforeEach(async () => {
			if (backend === 'sqlite') {
				const h = createHarness()
				db = new TestSqlDatabase(h.sqlite)
				close = async () => h.sqlite.close()
			} else {
				if (postgresUrl === null) throw new Error('Missing Postgres configuration')
				const fixture = await createPostgres('iam_enrollment'),
					pool = PostgresDatabase.connect(postgresUrl, { max: 4, connection: { search_path: fixture.schema } })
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
				secret: 'private-data-service-key-not-provisioner',
				appId: 'builder',
				environment: 'preview',
				sources: [{ app: 'builder', audience: 'builder' }],
				targets: [],
				integrations: [{ integrationId: 'mail', targetId: 'notifications' }],
				maxDispatchSeconds: 600,
				maxDispatchAttempts: 3,
			}
			policy = {
				...caller,
				dataRegistrationId: registration.registrationId,
				publishedSource: { sourceBindingId: 'approved-source', registrationSha256: 'a'.repeat(64) },
				appId: registration.appId,
				environment: registration.environment,
				constraintsDigest: 'b'.repeat(64),
				sources: registration.sources,
				permissions: [{ action: 'project.write', scope: { type: 'project', value: 'alpha' } }],
			}
			input = {
				requestId: 'compile-revision',
				dataRegistrationId: registration.registrationId,
				publishedSource: policy.publishedSource,
				target: {
					appId: 'builder',
					environment: 'preview',
					constraintsDigest: policy.constraintsDigest,
					datasetId: 'fresh-dataset',
					revisionId: 'immutable-revision',
					actionId: 'model-action',
				},
				permissions: policy.permissions,
			}
			configure()
			const minted = (await mintToken(buildServices(f.env), f.env, { app: 'builder', session: f.sessionToken, requestId: 'session-proof' })).result
			if (!minted.ok) throw new Error('Missing native session proof')
			sourceJwt = minted.token
			rpc = createIamDataAuthorityProvisioningRpc(f.env)
			data = createIamDataAuthorityRpc(f.env)
			const ctx = { waitUntil: (_task: Promise<unknown>) => {} }, instance: unknown = Reflect.construct(IamDataAuthorityProvisioning, [ctx, f.env])
			if (!(instance instanceof IamDataAuthorityProvisioning)) throw new Error('Missing provisioning entrypoint')
			worker = instance
			http = createFetchHandler({ env: f.env, ctx, config: { port: 0, rpcKey: 'generic-key', proxyKey: 'proxy-key' }, shutdown: async () => {} })
		})
		afterEach(async () => close())
		function configure() {
			f.env.DATA_AUTHORITY_CONFIG = JSON.stringify([registration])
			f.env.DATA_AUTHORITY_PROVISIONING_CONFIG = JSON.stringify([policy])
		}
		function establish() {
			return data.establish({ registrationId: registration.registrationId, secret: registration.secret }, {
				requestId: 'invocation',
				sourceApp: 'builder',
				sourceAudience: 'builder',
				sourceJwt,
				target: input.target,
			})
		}
		function request(body: unknown = input, secret = caller.secret) {
			return new Request(`${f.env.ISSUER}${DATA_AUTHORITY_PROVISIONING_PATH}`, {
				method: 'POST',
				headers: {
					'content-type': 'application/json',
					authorization: `Bearer ${secret}`,
					[DATA_AUTHORITY_PROVISIONING_REGISTRATION_HEADER]: caller.registrationId,
				},
				body: JSON.stringify(body),
			})
		}
		async function rows() {
			return (await db.prepare('SELECT * FROM iam_data_authority_targets').all()).results
		}
		test('private Worker/HTTP enrollment enables live establishment, refresh and separate dispatch without changing immutable rows', async () => {
			expect(Object.hasOwn(Propustka.prototype, 'enrollTarget')).toBe(false)
			expect(Object.hasOwn(IamDataAuthority.prototype, 'enrollTarget')).toBe(false)
			expect(await establish()).toEqual({ ok: false, code: 'forbidden' })
			expect((await worker.enrollTarget(caller, input)).ok).toBe(true)
			const response = await http(request()), value: unknown = await response.json()
			expect(response.status).toBe(200)
			expect(parseEnrollDataAuthorityTargetResult(value)?.ok).toBe(true)
			const initial = await rows(), snapshot = authority(await establish())
			const refresh = { requestId: 'refresh', authorityRef: snapshot.authorityRef, target: input.target }
			const dataCaller = { registrationId: registration.registrationId, secret: registration.secret }
			expect(authority(await data.refresh(dataCaller, refresh))).toEqual(snapshot)
			const child = authority(
				await data.prepareDispatch(dataCaller, {
					...refresh,
					operationId: 'operation',
					eventId: 'event',
					integrationId: 'mail',
					targetId: 'notifications',
					payloadDigest: 'c'.repeat(64),
					expiresAt: Math.floor(Date.now() / 1000) + 100,
					maxAttempts: 2,
				}),
			)
			expect(child.expiresAt).toBeGreaterThan(snapshot.expiresAt)
			expect(await rows()).toEqual(initial)
			await f.repositories.sessions.revokeSessionById(f.sessionId)
			expect(await data.refresh(dataCaller, refresh)).toEqual({ ok: false, code: 'forbidden' })
		})
		test('32 exact retries converge; conflicting target or request coordinates never rebind permissions', async () => {
			const results = await Promise.all(Array.from({ length: 32 }, () => rpc.enrollTarget(caller, input)))
			expect(results.every((result) => result.ok)).toBe(true)
			expect((await rows()).length).toBe(1)
			const initial = await rows()
			expect(await rpc.enrollTarget(caller, { ...input, target: { ...input.target, revisionId: 'other' } })).toEqual({ ok: false, code: 'conflict' })
			policy.permissions.push({ action: 'project.read', scope: { type: 'project', value: 'alpha' } })
			configure()
			expect(await rpc.enrollTarget(caller, { ...input, requestId: 'retry', permissions: policy.permissions })).toEqual({ ok: false, code: 'conflict' })
			expect(await rows()).toEqual(initial)
		})
		test('competing request identities commit exactly one immutable target and receipt', async () => {
			const attempts = Array.from({ length: 16 }, (_, index) => ({ ...input, target: { ...input.target, revisionId: `revision-${index}` } }))
			const results = await Promise.all(attempts.map((attempt) => rpc.enrollTarget(caller, attempt)))
			expect(results.filter((result) => result.ok).length).toBe(1)
			expect(results.filter((result) => !result.ok && result.code === 'conflict').length).toBe(15)
			expect((await rows()).length).toBe(1)
			expect((await db.prepare('SELECT * FROM iam_data_authority_enrollments').all()).results.length).toBe(1)
		})
		test('competing permissions for one exact target cannot merge or overwrite the winner', async () => {
			policy.permissions = [{ action: 'project.*', scope: null }]
			configure()
			const attempts = ['alpha', 'beta'].map((value) => ({
				...input,
				requestId: `scope-${value}`,
				permissions: [{ action: 'project.write', scope: { type: 'project', value } }],
			}))
			const results = await Promise.all(attempts.map((attempt) => rpc.enrollTarget(caller, attempt)))
			expect(results.filter((result) => result.ok).length).toBe(1)
			expect(results.filter((result) => !result.ok && result.code === 'conflict').length).toBe(1)
			expect((await rows()).length).toBe(1)
			expect((await db.prepare('SELECT * FROM iam_data_authority_enrollments').all()).results.length).toBe(1)
		})
		test('operator wildcard ceilings permit only concrete enrollments; new live grants cannot widen their snapshots', async () => {
			policy.permissions = [{ action: 'project.*', scope: null }]
			configure()
			expect((await rpc.enrollTarget(caller, input)).ok).toBe(true)
			expect(await rpc.enrollTarget(caller, { ...input, permissions: policy.permissions })).toEqual({ ok: false, code: 'invalid_input' })
			const initial = await rows(), first = authority(await establish())
			await f.repositories.grants.createGrant({
				principalId: f.principal.id,
				app: 'builder',
				permissions: ['project.read'],
				scopeType: 'project',
				scopeValue: 'beta',
			})
			const rebuilt = createIamDataAuthorityProvisioningRpc({ ...f.env, REPOSITORIES: createIamRepositories(db) })
			expect((await rebuilt.enrollTarget(caller, { ...input, requestId: 'new-retry' })).ok).toBe(true)
			expect(await rows()).toEqual(initial)
			const retried = authority(await establish())
			expect(retried.permissions).toEqual(first.permissions)
			expect(retried.expiresAt).toBe(first.expiresAt)
			expect(retried.authorityGeneration).toBe(first.authorityGeneration)
		})
		for (const bucket of ['deployment', 'registration', 'receipts', 'provisionerReceipts']) {
			test(`${bucket} admission remains bounded under concurrent publication; recorded retries still succeed`, async () => {
				const original = { ...DATA_AUTHORITY_ENROLLMENT_LIMITS }
				if (bucket === 'deployment') DATA_AUTHORITY_ENROLLMENT_LIMITS.deployment = 2
				if (bucket === 'registration') DATA_AUTHORITY_ENROLLMENT_LIMITS.registration = 2
				if (bucket === 'receipts') DATA_AUTHORITY_ENROLLMENT_LIMITS.receipts = 2
				if (bucket === 'provisionerReceipts') DATA_AUTHORITY_ENROLLMENT_LIMITS.provisionerReceipts = 2
				try {
					const attempts = Array.from(
						{ length: 6 },
						(_, index) => ({ ...input, requestId: `publish-${index}`, target: { ...input.target, revisionId: `revision-${index}` } }),
					)
					const results = await Promise.all(attempts.map((attempt) => rpc.enrollTarget(caller, attempt)))
					expect(results.filter((result) => result.ok).length).toBe(2)
					expect(results.filter((result) => !result.ok && result.code === 'quota').length).toBe(4)
					expect((await rows()).length).toBe(2)
					expect((await db.prepare('SELECT * FROM iam_data_authority_enrollments').all()).results.length).toBe(2)
					for (const [index, result] of results.entries()) {
						const attempt = attempts[index]
						if (result.ok && attempt !== undefined) expect((await rpc.enrollTarget(caller, attempt)).ok).toBe(true)
					}
				} finally {
					Object.assign(DATA_AUTHORITY_ENROLLMENT_LIMITS, original)
				}
			})
		}
		test('static targets remain usable without a provisioning policy; they cannot replace revoked enrolled coordinates', async () => {
			expect((await rpc.enrollTarget(caller, input)).ok).toBe(true)
			const staticTarget = {
				datasetId: 'static-dataset',
				revisionId: input.target.revisionId,
				actionId: input.target.actionId,
				constraintsDigest: input.target.constraintsDigest,
				permissions: input.permissions,
			}
			registration.targets = [staticTarget]
			configure()
			f.env.DATA_AUTHORITY_PROVISIONING_CONFIG = undefined
			const dataCaller = { registrationId: registration.registrationId, secret: registration.secret }
			expect(
				authority(
					await data.establish(dataCaller, {
						requestId: 'static',
						sourceApp: 'builder',
						sourceAudience: 'builder',
						sourceJwt,
						target: { ...input.target, datasetId: 'static-dataset' },
					}),
				).permissions,
			).toEqual([{ action: 'project.write', scope: { type: 'project', value: 'alpha' } }])
			registration.targets.push({ ...staticTarget, datasetId: input.target.datasetId })
			f.env.DATA_AUTHORITY_CONFIG = JSON.stringify([registration])
			expect(await establish()).toEqual({ ok: false, code: 'forbidden' })
		})
		test('invocation source coordinates are pinned independently from publication identity', async () => {
			registration.sources = [{ app: 'builder', audience: 'builder' }, { app: 'builder', audience: f.authorization.resource }]
			policy.sources = [{ app: 'builder', audience: f.authorization.resource }]
			configure()
			expect((await rpc.enrollTarget(caller, input)).ok).toBe(true)
			expect(await establish()).toEqual({ ok: false, code: 'forbidden' })
			const forged = { ...input, sources: registration.sources }
			expect(await rpc.enrollTarget(caller, forged)).toEqual({ ok: false, code: 'invalid_input' })
		})
		for (const change of ['sourceBindingId', 'registrationSha256', 'appId', 'environment', 'constraintsDigest', 'permissions']) {
			test(`${change} cannot exceed the operator enrollment ceiling`, async () => {
				const changed = { ...input, publishedSource: { ...input.publishedSource }, target: { ...input.target } }
				if (change === 'sourceBindingId') changed.publishedSource.sourceBindingId = 'foreign'
				if (change === 'registrationSha256') changed.publishedSource.registrationSha256 = 'd'.repeat(64)
				if (change === 'appId') changed.target.appId = 'foreign'
				if (change === 'environment') changed.target.environment = 'prod'
				if (change === 'constraintsDigest') changed.target.constraintsDigest = 'd'.repeat(64)
				if (change === 'permissions') changed.permissions = [{ action: 'project.write', scope: { type: 'project', value: 'beta' } }]
				expect(await rpc.enrollTarget(caller, changed)).toEqual({ ok: false, code: 'forbidden' })
				expect(await rows()).toEqual([])
			})
		}
		for (const change of ['removed', 'sources', 'permissions', 'publication', 'secret', 'constraints', 'environment', 'app']) {
			test(`policy ${change} disables persisted targets and revokes existing snapshots`, async () => {
				expect((await rpc.enrollTarget(caller, input)).ok).toBe(true)
				const snapshot = authority(await establish()), initial = await rows()
				if (change === 'sources') policy.sources = [{ app: 'builder', audience: 'foreign' }]
				if (change === 'permissions') policy.permissions = [{ action: 'project.read', scope: { type: 'project', value: 'alpha' } }]
				if (change === 'publication') policy.publishedSource = { ...policy.publishedSource, sourceBindingId: 'foreign' }
				if (change === 'secret') policy.secret = 'rotated-provisioner-operator-secret-32-chars'
				if (change === 'constraints') policy.constraintsDigest = 'd'.repeat(64)
				if (change === 'environment') policy.environment = 'prod'
				if (change === 'app') policy.appId = 'foreign'
				configure()
				if (change === 'removed') f.env.DATA_AUTHORITY_PROVISIONING_CONFIG = undefined
				expect(await establish()).toEqual({ ok: false, code: 'forbidden' })
				expect(
					await data.refresh({ registrationId: registration.registrationId, secret: registration.secret }, {
						requestId: 'refresh',
						authorityRef: snapshot.authorityRef,
						target: input.target,
					}),
				).toEqual({ ok: false, code: 'forbidden' })
				expect(await rows()).toEqual(initial)
			})
		}
		test('data-service/generic secrets and body credentials cannot enroll; missing policy closes the HTTP surface', async () => {
			for (const secret of [registration.secret, 'generic-key', 'wrong']) expect((await http(request({ ...input, caller }, secret))).status).toBe(401)
			expect((await http(request({ ...input, caller }))).status).toBe(400)
			policy.secret = registration.secret
			configure()
			expect(await rpc.enrollTarget({ ...caller, secret: registration.secret }, input)).toEqual({ ok: false, code: 'unauthenticated' })
			f.env.DATA_AUTHORITY_PROVISIONING_CONFIG = undefined
			expect((await http(request())).status).toBe(404)
			expect(await rows()).toEqual([])
		})
		test('HTTP rejects actual oversized bytes, invalid encoding, unknown fields and alternate paths without redirects or cookies', async () => {
			const headers = {
				authorization: `Bearer ${caller.secret}`,
				[DATA_AUTHORITY_PROVISIONING_REGISTRATION_HEADER]: caller.registrationId,
				'content-type': 'application/json',
			}
			for (const body of ['{', new Uint8Array([0xff]), JSON.stringify({ ...input, actorId: 'forged' })]) {
				const response = await http(new Request(`${f.env.ISSUER}${DATA_AUTHORITY_PROVISIONING_PATH}`, { method: 'POST', headers, body }))
				expect(response.status).toBe(400)
				expect(response.headers.has('location')).toBe(false)
				expect(response.headers.has('set-cookie')).toBe(false)
			}
			expect(
				(await http(
					new Request(`${f.env.ISSUER}${DATA_AUTHORITY_PROVISIONING_PATH}`, {
						method: 'POST',
						headers: { ...headers, 'content-length': '1' },
						body: 'x'.repeat(65537),
					}),
				)).status,
			).toBe(413)
			expect((await http(new Request(`${f.env.ISSUER}${DATA_AUTHORITY_PROVISIONING_PATH}`))).status).toBe(405)
			expect(
				(await http(new Request(`${f.env.ISSUER}/data-authority-provisioning/other`, { method: 'POST', headers, body: JSON.stringify(input) }))).status,
			).toBe(404)
			expect(
				(await http(
					new Request(`${f.env.ISSUER}${DATA_AUTHORITY_PROVISIONING_PATH}`, {
						method: 'POST',
						headers: { ...headers, 'content-type': 'text/plain' },
						body: JSON.stringify(input),
					}),
				)).status,
			).toBe(400)
			expect(await rows()).toEqual([])
		})
		test('invalid provisioning configuration refuses both transports before database access', async () => {
			f.env.DATA_AUTHORITY_PROVISIONING_CONFIG = JSON.stringify([{ ...policy, untrustedField: 'forged' }])
			const read = spyOn(db, 'prepare')
			try {
				expect(await worker.enrollTarget(caller, input)).toEqual({ ok: false, code: 'unavailable' })
				expect((await http(request())).status).toBe(503)
				expect(read).not.toHaveBeenCalled()
			} finally {
				read.mockRestore()
			}
		})
		test('authenticated stalled enrollment bodies hit the five-second deadline and cancel without writes', async () => {
			let cancelled = false
			const stream = new ReadableStream<Uint8Array>({
				cancel() {
					cancelled = true
				},
			})
			const response = await http(
				new Request(`${f.env.ISSUER}${DATA_AUTHORITY_PROVISIONING_PATH}`, {
					method: 'POST',
					headers: {
						authorization: `Bearer ${caller.secret}`,
						[DATA_AUTHORITY_PROVISIONING_REGISTRATION_HEADER]: caller.registrationId,
						'content-type': 'application/json',
					},
					body: stream,
				}),
			)
			expect(response.status).toBe(503)
			const value: unknown = await response.json()
			expect(parseEnrollDataAuthorityTargetResult(value)).toEqual({ ok: false, code: 'unavailable' })
			expect(cancelled).toBe(true)
			expect(await rows()).toEqual([])
		}, 10000)
		test('late SQL failure rolls back both target and request receipt, and outages expose only bounded codes', async () => {
			const original = db.prepare.bind(db),
				stub = spyOn(db, 'prepare').mockImplementation((sql) =>
					sql.startsWith('INSERT INTO iam_data_authority_enrollments')
						? original("INSERT INTO iam_data_authority_lock (id, witness) VALUES (1, 'rollback')")
						: original(sql)
				)
			try {
				expect(await rpc.enrollTarget(caller, input)).toEqual({ ok: false, code: 'unavailable' })
			} finally {
				stub.mockRestore()
			}
			expect(await rows()).toEqual([])
			expect((await db.prepare('SELECT * FROM iam_data_authority_enrollments').all()).results).toEqual([])
			expect((await rpc.enrollTarget(caller, input)).ok).toBe(true)
		})
		test('configuration rejects unknown fields and malformed ceiling permissions', () => {
			expect(parseDataAuthorityProvisioningConfig(JSON.stringify([policy]))).toEqual([policy])
			for (
				const invalid of [{ ...policy, actorId: 'forged' }, { ...policy, secret: 'short' }, {
					...policy,
					permissions: [{ action: 'project.write', scope: {} }],
				}]
			) {
				expect(() => parseDataAuthorityProvisioningConfig(JSON.stringify([invalid]))).toThrow('Invalid DATA_AUTHORITY_PROVISIONING_CONFIG')
			}
		})
	})
}

test('Bun maps the explicit provisioning config without generating or reusing the data-service key', async () => {
	const config = '[]'
	const runtime = createRuntime({
		FABRIKA_IAM_DATABASE_URL: 'postgres://postgres:postgres@127.0.0.1:1/iam',
		ENVIRONMENT: 'local',
		ISSUER: 'http://localhost:18191',
		FABRIKA_IAM_OIDC_ENABLED: 'false',
		FABRIKA_IAM_PASSWORD_ENABLED: 'true',
		FABRIKA_IAM_DATA_AUTHORITY_PROVISIONING_CONFIG: config,
	})
	try {
		expect(runtime.env.DATA_AUTHORITY_PROVISIONING_CONFIG).toBe(config)
		expect(runtime.env.DATA_AUTHORITY_CONFIG).toBeUndefined()
		expect(buildServices(runtime.env).config.dataAuthorityProvisioning).toEqual([])
	} finally {
		await runtime.shutdown()
	}
})
