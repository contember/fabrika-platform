import { type OAuthTokenRequest, parseOAuthAuthorizationRequest } from '@fabrika/iam-contract'
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { resolveAdmin } from '../admin/router'
import { createIamApp } from '../app'
import { createIamDelegationRpc, delegateAccess } from '../delegation'
import { handleDelegationHttp } from '../delegation-http'
import { approveDeviceAuthorization } from '../device'
import { issueJwt, issueKey } from '../issue'
import { consentGrant, exchangeOAuthToken, revokeOAuthToken } from '../oauth'
import { parseOAuthConfig } from '../oauth-config'
import { handleOAuth } from '../oauth-http'
import { hashToken } from '../secret'
import { getSigner, verifyAccessToken } from '../signing'
import { mintFromKey, mintToken, signAccessToken } from '../tokens'
import { createHarness, type Harness } from './helpers/harness'
import { fetchImplementation, oauthFixture } from './helpers/oauth'

let h: Harness
let f: Awaited<ReturnType<typeof oauthFixture>>
let restoreFetch: () => void

beforeEach(async () => {
	h = createHarness()
	f = await oauthFixture(h.repositories)
	const stub = spyOn(globalThis, 'fetch').mockImplementation(fetchImplementation(async (input, init) => {
		if (input !== f.clientId || init?.redirect !== 'error') throw new Error('unexpected metadata request')
		return Response.json(f.metadata)
	}))
	restoreFetch = () => stub.mockRestore()
})
afterEach(() => {
	restoreFetch()
	h.sqlite.close()
})

function codeInput(input: Awaited<ReturnType<typeof f.approve>>['exchange']): Extract<OAuthTokenRequest, { grant_type: 'authorization_code' }> {
	return { ...input, grant_type: 'authorization_code' }
}

