import { type AccessTokenClaims, buildResourceAccessClaims, type IssueKeyInput, PROXY_TOKEN_HEADER, uuidv7 } from '@fabrika/auth-core'
import type { SqlDatabase } from '@fabrika/platform'
import { PostgresDatabase } from '@fabrika/platform-node'
import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import { TokenVerifier } from '../../../auth/src/verify'
import {
	createGeneratedDataClient,
	createGeneratedDataEntrypoint,
	createIamDataAuthorizer,
	createTrustedCandidateHealthFrontdoor,
	createTrustedFrontdoor,
	DataService,
	type FrontdoorOptions,
	type GeneratedRuntimeInput,
} from '../../../data-core/src'
import { cursorKey, equipmentCreate, equipmentDefinition, query } from '../../../data-core/src/__tests__/sql-harness'
import { compileDefinitionInstall } from '../../../data-core/src/sql-schema'
import { createIamDataAuthorityRpc } from '../data-authority'
import { createIamRepositories } from '../db'
import { createIamRpc } from '../rpc'
import { hashToken } from '../secret'
import { getSigner } from '../signing'
import { createHarness, TestSqlDatabase } from './helpers/harness'
import { oauthFixture } from './helpers/oauth'
import { createPostgres, hasPostgres, postgresUrl, skipReason } from './helpers/postgres'

if (!hasPostgres) console.warn(`runtime-probe-source.test.ts ${skipReason}`)

