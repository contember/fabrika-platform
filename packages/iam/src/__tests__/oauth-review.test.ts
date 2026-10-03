import { type DelegateAccessInput, type DelegateAccessResult, uuidv7 } from '@fabrika/auth-core'
import { type SqlDatabase } from '@fabrika/platform'
import { PostgresDatabase } from '@fabrika/platform-node'
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { createIamApp } from '../app'
import { createIamRepositories } from '../db'
import { delegateAccess } from '../delegation'
import { exchangeOAuthToken } from '../oauth'
import { DEFAULT_OAUTH_ADMISSION, parseOAuthConfig } from '../oauth-config'
import { handleOAuth } from '../oauth-http'
import { hashToken } from '../secret'
import { getSigner, verifyAccessToken } from '../signing'
import { mintFromKey, mintToken } from '../tokens'
import { createHarness, TestSqlDatabase } from './helpers/harness'
import { fetchImplementation, oauthFixture } from './helpers/oauth'
import { createPostgres, hasPostgres, postgresUrl, skipReason } from './helpers/postgres'

if (!hasPostgres) console.warn(`oauth-review.test.ts ${skipReason}`)

for (const backend of ['sqlite', 'postgres']) {
	describe.skipIf(backend === 'postgres' && !hasPostgres)(`OAuth review fixes on ${backend}`, () => {
		let db: SqlDatabase
		let f: Awaited<ReturnType<typeof oauthFixture>>
		let close: () => Promise<void>
		let restore: () => void
		let metadataResponse: () => Promise<Response>
		let metadataFetches: { url: string; redirect: string | undefined }[]

		beforeEach(async () => {
			if (backend === 'sqlite') {
				const h = createHarness()
				db = new TestSqlDatabase(h.sqlite)
				close = async () => h.sqlite.close()
			} else {
				if (postgresUrl === null) throw new Error('Postgres not configured')
				const fixture = await createPostgres('iam_oauth_review')
				const pool = PostgresDatabase.connect(postgresUrl, { connection: { search_path: fixture.schema }, max: 4 })
				db = pool
				close = async () => {
					await pool.close()
					await fixture.close()
				}
			}
			f = await oauthFixture(createIamRepositories(db))
			metadataFetches = []
			metadataResponse = async () => Response.json(f.metadata)
			const stub = spyOn(globalThis, 'fetch').mockImplementation(fetchImplementation(async (input, init) => {
				metadataFetches.push({ url: String(input), redirect: init?.redirect })
				return metadataResponse()
			}))
			restore = () => stub.mockRestore()
		})
		afterEach(async () => {
			restore?.()
			await close?.()
		})

		async function issued() {
			const approval = await f.approve()
			const token = await exchangeOAuthToken(f.services, f.env, { ...approval.exchange, grant_type: 'authorization_code' })
			if (token?.refresh_token === undefined) throw new Error('missing OAuth exchange')
			const input: DelegateAccessInput = {
				sourceApp: 'builder',
				credential: token.access_token,
				targetApp: 'control',
				resource: f.downstream.resource,
				permissions: f.downstream.permissions.filter((entry) => entry.scope.value === 'alpha'),
				targets: f.downstream.targets.filter((entry) => entry.target.appId === 'alpha'),
				requestId: uuidv7(),
			}
			return { token: { ...token, refresh_token: token.refresh_token }, input }
		}

		async function claims(result: DelegateAccessResult) {
			if (!result.ok) throw new Error('delegation failed')
			const parsed = await verifyAccessToken(await getSigner(f.env), result.token, { issuer: f.env.ISSUER })
			if (parsed === null) throw new Error('invalid delegated token')
			return { ...result, claims: parsed }
		}

		test('lost response retry and refreshed source produce one stable operation, three fresh tokens and three mint audits', async () => {
			const { token, input } = await issued()
			const first = await claims(await delegateAccess(f.services, f.env, input))
			const pendingApprovalActor = first.delegationId
			const retry = await claims(await delegateAccess(f.services, f.env, input))
			const refreshed = await exchangeOAuthToken(f.services, f.env, {
				grant_type: 'refresh_token',
				client_id: f.clientId,
				resource: f.authorization.resource,
				refresh_token: token.refresh_token,
			})
			if (refreshed === null) throw new Error('refresh failed')
			const third = await claims(await delegateAccess(f.services, f.env, { ...input, credential: refreshed.access_token }))
			expect([first.delegationId, retry.delegationId, third.delegationId]).toEqual([pendingApprovalActor, pendingApprovalActor, pendingApprovalActor])
			expect(new Set([first.claims.jti, retry.claims.jti, third.claims.jti]).size).toBe(3)
			expect((await db.prepare('SELECT id FROM iam_delegations').all()).results.length).toBe(1)
			expect((await db.prepare('SELECT jti FROM iam_delegation_mints WHERE delegation_id = ?').bind(first.delegationId).all()).results.length).toBe(3)
		})

		test('concurrent same-operation calls elect one identity and retain every fresh mint audit', async () => {
			const { input } = await issued()
			const results = await Promise.all(Array.from({ length: 8 }, () => delegateAccess(f.services, f.env, input)))
			const verified = await Promise.all(results.map(claims))
			expect(new Set(verified.map((result) => result.delegationId)).size).toBe(1)
			expect(new Set(verified.map((result) => result.claims.jti)).size).toBe(8)
			expect((await db.prepare('SELECT id FROM iam_delegations').all()).results.length).toBe(1)
			expect((await db.prepare('SELECT jti FROM iam_delegation_mints').all()).results.length).toBe(8)
		})

		test('same operation rejects otherwise-authorized changes to app, resource, action, scope or paired target', async () => {
			f.downstream.permissions.push({ action: 'deploy.read', scope: { type: 'app', value: 'alpha' } })
			f.downstream.targets.push({ action: 'deploy.read', target: { appId: 'alpha', env: 'stage' } }, {
				action: 'deploy.trigger',
				target: { appId: 'alpha', env: 'prod' },
			})
			await f.repositories.grants.createGrant({
				principalId: f.principal.id,
				app: 'control',
				permissions: ['deploy.read'],
				scopeType: 'app',
				scopeValue: 'alpha',
			})
			const resource = f.config.resources[0]
			const scope = resource?.scopeGrants[0]
			if (scope === undefined) throw new Error('missing source scope')
			for (const targetApp of ['control', 'control-alt']) {
				const targetResource = `https://${targetApp}.example.test/other`
				scope.downstream.push({ ...f.downstream, app: targetApp, resource: targetResource })
				f.config.delegationRoutes.push({ sourceApp: 'builder', sourceResource: f.authorization.resource, targetApp, resource: targetResource })
				if (targetApp !== 'control') {
					for (const appId of ['alpha', 'beta']) {
						await f.repositories.grants.createGrant({
							principalId: f.principal.id,
							app: targetApp,
							permissions: ['deploy.trigger', 'deploy.read'],
							scopeType: 'app',
							scopeValue: appId,
						})
					}
				}
			}
			const { input } = await issued()
			input.permissions = [{ action: 'deploy.trigger', scope: { type: 'app', value: 'alpha' } }]
			input.targets = [{ action: 'deploy.trigger', target: { appId: 'alpha', env: 'stage' } }]
			const first = await claims(await delegateAccess(f.services, f.env, input))
			const alternatives: DelegateAccessInput[] = [
				{ ...input, targetApp: 'control-alt', resource: 'https://control-alt.example.test/other' },
				{ ...input, resource: 'https://control.example.test/other' },
				{
					...input,
					permissions: [{ action: 'deploy.read', scope: { type: 'app', value: 'alpha' } }],
					targets: [{ action: 'deploy.read', target: { appId: 'alpha', env: 'stage' } }],
				},
				{
					...input,
					permissions: [{ action: 'deploy.trigger', scope: { type: 'app', value: 'beta' } }],
					targets: [{ action: 'deploy.trigger', target: { appId: 'beta', env: 'prod' } }],
				},
				{ ...input, targets: [{ action: 'deploy.trigger', target: { appId: 'alpha', env: 'prod' } }] },
			]
			for (const changed of alternatives) {
				expect((await delegateAccess(f.services, f.env, changed)).ok).toBe(false)
				// A distinct operation succeeds, proving this was an identity conflict rather than lost authority.
				expect((await delegateAccess(f.services, f.env, { ...changed, requestId: uuidv7() })).ok).toBe(true)
			}
			expect((await claims(await delegateAccess(f.services, f.env, input))).delegationId).toBe(first.delegationId)
		})

		test('retry reauthorizes the source ceiling, live grant and revocation, and caps its new expiry', async () => {
			const { input } = await issued()
			const first = await claims(await delegateAccess(f.services, f.env, input))
			const expiry = Math.floor(Date.now() / 1000) + 30
			await db.prepare('UPDATE grants SET expires_at = ? WHERE id = ?').bind(expiry, f.targetGrant.id).run()
			const retry = await claims(await delegateAccess(f.services, f.env, input))
			expect(retry.delegationId).toBe(first.delegationId)
			expect(retry.expiresAt <= expiry).toBe(true)
			const sourceClaims = await verifyAccessToken(await getSigner(f.env), input.credential, { issuer: f.env.ISSUER })
			if (sourceClaims?.authentication?.kind !== 'oauth') throw new Error('missing source provenance')
			const grantId = sourceClaims.authentication.grantId
			const resourceScope = f.config.resources[0]?.scopeGrants[0]
			if (resourceScope === undefined) throw new Error('missing scope')
			resourceScope.downstream = []
			expect((await delegateAccess(f.services, f.env, input)).ok).toBe(false)
			resourceScope.downstream = [f.downstream]
			await f.repositories.oauth.revokeGrant(grantId, f.principal.id)
			expect((await delegateAccess(f.services, f.env, input)).ok).toBe(false)
			expect((await db.prepare('SELECT jti FROM iam_delegation_mints').all()).results.length).toBe(2)
		})

		test('native session token remint preserves operation identity and still rejects revoked sessions', async () => {
			f.config.nativeCeilings.push({
				sourceApp: 'builder',
				principalId: f.principal.id,
				authentication: { kind: 'session', sessionId: f.sessionId },
				downstream: [f.downstream],
			})
			const input: DelegateAccessInput = {
				sourceApp: 'builder',
				credential: '',
				targetApp: 'control',
				resource: f.downstream.resource,
				permissions: f.downstream.permissions.filter((entry) => entry.scope.value === 'alpha'),
				targets: f.downstream.targets.filter((entry) => entry.target.appId === 'alpha'),
				requestId: uuidv7(),
			}
			let id: string | null = null
			for (let attempt = 0; attempt < 3; attempt++) {
				const token = await mintToken(f.services, f.env, { app: 'builder', session: f.sessionToken, requestId: uuidv7() })
				if (!token.result.ok) throw new Error('native mint failed')
				input.credential = token.result.token
				const result = await claims(await delegateAccess(f.services, f.env, input))
				id ??= result.delegationId
				expect(result.delegationId).toBe(id)
			}
			await f.repositories.sessions.revokeSessionByHash(await hashToken(f.sessionToken))
			expect((await delegateAccess(f.services, f.env, input)).ok).toBe(false)
		})

		test('opaque and reminted credential tokens share the credential operation identity and recheck revocation', async () => {
			const key = `px_${uuidv7()}`
			const credentialId = await f.repositories.credentials.createCredential({
				tokenHash: await hashToken(key),
				label: 'Native builder',
				principalId: f.principal.id,
				app: 'builder',
				issuedBy: f.principal.id,
				expiresAt: Math.floor(Date.now() / 1000) + 900,
				grants: [],
			})
			f.config.nativeCeilings.push({
				sourceApp: 'builder',
				principalId: f.principal.id,
				authentication: { kind: 'credential', credentialId },
				downstream: [f.downstream],
			})
			const input: DelegateAccessInput = {
				sourceApp: 'builder',
				credential: key,
				targetApp: 'control',
				resource: f.downstream.resource,
				permissions: f.downstream.permissions.filter((entry) => entry.scope.value === 'alpha'),
				targets: f.downstream.targets.filter((entry) => entry.target.appId === 'alpha'),
				requestId: uuidv7(),
			}
			const first = await claims(await delegateAccess(f.services, f.env, input))
			const ids = [first.claims.jti]
			for (let attempt = 0; attempt < 2; attempt++) {
				const minted = await mintFromKey(f.services, f.env, { app: 'builder', key, requestId: uuidv7() })
				if (!minted.result.ok) throw new Error('credential mint failed')
				input.credential = minted.result.token
				const retry = await claims(await delegateAccess(f.services, f.env, input))
				expect(retry.delegationId).toBe(first.delegationId)
				ids.push(retry.claims.jti)
			}
			expect(new Set(ids).size).toBe(3)
			await f.repositories.credentials.revokeCredential(credentialId)
			expect((await delegateAccess(f.services, f.env, input)).ok).toBe(false)
		})

		test('an established operation cannot remint after its live target grant is removed', async () => {
			const { input } = await issued()
			const first = await claims(await delegateAccess(f.services, f.env, input))
			await f.repositories.grants.deleteGrant(f.targetGrant.id)
			expect((await delegateAccess(f.services, f.env, input)).ok).toBe(false)
			expect((await db.prepare('SELECT id FROM iam_delegations').all()).results.map((row) => row['id'])).toEqual([first.delegationId])
			expect((await db.prepare('SELECT jti FROM iam_delegation_mints').all()).results.length).toBe(1)
		})

		function authorize(cookie: string, clientAddress: string | null) {
			return handleOAuth(
				new Request(`${f.env.ISSUER}/oauth/authorize?${new URLSearchParams(f.authorization)}`, { headers: { cookie } }),
				f.services,
				f.env,
				clientAddress,
			)
		}

		test('32 identical unauthenticated requests admit only the configured browser quota, with no orphan rows', async () => {
			const results = await Promise.all(Array.from({ length: 32 }, () => authorize('__Host-px_oauth=one-browser', '192.0.2.1')))
			expect(results.filter((result) => result.status === 302).length).toBe(DEFAULT_OAUTH_ADMISSION.browserPendingLimit)
			expect(results.filter((result) => result.status === 429).length).toBe(32 - DEFAULT_OAUTH_ADMISSION.browserPendingLimit)
			expect((await db.prepare('SELECT id FROM oauth_requests').all()).results.length).toBe(DEFAULT_OAUTH_ADMISSION.browserPendingLimit)
		})

		test('atomic client and deployment quotas hold across concurrent browsers and client coordinates', async () => {
			f.config.admission = { browserPendingLimit: 2, clientPendingLimit: 3, deploymentPendingLimit: 5 }
			const sameClient = await Promise.all(Array.from({ length: 32 }, (_, index) => authorize(`__Host-px_oauth=browser-${index}`, '192.0.2.1')))
			expect(sameClient.filter((result) => result.status === 302).length).toBe(3)
			const deployment = await Promise.all(Array.from({ length: 32 }, (_, index) => authorize(`__Host-px_oauth=other-${index}`, `192.0.2.${index + 2}`)))
			expect(deployment.filter((result) => result.status === 302).length).toBe(2)
			expect((await db.prepare('SELECT id FROM oauth_requests').all()).results.length).toBe(5)
		})

		test('denial, consent consumption and expiry release pending quota before the next insert', async () => {
			f.config.admission = { browserPendingLimit: 1, clientPendingLimit: 1, deploymentPendingLimit: 1 }
			const first = await authorize('__Host-px_oauth=one-browser', '192.0.2.1')
			expect(first.status).toBe(302)
			expect((await authorize('__Host-px_oauth=other-browser', '192.0.2.1')).status).toBe(429)
			const row = await db.prepare('SELECT id, browser_hash, csrf_hash FROM oauth_requests').first<
				{ id: string; browser_hash: string; csrf_hash: string }
			>()
			if (row === null) throw new Error('missing pending request')
			await f.repositories.oauth.denyRequest(row.id, row.browser_hash, row.csrf_hash)
			expect((await authorize('__Host-px_oauth=other-browser', '192.0.2.1')).status).toBe(302)
			await db.prepare('UPDATE oauth_requests SET expires_at = 1').run()
			const consent = await f.approve()
			expect(consent.response.status).toBe(302)
			expect((await authorize('__Host-px_oauth=other-browser', '192.0.2.1')).status).toBe(302)
			expect((await db.prepare('SELECT id FROM oauth_requests').all()).results.length).toBe(1)
		})

		test('composition uses only its trusted coordinate; spoofed forwarding headers cannot bypass admission', async () => {
			f.config.admission = { browserPendingLimit: 4, clientPendingLimit: 1, deploymentPendingLimit: 4 }
			f.env.OAUTH_CONFIG = JSON.stringify(f.config)
			const app = createIamApp({ clientAddressHeader: 'X-Fabrika-Client-Ip' })
			for (let index = 0; index < 2; index++) {
				const response = await app.fetch(
					new Request(`${f.env.ISSUER}/oauth/authorize?${new URLSearchParams(f.authorization)}`, {
						headers: {
							'X-Fabrika-Client-Ip': '192.0.2.1',
							'X-Forwarded-For': `192.0.2.${index + 2}`,
							cookie: `__Host-px_oauth=browser-${index}`,
						},
					}),
					f.env,
					{ waitUntil() {} },
				)
				expect(response.status).toBe(index === 0 ? 302 : 429)
			}
		})

		test('unknown scopes and omitted scopes without defaults redirect invalid_scope only after redirect/resource validation', async () => {
			const params = new URLSearchParams(f.authorization)
			params.set('scope', 'unknown')
			const unknown = await handleOAuth(new Request(`${f.env.ISSUER}/oauth/authorize?${params}`), f.services, f.env)
			expect(unknown.status).toBe(302)
			await expectNoAuthorizationAllocation(unknown)
			const location = unknown.headers.get('location')
			if (location === null) throw new Error('missing error redirect')
			expect(new URL(location).searchParams.get('error')).toBe('invalid_scope')
			expect(new URL(location).searchParams.get('state')).toBe(f.authorization.state)
			expect(new URL(location).searchParams.get('iss')).toBe(f.env.ISSUER)
			const resource = f.config.resources[0]
			if (resource === undefined) throw new Error('missing resource')
			resource.defaultScopes = []
			params.delete('scope')
			const omitted = await handleOAuth(new Request(`${f.env.ISSUER}/oauth/authorize?${params}`), f.services, f.env)
			expect(omitted.headers.get('location')?.includes('error=invalid_scope')).toBe(true)
			await expectNoAuthorizationAllocation(omitted)
			for (const field of ['client_id', 'redirect_uri', 'resource']) {
				const invalid = new URLSearchParams(params)
				invalid.set(field, 'https://attacker.example.test/other')
				const response = await handleOAuth(new Request(`${f.env.ISSUER}/oauth/authorize?${invalid}`), f.services, f.env)
				expect(response.status).toBe(400)
				expect(response.headers.has('location')).toBe(false)
				await expectNoAuthorizationAllocation(response)
			}
			expect(metadataFetches).toEqual([{ url: f.clientId, redirect: 'error' }])
			expect((await db.prepare('SELECT id FROM oauth_requests').all()).results.length).toBe(0)
		})

		async function expectNoAuthorizationAllocation(response: Response) {
			expect(response.headers.has('set-cookie')).toBe(false)
			expect((await db.prepare('SELECT id FROM oauth_requests').all()).results.length).toBe(0)
		}

		test('empty, duplicate and tab-malformed string scopes redirect safely with optional byte-exact state', async () => {
			for (const scope of ['', 'project.write project.write', 'project.write\tother']) {
				for (const state of [undefined, '', '  opaque\tstate  ']) {
					const params = new URLSearchParams(f.authorization)
					params.set('scope', scope)
					if (state === undefined) params.delete('state')
					else params.set('state', state)
					const response = await handleOAuth(new Request(`${f.env.ISSUER}/oauth/authorize?${params}`), f.services, f.env)
					expect(response.status).toBe(302)
					const location = response.headers.get('location')
					if (location === null) throw new Error('missing scope error redirect')
					const redirect = new URL(location)
					expect(`${redirect.origin}${redirect.pathname}`).toBe(f.redirectUri)
					expect(redirect.searchParams.get('error')).toBe('invalid_scope')
					expect(redirect.searchParams.get('state')).toBe(state ?? null)
					expect(redirect.searchParams.get('iss')).toBe(f.env.ISSUER)
					await expectNoAuthorizationAllocation(response)
				}
			}
			expect(metadataFetches).toEqual([{ url: f.clientId, redirect: 'error' }])
		})

		test('malformed scope with unregistered client, wrong redirect or wrong resource never fetches or redirects', async () => {
			for (const field of ['client_id', 'redirect_uri', 'resource']) {
				const params = new URLSearchParams(f.authorization)
				params.set('scope', 'project.write\tother')
				params.set(field, 'https://attacker.example.test/other')
				const response = await handleOAuth(new Request(`${f.env.ISSUER}/oauth/authorize?${params}`), f.services, f.env)
				expect(response.status).toBe(400)
				const body: unknown = await response.json()
				expect(body).toEqual({ error: 'invalid_request' })
				expect(response.headers.has('location')).toBe(false)
				await expectNoAuthorizationAllocation(response)
			}
			expect(metadataFetches).toEqual([])
		})

		for (const problem of ['identity', 'redirect', 'unavailable']) {
			test(`malformed scope fails without allocation when pinned metadata has ${problem} failure`, async () => {
				const registration = f.config.clients[0]
				if (registration === undefined) throw new Error('missing registration')
				registration.metadataUrl = `https://operator.example.test/metadata/${uuidv7()}`
				if (problem === 'identity') metadataResponse = async () => Response.json({ ...f.metadata, client_id: `${f.clientId}/other` })
				if (problem === 'redirect') {
					const otherRedirect = `${f.redirectUri}/other`
					registration.redirectUris.push(otherRedirect)
					metadataResponse = async () => Response.json({ ...f.metadata, redirect_uris: [otherRedirect] })
				}
				if (problem === 'unavailable') metadataResponse = async () => new Response(null, { status: 503 })
				const params = new URLSearchParams(f.authorization)
				params.set('scope', '')
				const response = await handleOAuth(new Request(`${f.env.ISSUER}/oauth/authorize?${params}`), f.services, f.env)
				expect(response.status).toBe(400)
				const body: unknown = await response.json()
				expect(body).toEqual({ error: 'invalid_request' })
				expect(response.headers.has('location')).toBe(false)
				await expectNoAuthorizationAllocation(response)
				expect(metadataFetches).toEqual([{ url: registration.metadataUrl, redirect: 'error' }])
			})
		}

		test('structural authorization errors outrank malformed scope and never fetch metadata', async () => {
			const queries: string[] = []
			for (
				const [field, value] of [
					['code_challenge', undefined],
					['code_challenge', 'bad'],
					['code_challenge_method', undefined],
					['code_challenge_method', 'plain'],
					['response_type', undefined],
					['response_type', 'token'],
					['state', 's'.repeat(2049)],
				]
			) {
				if (field === undefined) throw new Error('missing structural field')
				const params = new URLSearchParams(f.authorization)
				params.set('scope', '')
				if (value === undefined) params.delete(field)
				else params.set(field, value)
				queries.push(params.toString())
			}
			const params = new URLSearchParams(f.authorization)
			params.set('scope', '')
			queries.push(`${params}&scope=project.write`, `${params}&extra=${'x'.repeat(16_385)}`)
			for (const query of queries) {
				const response = await handleOAuth(new Request(`${f.env.ISSUER}/oauth/authorize?${query}`), f.services, f.env)
				expect(response.status).toBe(400)
				const body: unknown = await response.json()
				expect(body).toEqual({ error: 'invalid_request' })
				expect(response.headers.has('location')).toBe(false)
				await expectNoAuthorizationAllocation(response)
			}
			expect(metadataFetches).toEqual([])
		})

		test('valid omitted scope still allocates a pending request using only configured defaults', async () => {
			const params = new URLSearchParams(f.authorization)
			params.delete('scope')
			const response = await handleOAuth(new Request(`${f.env.ISSUER}/oauth/authorize?${params}`), f.services, f.env)
			expect(response.status).toBe(302)
			expect(response.headers.has('set-cookie')).toBe(true)
			const location = response.headers.get('location')
			if (location === null) throw new Error('missing consent continuation')
			expect(new URL(location).pathname).toBe('/oauth/consent')
			expect((await db.prepare('SELECT id FROM oauth_requests').all()).results.length).toBe(1)
			expect(metadataFetches).toEqual([{ url: f.clientId, redirect: 'error' }])
		})
	})
}

test('OAuth admission configuration has explicit bounded defaults and rejects invalid limits', () => {
	expect(parseOAuthConfig('{"clients":[],"resources":[]}').admission).toEqual(DEFAULT_OAUTH_ADMISSION)
	for (const browserPendingLimit of [0, -1, 1.5, 10_001, '4', null]) {
		expect(() => parseOAuthConfig(JSON.stringify({ clients: [], resources: [], admission: { browserPendingLimit } }))).toThrow()
	}
})