describe('IAM bounded OAuth', () => {
	test('browser consent escapes names and displays concrete authority; code and refresh plaintext never persist', async () => {
		const pending = await f.approve()
		expect(pending.html.includes('&lt;Managed client&gt;')).toBe(true)
		expect(pending.html.includes('project.write — project: alpha')).toBe(true)
		expect(pending.html.includes('environment stage')).toBe(true)
		const redirect = pending.response.headers.get('location')
		expect(redirect === null ? null : new URL(redirect).searchParams.get('iss')).toBe(f.env.ISSUER)
		const code = await h.repositories.oauth.code(await hashToken(pending.code))
		expect(code !== null && code.expires_at <= Math.floor(Date.now() / 1000) + 120).toBe(true)
		const result = await exchangeOAuthToken(f.services, f.env, codeInput(pending.exchange))
		if (result === null || result.refresh_token === undefined) throw new Error('exchange failed')
		const claims = await verifyAccessToken(await getSigner(f.env), result.access_token, { issuer: f.env.ISSUER, audience: f.authorization.resource })
		expect(claims?.app).toBe('builder')
		expect(claims?.authentication?.kind).toBe('oauth')
		expect(claims?.client_id).toBe(f.clientId)
		expect(claims?.scope).toBe('project.write')
		expect(result.expires_in <= 300).toBe(true)
		const persisted = h.sqlite.query<{ token_hash: string }, []>('SELECT token_hash FROM oauth_refresh_tokens').all()
		expect(persisted.every((row) => /^[0-9a-f]{64}$/.test(row.token_hash))).toBe(true)
		expect(await exchangeOAuthToken(f.services, f.env, codeInput(pending.exchange)) === null).toBe(true)
	})

	for (const wrong of ['pkce', 'resource', 'client', 'redirect']) {
		test(`wrong ${wrong} consumes a code without issuing a refresh family`, async () => {
			const pending = await f.approve()
			const input = codeInput(pending.exchange)
			if (wrong === 'pkce') input.code_verifier = 'x'.repeat(43)
			if (wrong === 'resource') input.resource = 'https://other.example.test/mcp'
			if (wrong === 'redirect') input.redirect_uri = 'https://managed.example.test/other'
			if (wrong === 'client') {
				f.config.clients.push({ provider: 'claude', clientId: `${f.clientId}/other`, metadataUrl: f.clientId, redirectUris: [f.redirectUri] })
				input.client_id = `${f.clientId}/other`
				const stub = spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ ...f.metadata, client_id: input.client_id }))
				try {
					expect(await exchangeOAuthToken(f.services, f.env, input) === null).toBe(true)
				} finally {
					stub.mockRestore()
				}
			} else expect(await exchangeOAuthToken(f.services, f.env, input) === null).toBe(true)
			expect((await h.repositories.oauth.code(await hashToken(pending.code)))?.claim_id !== null).toBe(true)
			expect(h.sqlite.query<{ n: number }, []>('SELECT COUNT(*) AS n FROM oauth_families').get()?.n).toBe(0)
		})
	}

	test('refresh rotation rejects replay and terminates the new credential family', async () => {
		const pending = await f.approve()
		const initial = await exchangeOAuthToken(f.services, f.env, codeInput(pending.exchange))
		if (initial?.refresh_token === undefined) throw new Error('missing refresh')
		const input = { grant_type: 'refresh_token', client_id: f.clientId, resource: f.authorization.resource, refresh_token: initial.refresh_token }
		const rotated = await exchangeOAuthToken(f.services, f.env, { ...input, grant_type: 'refresh_token' })
		if (rotated?.refresh_token === undefined) throw new Error('rotation failed')
		expect(await exchangeOAuthToken(f.services, f.env, { ...input, grant_type: 'refresh_token' }) === null).toBe(true)
		expect(await exchangeOAuthToken(f.services, f.env, { ...input, grant_type: 'refresh_token', refresh_token: rotated.refresh_token }) === null).toBe(
			true,
		)
	})

	for (const cause of ['session', 'source-grant', 'target-grant', 'principal', 'client', 'revoke']) {
		test(`refresh denies after ${cause} authority ends`, async () => {
			const pending = await f.approve()
			const initial = await exchangeOAuthToken(f.services, f.env, codeInput(pending.exchange))
			if (initial?.refresh_token === undefined) throw new Error('missing refresh')
			if (cause === 'session') await h.repositories.sessions.revokeSessionByHash(await hashToken(f.sessionToken))
			if (cause === 'source-grant') await h.repositories.grants.deleteGrant(f.sourceGrant.id)
			if (cause === 'target-grant') await h.repositories.grants.deleteGrant(f.targetGrant.id)
			if (cause === 'principal') h.sqlite.run('UPDATE principals SET disabled_at = ? WHERE id = ?', [1, f.principal.id])
			if (cause === 'client') f.config.clients = []
			if (cause === 'revoke') await revokeOAuthToken(f.services, f.env, f.clientId, initial.refresh_token)
			expect(
				await exchangeOAuthToken(f.services, f.env, {
					grant_type: 'refresh_token',
					client_id: f.clientId,
					resource: f.authorization.resource,
					refresh_token: initial.refresh_token,
				}) === null,
			).toBe(true)
		})
	}

	test('consent rejects CSRF, cross-origin, browser theft, hidden authority fields and session switching', async () => {
		const pending = await f.begin()
		async function submit(form: Record<string, string>, cookie = pending.cookie, origin = f.env.ISSUER) {
			return handleOAuth(
				new Request(`${f.env.ISSUER}/oauth/consent`, {
					method: 'POST',
					headers: { cookie, origin, 'content-type': 'application/x-www-form-urlencoded' },
					body: new URLSearchParams(form),
				}),
				f.services,
				f.env,
			)
		}
		expect((await submit({ ...pending.form, csrf: 'wrong' })).status).toBe(403)
		expect((await submit(pending.form, pending.cookie, 'https://attacker.example.test')).status).toBe(403)
		expect((await submit(pending.form, `__Host-px_oauth=stolen; __Host-px_session=${f.sessionToken}`)).status).toBe(400)
		expect((await submit({ ...pending.form, permissions: '*' })).status).toBe(400)
		const nextSession = await h.signSession(f.principal.id, { authenticationMethod: 'password', idpSub: null })
		expect((await submit(pending.form, pending.cookie.replace(f.sessionToken, nextSession))).status).toBe(403)
	})

	test('unregistered redirects and duplicate fields never redirect, and discovery advertises only implemented methods', async () => {
		const invalid = await handleOAuth(
			new Request(
				`${f.env.ISSUER}/oauth/authorize?${new URLSearchParams({ ...f.authorization, redirect_uri: 'https://attacker.example.test/callback' })}`,
			),
			f.services,
			f.env,
		)
		expect(invalid.status).toBe(400)
		expect(invalid.headers.has('location')).toBe(false)
		const duplicate = await handleOAuth(
			new Request(`${f.env.ISSUER}/oauth/authorize?${new URLSearchParams(f.authorization)}&resource=other`),
			f.services,
			f.env,
		)
		expect(duplicate.status).toBe(400)
		const metadata = await handleOAuth(new Request(`${f.env.ISSUER}/.well-known/oauth-authorization-server`), f.services, f.env)
		expect(await metadata.json()).toMatchObject({
			issuer: f.env.ISSUER,
			response_types_supported: ['code'],
			code_challenge_methods_supported: ['S256'],
			token_endpoint_auth_methods_supported: ['none'],
		})
	})

	test('authorization accepts omitted state and configured default scopes; HTTP tokens reject duplicate and oversized forms', async () => {
		const params = new URLSearchParams(f.authorization)
		params.delete('state')
		params.delete('scope')
		expect((await handleOAuth(new Request(`${f.env.ISSUER}/oauth/authorize?${params}`), f.services, f.env)).status).toBe(302)
		const pending = await f.approve()
		const duplicate = await handleOAuth(
			new Request(`${f.env.ISSUER}/oauth/token`, {
				method: 'POST',
				headers: { 'content-type': 'application/x-www-form-urlencoded' },
				body: `${new URLSearchParams(pending.exchange)}&client_id=other`,
			}),
			f.services,
			f.env,
		)
		expect(duplicate.status).toBe(400)
		const oversized = await handleOAuth(
			new Request(`${f.env.ISSUER}/oauth/token`, {
				method: 'POST',
				headers: { 'content-type': 'application/x-www-form-urlencoded' },
				body: `unknown=${'x'.repeat(16_384)}`,
			}),
			f.services,
			f.env,
		)
		expect(oversized.status).toBe(400)
		expect((await h.repositories.oauth.code(await hashToken(pending.code)))?.claim_id).toBeNull()
	})

	test('interactive grant list exposes no credential and revocation is CSRF-protected and owner-bound', async () => {
		const approved = await f.approve()
		const code = await h.repositories.oauth.code(await hashToken(approved.code))
		if (code === null) throw new Error('missing code')
		const grantId = code.grant_id
		const page = await handleOAuth(new Request(`${f.env.ISSUER}/oauth/grants`, { headers: { cookie: approved.cookie } }), f.services, f.env)
		const html = await page.text()
		expect(html.includes(approved.code)).toBe(false)
		expect(html.includes(await hashToken(approved.code))).toBe(false)
		const csrf = /name="csrf" value="([^"]+)"/.exec(html)?.[1]
		if (csrf === undefined) throw new Error('missing revoke form')
		function revoke(proof: string) {
			return handleOAuth(
				new Request(`${f.env.ISSUER}/oauth/grants`, {
					method: 'POST',
					headers: {
						cookie: approved.cookie,
						origin: f.env.ISSUER,
						'content-type': 'application/x-www-form-urlencoded',
					},
					body: new URLSearchParams({ grant: grantId, csrf: proof }),
				}),
				f.services,
				f.env,
			)
		}
		expect((await revoke('wrong')).status).toBe(403)
		expect((await revoke(csrf)).status).toBe(302)
		expect((await h.repositories.oauth.grant(code.grant_id))?.revoked_at !== null).toBe(true)
	})

	test('public form exchange supports authorization-code-only metadata without creating an unreachable refresh family', async () => {
		f.metadata.grant_types = ['authorization_code']
		const pending = await f.approve()
		const response = await handleOAuth(
			new Request(`${f.env.ISSUER}/oauth/token`, {
				method: 'POST',
				headers: {
					'content-type': 'application/x-www-form-urlencoded',
				},
				body: new URLSearchParams(pending.exchange),
			}),
			f.services,
			f.env,
		)
		expect(response.status).toBe(200)
		const body: unknown = await response.json()
		expect(body !== null && typeof body === 'object' && 'access_token' in body && typeof body.access_token === 'string').toBe(true)
		expect(body !== null && typeof body === 'object' && 'refresh_token' in body).toBe(false)
		expect(h.sqlite.query<{ n: number }, []>('SELECT COUNT(*) AS n FROM oauth_families').get()?.n).toBe(0)
	})

	test('late redemption SQL failures roll back the claim and leave no orphan families', async () => {
		const pending = await f.approve()
		const hash = await hashToken(pending.code)
		const code = await h.repositories.oauth.code(hash)
		if (code === null) throw new Error('missing code')
		h.sqlite.run("CREATE TRIGGER fail_oauth_refresh BEFORE INSERT ON oauth_refresh_tokens BEGIN SELECT RAISE(ABORT, 'injected failure'); END")
		await expect(h.repositories.oauth.redeem(hash, code.grant_id, await hashToken('unused'), Math.floor(Date.now() / 1000) + 600)).rejects.toThrow()
		expect((await h.repositories.oauth.code(hash))?.claim_id).toBeNull()
		expect(h.sqlite.query<{ n: number }, []>('SELECT COUNT(*) AS n FROM oauth_families').get()?.n).toBe(0)
		h.sqlite.run('DROP TRIGGER fail_oauth_refresh')
		expect(await h.repositories.oauth.redeem(hash, code.grant_id, await hashToken('unused'), Math.floor(Date.now() / 1000) + 600)).toBe(true)
	})

	test('late consent SQL failure rolls back the browser claim and grant before a clean retry', async () => {
		const pending = await f.begin()
		const row = await h.repositories.oauth.request(pending.form.request)
		const session = await h.repositories.sessions.getActiveSessionById(f.sessionId)
		const request = parseOAuthAuthorizationRequest(f.authorization)
		if (row === null || session === null || request === null) throw new Error('missing consent records')
		const grant = await consentGrant(f.services, request, session)
		if (grant === null) throw new Error('authority missing')
		const input = {
			requestId: row.id,
			browserHash: row.browser_hash,
			csrfHash: row.csrf_hash,
			grant,
			codeHash: await hashToken('test-only-code'),
			redirectUri: f.redirectUri,
			challenge: f.authorization.code_challenge,
		}
		h.sqlite.run("CREATE TRIGGER fail_oauth_code BEFORE INSERT ON oauth_codes BEGIN SELECT RAISE(ABORT, 'injected failure'); END")
		await expect(h.repositories.oauth.consent(input)).rejects.toThrow()
		expect((await h.repositories.oauth.request(row.id))?.claim_id).toBeNull()
		expect(await h.repositories.oauth.grant(grant.id) === null).toBe(true)
		h.sqlite.run('DROP TRIGGER fail_oauth_code')
		expect(await h.repositories.oauth.consent(input)).toBe(true)
	})

	test('refresh write failure rolls back its claim, and concurrent retries elect one winner and revoke the family', async () => {
		const pending = await f.approve()
		const issued = await exchangeOAuthToken(f.services, f.env, codeInput(pending.exchange))
		if (issued?.refresh_token === undefined) throw new Error('missing refresh')
		const hash = await hashToken(issued.refresh_token)
		const refresh = await h.repositories.oauth.refresh(hash)
		if (refresh === null) throw new Error('missing refresh row')
		h.sqlite.run("CREATE TRIGGER fail_oauth_rotate BEFORE INSERT ON oauth_refresh_tokens BEGIN SELECT RAISE(ABORT, 'injected failure'); END")
		await expect(h.repositories.oauth.rotate(hash, await hashToken('next-test-token'), refresh.expires_at)).rejects.toThrow()
		expect((await h.repositories.oauth.refresh(hash))?.claim_id).toBeNull()
		h.sqlite.run('DROP TRIGGER fail_oauth_rotate')
		const hashes = await Promise.all(['next-1', 'next-2'].map(hashToken))
		const results = await Promise.all(hashes.map((next) => h.repositories.oauth.rotate(hash, next, refresh.expires_at)))
		expect(results.filter(Boolean).length).toBe(1)
		expect((await h.repositories.oauth.refresh(hash))?.revoked_at !== null).toBe(true)
	})

	test('consent cannot silently acquire changed targets between display and approval', async () => {
		const pending = await f.begin()
		const downstream = f.config.resources[0]?.scopeGrants[0]?.downstream[0]
		if (downstream === undefined) throw new Error('missing downstream ceiling')
		downstream.targets.push({ action: 'deploy.trigger', target: { appId: 'alpha', env: 'prod' } })
		const response = await handleOAuth(
			new Request(`${f.env.ISSUER}/oauth/consent`, {
				method: 'POST',
				headers: { cookie: pending.cookie, origin: f.env.ISSUER, 'content-type': 'application/x-www-form-urlencoded' },
				body: new URLSearchParams(pending.form),
			}),
			f.services,
			f.env,
		)
		expect(response.status).toBe(403)
		expect(h.sqlite.query<{ n: number }, []>('SELECT COUNT(*) AS n FROM oauth_grants').get()?.n).toBe(0)
	})

	test('expired session pruning retains auditable grant identity and denies refresh', async () => {
		const pending = await f.approve()
		const issued = await exchangeOAuthToken(f.services, f.env, codeInput(pending.exchange))
		if (issued?.refresh_token === undefined) throw new Error('missing refresh')
		h.sqlite.run('UPDATE sessions SET expires_at = ? WHERE id = ?', [1, f.sessionId])
		await h.repositories.sessions.pruneSessions(Math.floor(Date.now() / 1000))
		expect(await h.repositories.sessions.getActiveSessionById(f.sessionId) === null).toBe(true)
		expect((await h.repositories.oauth.list(f.principal.id, null, 50)).length).toBe(1)
		expect(
			await exchangeOAuthToken(f.services, f.env, {
				grant_type: 'refresh_token',
				client_id: f.clientId,
				resource: f.authorization.resource,
				refresh_token: issued.refresh_token,
			}) === null,
		).toBe(true)
	})

	test('expired codes cannot exchange, and shortened live grant expiry bounds access and rotated refresh credentials', async () => {
		const expired = await f.approve()
		h.sqlite.run('UPDATE oauth_codes SET expires_at = ? WHERE token_hash = ?', [1, await hashToken(expired.code)])
		expect(await exchangeOAuthToken(f.services, f.env, codeInput(expired.exchange)) === null).toBe(true)
		const pending = await f.approve()
		const issued = await exchangeOAuthToken(f.services, f.env, codeInput(pending.exchange))
		if (issued?.refresh_token === undefined) throw new Error('missing refresh')
		const expiry = Math.floor(Date.now() / 1000) + 30
		h.sqlite.run('UPDATE grants SET expires_at = ? WHERE id = ?', [expiry, f.targetGrant.id])
		const rotated = await exchangeOAuthToken(f.services, f.env, {
			grant_type: 'refresh_token',
			client_id: f.clientId,
			resource: f.authorization.resource,
			refresh_token: issued.refresh_token,
		})
		if (rotated?.refresh_token === undefined) throw new Error('missing rotation')
		expect(rotated.expires_in <= 30).toBe(true)
		expect((await h.repositories.oauth.refresh(await hashToken(rotated.refresh_token)))?.expires_at).toBe(expiry)
	})
})