for (const backend of ['sqlite', 'postgres']) {
	describe.skipIf(backend === 'postgres' && !hasPostgres)(`operator-issued runtime probe source on ${backend}`, () => {
		const cleanup: (() => Promise<void>)[] = []
		afterEach(async () => {
			for (const close of cleanup.splice(0)) await close()
		})
		async function fixture() {
			let db: SqlDatabase
			const audits: Promise<unknown>[] = []
			if (backend === 'sqlite') {
				const harness = createHarness()
				db = new TestSqlDatabase(harness.sqlite)
				cleanup.push(async () => {
					await Promise.all(audits)
					harness.sqlite.close()
				})
			} else {
				if (postgresUrl === null) throw new Error('Missing Postgres configuration')
				const schema = await createPostgres('runtime_probe_source')
				const pool = PostgresDatabase.connect(postgresUrl, { max: 2, connection: { search_path: schema.schema } })
				db = pool
				cleanup.push(async () => {
					await Promise.all(audits)
					await pool.close()
					await schema.close()
				})
			}
			const f = await oauthFixture(createIamRepositories(db))
			f.env.DB = db
			const definition = equipmentDefinition(), action = definition.actions[0]
			if (action === undefined) throw new Error('Missing sealed health action')
			action.mode = 'read'
			action.permission = 'equipment.health.read'
			action.transitionIds = []
			action.access = action.access.map(access => ({ ...access, operations: ['read'], writeFields: [], where: { all: [] } }))
			definition.workflows = []
			const access = action.access[0]
			if (access === undefined) throw new Error('Missing health access')
			const app = 'operator-probe-target', scope = { type: 'project', value: uuidv7() }
			const binding = {
				projectId: scope.value,
				appId: app,
				environment: 'preview',
				datasetId: uuidv7(),
				revisionId: uuidv7(),
				generation: 'a'.repeat(64),
				constraintsDigest: 'b'.repeat(64),
				executionFence: 1,
				scope,
			}
			const install = await compileDefinitionInstall({ definition, dialect: backend === 'sqlite' ? 'sqlite' : 'postgres', ...binding })
			await db.batch(install.statements.map(statement => db.prepare(statement.text).bind(...statement.values)))
			const registration = { registrationId: 'operator-probe-data', secret: 'distinct-probe-data-registration-private-key' }
			f.env.DATA_AUTHORITY_CONFIG = JSON.stringify([{
				...registration,
				appId: app,
				environment: binding.environment,
				sources: [{ app, audience: app }],
				targets: [{
					datasetId: binding.datasetId,
					revisionId: binding.revisionId,
					actionId: action.id,
					constraintsDigest: binding.constraintsDigest,
					permissions: [{ action: action.permission, scope }],
				}],
				integrations: [],
				maxDispatchSeconds: 300,
				maxDispatchAttempts: 1,
			}])
			const issuerCredential = `px_operator-assembly-only-${uuidv7()}`
			f.env.FABRIKA_IAM_PROVISIONING_KEY = issuerCredential
			const iam = createIamRpc(f.env, {
				waitUntil: task => {
					audits.push(task)
				},
			})
			const expiresAt = Math.floor(Date.now() / 1000) + 600
			const issuerInput: IssueKeyInput = {
				app,
				credential: issuerCredential,
				requestId: uuidv7(),
				service: { label: 'Dedicated sealed read-health probe', permissions: [action.permission], scope },
				expiresAt,
			}
			const issued = await iam.issueKey(issuerInput)
			if (!issued.ok || issued.principalId === undefined) throw new Error('Operator service issuance failed')
			const principalId = issued.principalId
			const minted = await iam.mintFromKey({ app, key: issued.token, requestId: uuidv7() })
			if (!minted.ok) throw new Error('App-bound service mint failed')
			const verifier = new TokenVerifier(iam, f.env.ISSUER, app)
			const data = new DataService({
				database: db,
				binding,
				definition,
				operatorPolicy: { owner: 'any', scopes: [scope], entityAccess: action.access },
				cursorKey: await cursorKey(),
				integrations: [],
				authorizer: createIamDataAuthorizer(createIamDataAuthorityRpc(f.env), registration),
			})
			await data.initializeCustody()
			const open = () => data.open({ sourceApp: app, sourceAudience: app, sourceJwt: minted.token, readOnly: true, requestId: uuidv7() }, action.id, {})
			const healthQuery = query(access.entityId, access.readFields.slice(0, 1))
			const generated: GeneratedRuntimeInput[] = []
			const client = (input: GeneratedRuntimeInput) =>
				createGeneratedDataClient({
					invocationId: input.invocation.id,
					capability: input.invocation.capability,
					transport: createGeneratedDataEntrypoint(data),
				})
			const frontdoorOptions: FrontdoorOptions = {
				definition,
				routes: [{ path: '/sealed-read-health', method: 'GET', actionId: action.id }, {
					path: '/sealed-read-health',
					method: 'HEAD',
					actionId: action.id,
				}],
				sourceApp: app,
				sourceAudience: app,
				allowedOrigins: [],
				dataService: data,
				verifier: {
					async verify(token) {
						const result = await verifier.verify(token)
						return result.ok ? result.claims : null
					},
				},
				runtime: {
					async invoke(input) {
						generated.push(input)
						return Response.json(await client(input).query(healthQuery))
					},
				},
			}
			const request = (token = minted.token, method = 'GET') =>
				new Request('https://candidate.invalid/sealed-read-health', {
					method,
					headers: { [PROXY_TOKEN_HEADER]: token },
				})
			return {
				f,
				db,
				iam,
				issued,
				principalId,
				minted,
				verifier,
				data,
				binding,
				definition,
				action,
				app,
				scope,
				issuerInput,
				open,
				healthQuery,
				frontdoorOptions,
				generated,
				client,
				request,
			}
		}
		test('existing operator service issuance stores only the hash and mints the exact app, permission, scope, expiry and live provenance', async () => {
			const h = await fixture()
			const credential = await h.f.repositories.credentials.getCredentialById(h.issued.id)
			expect(credential).toMatchObject({
				token_hash: await hashToken(h.issued.token),
				app: h.app,
				principal_id: h.issued.principalId,
				expires_at: h.issuerInput.expiresAt,
			})
			const grants =
				(await h.db.prepare('SELECT app, permissions, scope_type, scope_value, expires_at FROM grants WHERE principal_id = ?').bind(h.issued.principalId)
					.all()).results
			expect(grants).toEqual([{
				app: h.app,
				permissions: JSON.stringify([h.action.permission]),
				scope_type: h.scope.type,
				scope_value: h.scope.value,
				expires_at: h.issuerInput.expiresAt,
			}])
			const verified = await h.verifier.verify(h.minted.token)
			expect(verified.ok).toBe(true)
			if (!verified.ok) throw new Error('Actual source verification failed')
			expect(verified.claims).toMatchObject({
				app: h.app,
				aud: h.app,
				ptype: 'service',
				sub: h.issued.principalId,
				authentication: { kind: 'credential', credentialId: h.issued.id },
				perms: [{ action: h.action.permission, scope: h.scope, source: 'grant' }],
			})
			expect(h.minted.expiresAt).toBeLessThanOrEqual(h.issuerInput.expiresAt ?? 0)
			const opened = await h.open()
			expect(
				(await h.data.execute({
					version: 1,
					capability: opened.capability,
					requestId: uuidv7(),
					command: { type: 'query', query: h.healthQuery },
				})).type,
			).toBe('query')
			await h.data.close(opened.invocationId, 'completed')
		})
		test('private candidate service reads through generated DATA and closes custody; ordinary frontdoor still rejects it', async () => {
			const h = await fixture()
			const frontdoor = createTrustedCandidateHealthFrontdoor(h.frontdoorOptions)
			const response = await frontdoor.fetch(h.request())
			expect(response.status).toBe(200)
			expect(await response.json()).toMatchObject({ type: 'query', page: { rows: [], count: 0, next: null } })
			const input = h.generated[0]
			if (input === undefined) throw new Error('Missing generated read')
			expect(input.action.id).toBe(h.action.id)
			expect(Array.from(input.request.headers.keys())).toEqual([])
			expect((await h.db.prepare('SELECT actor_id, state FROM data_invocations').all()).results)
				.toEqual([{ actor_id: h.issued.principalId, state: 'completed' }])
			await expect(h.client(input).query(h.healthQuery)).rejects.toMatchObject({ code: 'forbidden' })
			expect((await frontdoor.fetch(h.request(h.minted.token, 'HEAD'))).status).toBe(200)
			expect((await createTrustedFrontdoor(h.frontdoorOptions).fetch(h.request())).status).toBe(403)
			expect(h.generated).toHaveLength(2)
		})
		test('private candidate rejects signed foreign coordinates, wrong principal types, noncredential provenance and forged tokens before DATA', async () => {
			const h = await fixture()
			const frontdoor = createTrustedCandidateHealthFrontdoor(h.frontdoorOptions)
			const verified = await h.verifier.verify(h.minted.token)
			if (!verified.ok) throw new Error('Missing actual service claims')
			const signer = await getSigner(h.f.env)
			const { ptype: _ptype, authentication: _authentication, ...anonymous } = verified.claims
			const invalid: AccessTokenClaims[] = [
				{ ...verified.claims, app: 'foreign-app' },
				{ ...verified.claims, aud: 'foreign-audience' },
				{ ...verified.claims, iss: 'https://foreign-issuer.invalid' },
				{ ...verified.claims, exp: Math.floor(Date.now() / 1000) - 1 },
				{ ...verified.claims, ptype: 'user' },
				{ ...anonymous, authentication: verified.claims.authentication },
				{ ...verified.claims, authentication: { kind: 'session', sessionId: h.f.sessionId } },
				{ ...verified.claims, authentication: { kind: 'legacy' } },
				{ ...verified.claims, authentication: { kind: 'capability', tokenId: uuidv7() } },
				{ ...verified.claims, authentication: undefined },
			]
			const resourceClaims: AccessTokenClaims[] = []
			for (const kind of ['oauth', 'delegation']) {
				resourceClaims.push(buildResourceAccessClaims({
					iss: h.f.env.ISSUER,
					app: h.app,
					resource: 'https://candidate.invalid/resource',
					subject: h.principalId,
					type: kind === 'oauth' ? 'user' : 'service',
					label: 'Noncredential service witness',
					permissions: [{ action: h.action.permission, scope: h.scope, source: 'grant' }],
					issuedAt: verified.claims.iat,
					expiresAt: verified.claims.exp,
					clientId: kind === 'oauth' ? 'https://client.invalid/metadata.json' : 'fabrika:builder',
					scopes: [h.action.permission],
					tokenId: uuidv7(),
					authentication: kind === 'oauth'
						? { kind: 'oauth', clientId: 'https://client.invalid/metadata.json', grantId: uuidv7(), scopes: [h.action.permission], downstream: [] }
						: {
							kind: 'delegation',
							delegationId: uuidv7(),
							sourceApp: 'builder',
							source: { kind: 'credential', credentialId: h.issued.id },
							targets: [{ action: h.action.permission, target: { appId: h.app, env: h.binding.environment } }],
						},
				}))
			}
			const calls = spyOn(h.data, 'open')
			try {
				for (const claims of invalid) expect((await frontdoor.fetch(h.request(await signer.sign(claims)))).status).toBe(403)
				const resource = 'https://candidate.invalid/resource'
				const resourceVerifier = new TokenVerifier(h.iam, h.f.env.ISSUER, { kind: 'resource', app: h.app, resource })
				const resourceFrontdoor = createTrustedCandidateHealthFrontdoor({
					...h.frontdoorOptions,
					sourceAudience: resource,
					verifier: {
						async verify(token) {
							const result = await resourceVerifier.verify(token)
							return result.ok ? result.claims : null
						},
					},
				})
				for (const claims of resourceClaims) {
					const token = await signer.sign(claims)
					expect((await resourceVerifier.verify(token)).ok).toBe(true)
					expect((await resourceFrontdoor.fetch(h.request(token))).status).toBe(403)
				}
				const segments = h.minted.token.split('.')
				segments[1] = Buffer.from(JSON.stringify({ ...verified.claims, sub: uuidv7() })).toString('base64url')
				expect((await frontdoor.fetch(h.request(segments.join('.')))).status).toBe(403)
				await h.f.repositories.grants.createGrant({
					principalId: h.f.principal.id,
					app: h.app,
					permissions: [h.action.permission],
					scopeType: h.scope.type,
					scopeValue: h.scope.value,
				})
				const user = await h.iam.mintToken({ app: h.app, session: h.f.sessionToken, requestId: uuidv7() })
				if (!user.ok) throw new Error('Missing user witness')
				expect((await frontdoor.fetch(h.request(user.token))).status).toBe(403)
				expect(calls).not.toHaveBeenCalled()
				expect(h.generated).toHaveLength(0)
			} finally {
				calls.mockRestore()
			}
		})
		test('private candidate rechecks live credential custody during generated DATA reads and cancels on revocation', async () => {
			const h = await fixture()
			h.frontdoorOptions.runtime = {
				async invoke(input) {
					h.generated.push(input)
					await h.f.repositories.credentials.revokeCredential(h.issued.id)
					return Response.json(await h.client(input).query(h.healthQuery))
				},
			}
			expect((await createTrustedCandidateHealthFrontdoor(h.frontdoorOptions).fetch(h.request())).status).toBe(403)
			expect(h.generated).toHaveLength(1)
			expect((await h.db.prepare('SELECT state FROM data_invocations').all()).results).toEqual([{ state: 'cancelled' }])
		})
		for (
			const state of [
				'revoked',
				'expired',
				'principal-disabled',
				'principal-type-drift',
				'credential-principal-drift',
				'credential-app-drift',
				'wrong-scope',
				'write-only',
			]
		) {
			test(`private candidate denies ${state} in live IAM despite a valid signed service JWT`, async () => {
				const h = await fixture()
				const frontdoor = createTrustedCandidateHealthFrontdoor(h.frontdoorOptions)
				if (state === 'revoked') await h.f.repositories.credentials.revokeCredential(h.issued.id)
				else if (state === 'expired') {
					await h.db.prepare('UPDATE credentials SET expires_at = ? WHERE id = ?').bind(Math.floor(Date.now() / 1000) - 1, h.issued.id).run()
				} else if (state === 'principal-disabled') {
					await h.db.prepare('UPDATE principals SET disabled_at = ? WHERE id = ?').bind(Math.floor(Date.now() / 1000), h.issued.principalId).run()
				} else if (state === 'principal-type-drift') {
					await h.db.prepare('UPDATE principals SET type = ? WHERE id = ?').bind('user', h.issued.principalId).run()
				} else if (state === 'credential-principal-drift') {
					await h.db.prepare('UPDATE credentials SET principal_id = ? WHERE id = ?').bind(h.f.principal.id, h.issued.id).run()
				} else if (state === 'credential-app-drift') {
					await h.db.prepare('UPDATE credentials SET app = ? WHERE id = ?').bind('foreign-app', h.issued.id).run()
				} else if (state === 'wrong-scope') {
					await h.db.prepare('UPDATE grants SET scope_value = ? WHERE principal_id = ?').bind(uuidv7(), h.issued.principalId).run()
				} else {await h.db.prepare('UPDATE grants SET permissions = ? WHERE principal_id = ?').bind(
						JSON.stringify(['equipment.write']),
						h.issued.principalId,
					).run()}
				expect((await h.verifier.verify(h.minted.token)).ok).toBe(true)
				expect((await frontdoor.fetch(h.request())).status).toBe(403)
				expect(h.generated).toHaveLength(0)
				expect((await h.db.prepare('SELECT id FROM data_invocations').all()).results).toEqual([])
			})
		}
		test('private candidate forbids POST and generated mutation even when the service has an additional write grant', async () => {
			const h = await fixture()
			await h.f.repositories.grants.createGrant({
				principalId: h.principalId,
				app: h.app,
				permissions: ['equipment.write'],
				scopeType: h.scope.type,
				scopeValue: h.scope.value,
			})
			const minted = await h.iam.mintFromKey({ app: h.app, key: h.issued.token, requestId: uuidv7() })
			if (!minted.ok) throw new Error('Missing broader service witness')
			h.frontdoorOptions.runtime = {
				async invoke(input) {
					h.generated.push(input)
					const command = equipmentCreate()
					if (command.type !== 'mutate') throw new Error('Missing mutation fixture')
					return Response.json(await h.client(input).mutate(command))
				},
			}
			const frontdoor = createTrustedCandidateHealthFrontdoor(h.frontdoorOptions)
			expect((await frontdoor.fetch(h.request(minted.token, 'POST'))).status).toBe(404)
			expect(h.generated).toHaveLength(0)
			expect((await frontdoor.fetch(h.request(minted.token))).status).toBe(403)
			expect(h.generated).toHaveLength(1)
			expect((await h.db.prepare('SELECT state FROM data_invocations').all()).results).toEqual([{ state: 'cancelled' }])
		})
		test('current production frontdoor refuses the valid service identity before Data.open, while the same read action works for a real user', async () => {
			const h = await fixture(), calls = spyOn(h.data, 'open')
			const frontdoor = createTrustedFrontdoor({
				definition: h.definition,
				routes: [{ path: '/sealed-read-health', method: 'GET', actionId: h.action.id }],
				sourceApp: h.app,
				sourceAudience: h.app,
				allowedOrigins: [],
				dataService: h.data,
				verifier: {
					async verify(token) {
						const result = await h.verifier.verify(token)
						return result.ok ? result.claims : null
					},
				},
				runtime: {
					async invoke(input) {
						return Response.json(
							await h.data.execute({
								version: 1,
								capability: input.invocation.capability,
								requestId: uuidv7(),
								command: { type: 'query', query: h.healthQuery },
							}),
						)
					},
				},
			})
			const request = (token: string) => new Request('https://candidate.invalid/sealed-read-health', { headers: { [PROXY_TOKEN_HEADER]: token } })
			try {
				expect((await frontdoor.fetch(request(h.minted.token))).status).toBe(403)
				expect(calls).not.toHaveBeenCalled()
				await h.f.repositories.grants.createGrant({
					principalId: h.f.principal.id,
					app: h.app,
					permissions: [h.action.permission],
					scopeType: h.scope.type,
					scopeValue: h.scope.value,
				})
				const user = await h.iam.mintToken({ app: h.app, session: h.f.sessionToken, requestId: uuidv7() })
				if (!user.ok) throw new Error('User witness mint failed')
				expect((await frontdoor.fetch(request(user.token))).status).toBe(200)
				expect(calls).toHaveBeenCalledTimes(1)
			} finally {
				calls.mockRestore()
			}
		})
		for (const state of ['revoked', 'expired', 'grant-removed']) {
			test(`${state} live custody refuses existing signed source tokens`, async () => {
				const h = await fixture()
				if (state === 'revoked') await h.f.repositories.credentials.revokeCredential(h.issued.id)
				else if (state === 'expired') {
					await h.db.prepare('UPDATE credentials SET expires_at = ? WHERE id = ?').bind(Math.floor(Date.now() / 1000) - 1, h.issued.id).run()
				} else if (h.issued.principalId !== undefined) await h.f.repositories.grants.deleteGrantsForPrincipal(h.issued.principalId)
				expect((await h.verifier.verify(h.minted.token)).ok).toBe(true)
				await expect(h.open()).rejects.toMatchObject({ code: 'forbidden' })
				if (state !== 'grant-removed') {
					expect(await h.iam.mintFromKey({ app: h.app, key: h.issued.token, requestId: uuidv7() })).toEqual({ ok: false, reason: 'invalid_key' })
				}
			})
		}
		test('foreign apps and permission, scope, action-ID or wildcard substitution cannot widen the probe credential', async () => {
			const h = await fixture()
			expect(await h.iam.mintFromKey({ app: 'foreign-app', key: h.issued.token, requestId: uuidv7() })).toEqual({ ok: false, reason: 'invalid_key' })
			for (const permissions of [[h.action.id], ['equipment.write'], ['equipment.*'], ['*']]) {
				expect(
					await h.iam.issueKey({
						...h.issuerInput,
						credential: h.issued.token,
						requestId: uuidv7(),
						service: { label: 'Forbidden substituted grant', permissions, scope: h.scope },
					}),
				).toEqual({ ok: false, reason: 'not_allowed' })
			}
			expect(
				await h.iam.issueKey({
					...h.issuerInput,
					credential: h.issued.token,
					requestId: uuidv7(),
					service: { label: 'Foreign scope', permissions: [h.action.permission], scope: { ...h.scope, value: uuidv7() } },
				}),
			).toEqual({ ok: false, reason: 'not_allowed' })
			await h.db.prepare('UPDATE grants SET permissions = ? WHERE principal_id = ?').bind(JSON.stringify(['equipment.write']), h.issued.principalId)
				.run()
			await expect(h.open()).rejects.toMatchObject({ code: 'forbidden' })
		})
	})
}