describe('IAM attributed delegation', () => {
	async function delegatedInput() {
		const pending = await f.approve()
		const result = await exchangeOAuthToken(f.services, f.env, codeInput(pending.exchange))
		if (result === null) throw new Error('exchange failed')
		return {
			sourceApp: 'builder',
			credential: result.access_token,
			targetApp: 'control',
			resource: f.downstream.resource,
			permissions: f.downstream.permissions.filter((entry) => entry.scope.value === 'alpha'),
			targets: [f.downstream.targets[0]].filter((entry) => entry !== undefined),
			requestId: 'delegation-test',
		}
	}
	test('mints target resource profile with exact authority, source TTL and durable actor/grant audit', async () => {
		const input = await delegatedInput()
		const result = await delegateAccess(f.services, f.env, input)
		if (!result.ok) throw new Error('delegation failed')
		const claims = await verifyAccessToken(await getSigner(f.env), result.token, { issuer: f.env.ISSUER, audience: f.downstream.resource })
		expect(claims?.app).toBe('control')
		expect(claims?.authentication?.kind).toBe('delegation')
		expect(claims?.perms.map((entry) => entry.action)).toEqual(['deploy.trigger'])
		const source = await verifyAccessToken(await getSigner(f.env), input.credential, { issuer: f.env.ISSUER })
		expect(result.expiresAt <= (source?.exp ?? 0)).toBe(true)
		const audit = h.sqlite.query<{ principal_id: string; grant_ids: string; source_app: string }, [string]>(
			'SELECT principal_id, grant_ids, source_app FROM iam_delegations WHERE id = ?',
		).get(result.delegationId)
		expect(audit?.principal_id).toBe(f.principal.id)
		expect(audit?.source_app).toBe('builder')
		expect(audit?.grant_ids.includes(f.targetGrant.id)).toBe(true)
	})
	test('rejects mixed app/environment pairs, audience changes, widened scopes and live grant loss', async () => {
		const input = await delegatedInput()
		expect((await delegateAccess(f.services, f.env, { ...input, targets: [{ action: 'deploy.trigger', target: { appId: 'alpha', env: 'prod' } }] })).ok)
			.toBe(false)
		expect((await delegateAccess(f.services, f.env, { ...input, targetApp: 'other' })).ok).toBe(false)
		expect(
			(await delegateAccess(f.services, f.env, { ...input, permissions: [{ action: 'deploy.trigger', scope: { type: 'app', value: 'beta' } }] })).ok,
		).toBe(false)
		await h.repositories.grants.deleteGrant(f.targetGrant.id)
		expect((await delegateAccess(f.services, f.env, input)).ok).toBe(false)
	})
	test('private HTTP uses a separate transport key, validates inputs and returns the same use case result', async () => {
		const input = await delegatedInput()
		const rpc = { delegateAccess: (raw: typeof input) => delegateAccess(f.services, f.env, raw) }
		function request(key: string, body: unknown = input) {
			return new Request(`${f.env.ISSUER}/delegation/delegateAccess`, {
				method: 'POST',
				headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
				body: JSON.stringify(body),
			})
		}
		expect((await handleDelegationHttp(request('key'), rpc, '')).status).toBe(404)
		expect((await handleDelegationHttp(request('wrong'), rpc, 'transport-key')).status).toBe(401)
		expect((await handleDelegationHttp(request('transport-key', { sourceApp: 'builder' }), rpc, 'transport-key')).status).toBe(400)
		expect((await handleDelegationHttp(request('transport-key'), rpc, 'transport-key')).status).toBe(200)
	})

	test('both composition fronts expose the separate delegation interface and public OAuth routes', async () => {
		const input = await delegatedInput()
		const result = await createIamDelegationRpc(f.env).delegateAccess(input)
		expect(result.ok).toBe(true)
		const app = createIamApp({ delegationKey: 'transport-key' })
		const response = await app.fetch(
			new Request(`${f.env.ISSUER}/delegation/delegateAccess`, {
				method: 'POST',
				headers: {
					authorization: 'Bearer transport-key',
					'content-type': 'application/json',
				},
				body: JSON.stringify(input),
			}),
			f.env,
			{ waitUntil() {} },
		)
		expect(response.status).toBe(200)
		expect((await app.fetch(new Request(`${f.env.ISSUER}/.well-known/oauth-authorization-server`), f.env, { waitUntil() {} })).status).toBe(200)
	})
	test('user identity alone cannot administer; native minted session can, and revoked session cannot', async () => {
		const adminServices = { ...f.services, config: { ...f.services.config, adminAudiences: new Set(['builder']) } }
		const legacy = await signAccessToken(f.services, f.env, {
			app: 'builder',
			subject: f.principal.id,
			type: 'user',
			label: 'User',
			permissions: [{ action: '*', scope: null, source: 'grant' }],
			issuedAt: Math.floor(Date.now() / 1000),
			expiresAt: Math.floor(Date.now() / 1000) + 300,
		})
		expect((await resolveAdmin(adminServices, f.env, { bearer: legacy, session: null, requestId: 'legacy' })).ok).toBe(false)
		const minted = await mintToken(f.services, f.env, { app: 'builder', session: f.sessionToken, requestId: 'native' })
		if (!minted.result.ok) throw new Error('mint failed')
		expect((await resolveAdmin(adminServices, f.env, { bearer: minted.result.token, session: null, requestId: 'native' })).ok).toBe(true)
		await h.repositories.sessions.revokeSessionByHash(await hashToken(f.sessionToken))
		expect((await resolveAdmin(adminServices, f.env, { bearer: minted.result.token, session: null, requestId: 'revoked' })).ok).toBe(false)
	})

	test('OAuth and delegated user tokens never gain admin, device consent or credential issuance authority', async () => {
		const input = await delegatedInput()
		const delegated = await delegateAccess(f.services, f.env, input)
		if (!delegated.ok) throw new Error('delegation failed')
		const adminServices = {
			...f.services,
			config: { ...f.services.config, adminAudiences: new Set([f.authorization.resource, f.downstream.resource]) },
		}
		for (const token of [input.credential, delegated.token]) {
			const claims = await verifyAccessToken(await getSigner(f.env), token, { issuer: f.env.ISSUER })
			if (claims?.authentication === undefined) throw new Error('missing provenance')
			expect((await resolveAdmin(adminServices, f.env, { bearer: token, session: null, requestId: 'automation' })).ok).toBe(false)
			expect(
				(await approveDeviceAuthorization(adminServices, f.env, {
					app: claims.aud,
					credential: token,
					requestId: 'automation',
					attemptId: 'unknown',
					approvalVerifier: 'x'.repeat(43),
					scope: { type: 'app', value: 'alpha' },
				})).ok,
			).toBe(false)
			const issuer = { id: f.principal.id, permissions: [{ action: '*', scope: null, source: 'grant' }], authentication: claims.authentication }
			const result = await issueKey(
				f.services,
				{ app: claims.aud, credential: token, requestId: 'automation', principalId: f.principal.id, expiresAt: Math.floor(Date.now() / 1000) + 3600 },
				{ ...issuer, permissions: [{ action: '*', scope: null, source: 'grant' }] },
				claims.aud,
			)
			expect(result.result.ok).toBe(false)
			const jwt = await issueJwt(f.services, f.env, { app: claims.aud, credential: token, requestId: 'automation', permissions: [{ action: '*' }] }, {
				...issuer,
				permissions: [{ action: '*', scope: null, source: 'grant' }],
			})
			expect(jwt.result.ok).toBe(false)
		}
	})

	test('native session delegation requires an explicit source ceiling and observes source grant expiry', async () => {
		const minted = await mintToken(f.services, f.env, { app: 'builder', session: f.sessionToken, requestId: 'native' })
		if (!minted.result.ok) throw new Error('mint failed')
		const input = {
			sourceApp: 'builder',
			credential: minted.result.token,
			targetApp: 'control',
			resource: f.downstream.resource,
			permissions: f.downstream.permissions.filter((entry) => entry.scope.value === 'alpha'),
			targets: [f.downstream.targets[0]].filter((entry) => entry !== undefined),
			requestId: 'native-delegation',
		}
		expect((await delegateAccess(f.services, f.env, input)).ok).toBe(false)
		f.config.nativeCeilings.push({
			sourceApp: 'builder',
			principalId: f.principal.id,
			authentication: { kind: 'session', sessionId: f.sessionId },
			downstream: [f.downstream],
		})
		const expiresAt = Math.floor(Date.now() / 1000) + 45
		h.sqlite.run('UPDATE grants SET expires_at = ? WHERE id = ?', [expiresAt, f.sourceGrant.id])
		const result = await delegateAccess(f.services, f.env, input)
		if (!result.ok) throw new Error('native delegation failed')
		expect(result.expiresAt <= expiresAt).toBe(true)
	})

	test('opaque and minted native credentials retain their provenance and require the same bounded explicit ceiling', async () => {
		const key = `px_${f.verifier}`
		const expiresAt = Math.floor(Date.now() / 1000) + 60
		const credentialId = await h.repositories.credentials.createCredential({
			tokenHash: await hashToken(key),
			label: 'Builder',
			principalId: f.principal.id,
			app: 'builder',
			issuedBy: f.principal.id,
			expiresAt,
			grants: [],
		})
		f.config.nativeCeilings.push({
			sourceApp: 'builder',
			principalId: f.principal.id,
			authentication: { kind: 'credential', credentialId },
			downstream: [f.downstream],
		})
		const minted = await mintFromKey(f.services, f.env, { app: 'builder', key, requestId: 'credential' })
		if (!minted.result.ok) throw new Error('credential mint failed')
		const claims = await verifyAccessToken(await getSigner(f.env), minted.result.token, { issuer: f.env.ISSUER })
		expect(claims?.ptype).toBe('user')
		expect(claims?.authentication?.kind).toBe('credential')
		for (const credential of [key, minted.result.token]) {
			const result = await delegateAccess(f.services, f.env, {
				sourceApp: 'builder',
				credential,
				targetApp: 'control',
				resource: f.downstream.resource,
				permissions: f.downstream.permissions.filter((entry) => entry.scope.value === 'alpha'),
				targets: [f.downstream.targets[0]].filter((entry) => entry !== undefined),
				requestId: 'credential-delegation',
			})
			if (!result.ok) throw new Error('credential delegation failed')
			expect(result.expiresAt <= expiresAt).toBe(true)
		}
		await h.repositories.credentials.revokeCredential(credentialId)
		expect(
			(await delegateAccess(f.services, f.env, {
				sourceApp: 'builder',
				credential: minted.result.token,
				targetApp: 'control',
				resource: f.downstream.resource,
				permissions: f.downstream.permissions.filter((entry) => entry.scope.value === 'alpha'),
				targets: [f.downstream.targets[0]].filter((entry) => entry !== undefined),
				requestId: 'revoked',
			})).ok,
		).toBe(false)
	})
})

test('OAuth configuration rejects wildcard permissions and offline access', () => {
	expect(() =>
		parseOAuthConfig(
			JSON.stringify({
				...f.config,
				resources: [{
					...f.config.resources[0],
					defaultScopes: ['offline_access'],
					scopeGrants: [{ scope: 'offline_access', permissions: [{ action: '*', scope: null }] }],
				}],
			}),
		)
	).toThrow()
})
