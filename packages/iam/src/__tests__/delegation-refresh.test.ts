import { type AccessTokenClaims, parseAuthenticationProvenance, type RefreshDelegationResult } from '@fabrika/auth-core'
import { parseOAuthTokenRequest } from '@fabrika/iam-contract'
import type { SqlDatabase } from '@fabrika/platform'
import { PostgresDatabase } from '@fabrika/platform-node'
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { liveDataAuthoritySource, parseDataAuthoritySource } from '../data-authority-source'
import { createIamRepositories } from '../db'
import { delegateAccess } from '../delegation'
import { createIamDelegationRefreshRpc } from '../delegation-refresh'
import { type DelegationRefreshRegistration, parseDelegationRefreshConfig } from '../delegation-refresh-config'
import { parseJsonOrNull } from '../json'
import { exchangeOAuthToken } from '../oauth'
import { hashToken } from '../secret'
import { buildServices } from '../services'
import { getSigner, verifyAccessToken } from '../signing'
import { mintFromKey, mintToken } from '../tokens'
import { createHarness, TestSqlDatabase } from './helpers/harness'
import { fetchImplementation, oauthFixture } from './helpers/oauth'
import { createPostgres, hasPostgres, postgresUrl, skipReason } from './helpers/postgres'

if (!hasPostgres) console.warn(`delegation-refresh.test.ts ${skipReason}`)

function success(result: RefreshDelegationResult) {
	expect(result.ok).toBe(true)
	if (!result.ok) throw new Error(`Expected refreshed delegation, got ${result.code}`)
	return result
}

for (const backend of ['sqlite', 'postgres']) {
	describe.skipIf(backend === 'postgres' && !hasPostgres)(`private delegation refresh on ${backend}`, () => {
		let db: SqlDatabase
		let close: () => Promise<void>
		let restore: () => void
		let f: Awaited<ReturnType<typeof oauthFixture>>
		let rpc: ReturnType<typeof createIamDelegationRefreshRpc>
		let registration: DelegationRefreshRegistration
		const caller = { registrationId: 'delivery', secret: 'separate-delivery-delegation-refresh-key' }
		beforeEach(async () => {
			if (backend === 'sqlite') {
				const h = createHarness()
				db = new TestSqlDatabase(h.sqlite)
				close = async () => h.sqlite.close()
			} else {
				if (postgresUrl === null) throw new Error('Postgres not configured')
				const fixture = await createPostgres('iam_delegation_refresh')
				const pool = PostgresDatabase.connect(postgresUrl, { connection: { search_path: fixture.schema }, max: 4 })
				db = pool
				close = async () => {
					await pool.close()
					await fixture.close()
				}
			}
			f = await oauthFixture(createIamRepositories(db))
			f.env.DB = db
			f.downstream.app = 'vozka'
			f.downstream.resource = 'https://control.example.test/api/automation/rpc'
			f.config.delegationRoutes = f.config.delegationRoutes.map((route) => ({ ...route, targetApp: 'vozka', resource: f.downstream.resource }))
			await db.prepare('UPDATE grants SET app = ? WHERE principal_id = ? AND app = ?').bind('vozka', f.principal.id, 'control').run()
			await f.repositories.appSchema.reconcileAppSchema({
				app: 'vozka',
				scopes: [{ scopeType: 'app' }, { scopeType: 'environment' }],
				actions: [{ action: 'deploy.trigger' }, { action: 'deploy.read' }],
				roles: [],
			})
			f.config.nativeCeilings.push({
				sourceApp: 'builder',
				principalId: f.principal.id,
				authentication: { kind: 'session', sessionId: f.sessionId },
				downstream: [f.downstream],
			})
			f.env.OAUTH_CONFIG = JSON.stringify(f.config)
			registration = {
				...caller,
				sourceApps: ['builder'],
				targetApp: 'vozka',
				resource: f.downstream.resource,
				targets: f.downstream.targets,
				maxTokenSeconds: 60,
			}
			f.env.DELEGATION_REFRESH_CONFIG = JSON.stringify([registration])
			rpc = createIamDelegationRefreshRpc(f.env)
			const stub = spyOn(globalThis, 'fetch').mockImplementation(fetchImplementation(async () => Response.json(f.metadata)))
			restore = () => stub.mockRestore()
		})
		afterEach(async () => {
			restore()
			await close()
		})

		async function delegated(credential?: string, requestId = 'original-operation') {
			if (credential === undefined) {
				const minted = (await mintToken(buildServices(f.env), f.env, { app: 'builder', session: f.sessionToken, requestId: 'native-proof' })).result
				if (!minted.ok) throw new Error('Missing native proof')
				credential = minted.token
			}
			const result = await delegateAccess(f.services, f.env, {
				requestId,
				sourceApp: 'builder',
				credential,
				targetApp: f.downstream.app,
				resource: f.downstream.resource,
				permissions: f.downstream.permissions,
				targets: f.downstream.targets,
			})
			if (!result.ok) throw new Error(`Missing real delegation: ${result.reason}`)
			return result
		}
		async function claims(token: string): Promise<AccessTokenClaims> {
			const verified = await verifyAccessToken(await getSigner(f.env), token, { issuer: f.env.ISSUER, audience: f.downstream.resource })
			if (verified === null) throw new Error('Missing verified resource claims')
			return verified
		}
		async function operations() {
			return (await db.prepare('SELECT * FROM iam_delegations').all()).results
		}
		async function mints() {
			return (await db.prepare('SELECT jti, delegation_id, provenance, grant_ids, expires_at FROM iam_delegation_mints').all()).results
		}
		function reconfigure() {
			f.env.OAUTH_CONFIG = JSON.stringify(f.config)
			f.env.DELEGATION_REFRESH_CONFIG = JSON.stringify([registration])
		}
		async function oauthDelegated() {
			const approved = await f.approve(), input = parseOAuthTokenRequest(approved.exchange)
			if (input === null) throw new Error('Missing OAuth exchange input')
			const token = await exchangeOAuthToken(f.services, f.env, input)
			if (token === null) throw new Error('Missing OAuth proof')
			return delegated(token.access_token)
		}
		async function credentialDelegated() {
			const key = 'px_private-bound-refresh-source'
			const credential = await f.repositories.credentials.createCredential({
				principalId: f.principal.id,
				app: 'builder',
				tokenHash: await hashToken(key),
				issuedBy: f.principal.id,
				expiresAt: Math.floor(Date.now() / 1000) + 1200,
				grants: [{ action: 'project.write', scopeType: 'project', scopeValue: 'alpha' }],
			})
			f.config.nativeCeilings.push({
				sourceApp: 'builder',
				principalId: f.principal.id,
				authentication: { kind: 'credential', credentialId: credential },
				downstream: [f.downstream],
			})
			reconfigure()
			const minted = (await mintFromKey(buildServices(f.env), f.env, { app: 'builder', key, requestId: 'credential-proof' })).result
			if (!minted.ok) throw new Error('Missing credential proof')
			return { credential, delegated: await delegated(minted.token) }
		}

		test('fresh proof keeps actor, original permissions, app/audience and exact pairs; stores only new mint evidence', async () => {
			const first = await delegated(), initial = await operations(), before = await claims(first.token)
			const result = success(await rpc.refreshDelegation(caller, { delegationId: first.delegationId })), refreshed = await claims(result.token)
			expect(result.delegationId).toBe(first.delegationId)
			expect(refreshed.sub).toBe(f.principal.id)
			expect(refreshed.app).toBe('vozka')
			expect(refreshed.aud).toBe(f.downstream.resource)
			expect(refreshed.perms).toEqual(before.perms)
			expect(refreshed.authentication).toEqual(before.authentication)
			expect(refreshed.client_id).toBe(before.client_id)
			expect(refreshed.scope).toBe(before.scope)
			expect(refreshed.jti).not.toBe(before.jti)
			expect(refreshed.exp).toBe(result.expiresAt)
			expect(refreshed.exp).toBeLessThanOrEqual(first.expiresAt)
			expect(refreshed.exp - refreshed.iat).toBeLessThanOrEqual(60)
			expect(await operations()).toEqual(initial)
			const audits = await mints()
			expect(audits.length).toBe(2)
			expect(audits.find((row) => row['jti'] === refreshed.jti)?.['grant_ids']).toBe(initial[0]?.['grant_ids'])
			expect(JSON.stringify([...initial, ...audits])).not.toContain(result.token)
			expect(JSON.stringify([...initial, ...audits])).not.toContain(first.token)
			const source = parseDataAuthoritySource({
				actorId: refreshed.sub,
				principalType: refreshed.ptype,
				app: refreshed.app,
				audience: refreshed.aud,
				provenance: refreshed.authentication,
				permissions: refreshed.perms.map((permission) => ({ action: permission.action, scope: permission.scope })),
				expiresAt: refreshed.exp,
				jti: refreshed.jti,
			})
			if (source === null) throw new Error('Missing refreshed source')
			expect(await liveDataAuthoritySource(buildServices(f.env), source)).not.toBeNull()
			expect(await verifyAccessToken(await getSigner(f.env), result.token, { issuer: f.env.ISSUER, audience: 'vozka' })).toBeNull()
		})

		test('32 concurrent refreshes keep one original operation and distinct audited JTIs', async () => {
			const first = await delegated(), initial = await operations()
			const results = await Promise.all(Array.from({ length: 32 }, () => rpc.refreshDelegation(caller, { delegationId: first.delegationId })))
			const refreshed = results.map(success)
			expect(new Set(refreshed.map((result) => result.token)).size).toBe(32)
			expect(refreshed.every((result) => result.delegationId === first.delegationId && result.expiresAt <= first.expiresAt)).toBe(true)
			expect((await mints()).length).toBe(33)
			expect(await operations()).toEqual(initial)
		})

		test('an existing generic non-Control delegation cannot be refreshed or registered on this private surface', async () => {
			f.downstream.app = 'unapproved-service'
			f.downstream.resource = 'https://other.example.test/unapproved-rpc'
			f.config.delegationRoutes = f.config.delegationRoutes.map((route) => ({ ...route, targetApp: f.downstream.app, resource: f.downstream.resource }))
			await db.prepare('UPDATE grants SET app = ? WHERE principal_id = ? AND app = ?').bind(f.downstream.app, f.principal.id, 'vozka').run()
			reconfigure()
			const first = await delegated(), before = await mints(), verified = await claims(first.token)
			expect(verified.app).toBe('unapproved-service')
			expect(verified.aud).toBe('https://other.example.test/unapproved-rpc')
			expect(await rpc.refreshDelegation(caller, { delegationId: first.delegationId })).toEqual({ ok: false, code: 'forbidden' })
			registration.targetApp = f.downstream.app
			registration.resource = f.downstream.resource
			reconfigure()
			expect(() => parseDelegationRefreshConfig(f.env.DELEGATION_REFRESH_CONFIG)).toThrow('Invalid DELEGATION_REFRESH_CONFIG')
			expect(await rpc.refreshDelegation(caller, { delegationId: first.delegationId })).toEqual({ ok: false, code: 'unavailable' })
			expect(await mints()).toEqual(before)
		})

		test('a generic vozka delegation to another RPC path with a query cannot authorize private refresh', async () => {
			f.downstream.resource = 'https://control.example.test/other?scope=admin'
			f.config.delegationRoutes = f.config.delegationRoutes.map((route) => ({ ...route, resource: f.downstream.resource }))
			reconfigure()
			const first = await delegated(), before = await mints()
			expect(await rpc.refreshDelegation(caller, { delegationId: first.delegationId })).toEqual({ ok: false, code: 'forbidden' })
			registration.resource = f.downstream.resource
			reconfigure()
			expect(() => parseDelegationRefreshConfig(f.env.DELEGATION_REFRESH_CONFIG)).toThrow('Invalid DELEGATION_REFRESH_CONFIG')
			expect(await rpc.refreshDelegation(caller, { delegationId: first.delegationId })).toEqual({ ok: false, code: 'unavailable' })
			expect(await mints()).toEqual(before)
		})

		test('canonical operator-configured nondefault ports survive parsing and JWT issuance and are matched exactly', async () => {
			f.downstream.resource = 'https://control.example.test:8443/api/automation/rpc'
			f.config.delegationRoutes = f.config.delegationRoutes.map((route) => ({ ...route, resource: f.downstream.resource }))
			registration.resource = f.downstream.resource
			reconfigure()
			const parsed = parseDelegationRefreshConfig(f.env.DELEGATION_REFRESH_CONFIG)[0]
			if (parsed === undefined) throw new Error('Missing Control registration')
			expect(parsed.resource).toBe('https://control.example.test:8443/api/automation/rpc')
			expect(new URL(parsed.resource).origin).toBe('https://control.example.test:8443')
			const first = await delegated(), initial = await operations()
			const refreshed = success(await rpc.refreshDelegation(caller, { delegationId: first.delegationId })), verified = await claims(refreshed.token)
			expect(verified.app).toBe('vozka')
			expect(verified.aud).toBe(parsed.resource)
			expect(verified.exp).toBeLessThanOrEqual(first.expiresAt)
			expect(await operations()).toEqual(initial)
			const before = await mints()
			for (const resource of ['https://control.example.test/api/automation/rpc', 'https://control.example.test:8444/api/automation/rpc']) {
				expect(await verifyAccessToken(await getSigner(f.env), refreshed.token, { issuer: f.env.ISSUER, audience: resource })).toBeNull()
				registration.resource = resource
				reconfigure()
				expect(await rpc.refreshDelegation(caller, { delegationId: first.delegationId })).toEqual({ ok: false, code: 'forbidden' })
			}
			expect(await mints()).toEqual(before)
		})

		test('invalid Control registrations are rejected before reference resolution or mint auditing', async () => {
			const first = await delegated(), before = await mints()
			const lookup = spyOn(f.repositories.oauth, 'delegationForRefresh'), mint = spyOn(f.repositories.oauth, 'recordDelegationMint')
			try {
				for (
					const invalid of [
						{ ...registration, targetApp: 'unapproved-service' },
						{ ...registration, resource: 'https://control.example.test/other' },
						{ ...registration, resource: 'https://control.example.test/api/automation/rpc?scope=admin' },
						{ ...registration, resource: 'https://control.example.test/api/automation/rpc#fragment' },
						{ ...registration, resource: 'https://user:secret@control.example.test/api/automation/rpc' },
					]
				) {
					f.env.DELEGATION_REFRESH_CONFIG = JSON.stringify([invalid])
					expect(() => parseDelegationRefreshConfig(f.env.DELEGATION_REFRESH_CONFIG)).toThrow('Invalid DELEGATION_REFRESH_CONFIG')
					expect(await rpc.refreshDelegation(caller, { delegationId: first.delegationId })).toEqual({ ok: false, code: 'unavailable' })
				}
				expect(lookup).not.toHaveBeenCalled()
				expect(mint).not.toHaveBeenCalled()
				expect(await mints()).toEqual(before)
			} finally {
				lookup.mockRestore()
				mint.mockRestore()
			}
		})

		for (
			const change of [
				'source-replacement',
				'target-replacement',
				'source-action',
				'source-scope',
				'target-action',
				'principal-disabled',
				'principal-inactive',
				'session-revoked',
				'parent-revoked',
				'session-method',
				'original-null',
				'mint-missing',
				'coordinate-digest',
				'route',
				'native-ceiling',
				'native-pair',
				'registration-source',
				'registration-target-app',
				'registration-resource',
				'registration-pair',
			]
		) {
			test(`${change} refuses refresh without minting or rebinding original authority`, async () => {
				const first = await delegated(), before = await mints()
				if (change === 'source-replacement' || change === 'target-replacement') {
					const source = change === 'source-replacement'
					await f.repositories.grants.deleteGrant(source ? f.sourceGrant.id : f.targetGrant.id)
					await f.repositories.grants.createGrant({
						principalId: f.principal.id,
						app: source ? 'builder' : 'vozka',
						permissions: [source ? 'project.write' : 'deploy.trigger'],
						scopeType: source ? 'project' : 'app',
						scopeValue: 'alpha',
					})
				}
				if (change === 'source-action' || change === 'target-action') {
					await db.prepare('UPDATE grants SET permissions = ? WHERE id = ?')
						.bind(
							JSON.stringify([change === 'source-action' ? 'project.read' : 'deploy.read']),
							change === 'source-action' ? f.sourceGrant.id : f.targetGrant.id,
						).run()
				}
				if (change === 'source-scope') await db.prepare('UPDATE grants SET scope_value = ? WHERE id = ?').bind('beta', f.sourceGrant.id).run()
				if (change === 'principal-disabled') await db.prepare('UPDATE principals SET disabled_at = ? WHERE id = ?').bind(1, f.principal.id).run()
				if (change === 'principal-inactive') await db.prepare('UPDATE principals SET activated_at = NULL WHERE id = ?').bind(f.principal.id).run()
				if (change === 'session-revoked') await f.repositories.sessions.revokeSessionById(f.sessionId)
				if (change === 'parent-revoked') {
					const parent = await f.repositories.sessions.createSession({
						principalId: f.principal.id,
						tokenHash: await hashToken('private-parent'),
						authenticationMethod: 'password',
						expiresAt: Math.floor(Date.now() / 1000) + 900,
					})
					await db.prepare('UPDATE sessions SET parent_session_id = ? WHERE id = ?').bind(parent, f.sessionId).run()
					await f.repositories.sessions.revokeSessionById(parent)
				}
				if (change === 'session-method') {
					await db.prepare('UPDATE sessions SET authentication_method = ?, idp_sub = ? WHERE id = ?').bind('oidc', 'upstream-subject', f.sessionId).run()
				}
				if (change === 'original-null') {
					await db.prepare('UPDATE iam_delegations SET source_permissions = NULL WHERE id = ?').bind(first.delegationId).run()
				}
				if (change === 'mint-missing') await db.prepare('DELETE FROM iam_delegation_mints WHERE delegation_id = ?').bind(first.delegationId).run()
				if (change === 'coordinate-digest') {
					await db.prepare('UPDATE iam_delegations SET coordinate_digest = ? WHERE id = ?').bind('0'.repeat(64), first.delegationId).run()
				}
				if (change === 'route') f.config.delegationRoutes = []
				if (change === 'native-ceiling') f.config.nativeCeilings = []
				if (change === 'native-pair') {
					f.downstream.targets = f.downstream.targets.map((entry) => ({
						...entry,
						target: { ...entry.target, env: entry.target.env === 'stage' ? 'prod' : 'stage' },
					}))
				}
				if (change === 'registration-source') registration.sourceApps = ['unrelated']
				if (change === 'registration-target-app') registration.targetApp = 'unrelated'
				if (change === 'registration-resource') registration.resource = 'https://unrelated.example.test/api/automation/rpc'
				if (change === 'registration-pair') {
					registration.targets = registration.targets.map((entry) => ({
						...entry,
						target: { ...entry.target, env: entry.target.env === 'stage' ? 'prod' : 'stage' },
					}))
				}
				reconfigure()
				if (change === 'registration-target-app') {
					expect(() => parseDelegationRefreshConfig(f.env.DELEGATION_REFRESH_CONFIG)).toThrow('Invalid DELEGATION_REFRESH_CONFIG')
					expect(await rpc.refreshDelegation(caller, { delegationId: first.delegationId })).toEqual({ ok: false, code: 'unavailable' })
				} else expect(await rpc.refreshDelegation(caller, { delegationId: first.delegationId })).toEqual({ ok: false, code: 'forbidden' })
				expect(await mints()).toEqual(change === 'mint-missing' ? [] : before)
			})
		}

		test('source role wildcard patterns remain frozen; concrete remnants and unrelated new grants cannot cover original pairs', async () => {
			await f.repositories.appSchema.upsertRole({ app: 'builder', roleKey: 'writer', name: 'Writer', permissions: ['project.*'], origin: 'app' })
			await db.prepare('UPDATE grants SET permissions = NULL, role_key = ? WHERE id = ?').bind('writer', f.sourceGrant.id).run()
			const first = await delegated()
			success(await rpc.refreshDelegation(caller, { delegationId: first.delegationId }))
			await f.repositories.appSchema.upsertRole({ app: 'builder', roleKey: 'writer', name: 'Writer', permissions: ['project.write'], origin: 'app' })
			await f.repositories.grants.createGrant({
				principalId: f.principal.id,
				app: 'builder',
				permissions: ['project.*'],
				scopeType: 'project',
				scopeValue: 'alpha',
			})
			expect(await rpc.refreshDelegation(caller, { delegationId: first.delegationId })).toEqual({ ok: false, code: 'forbidden' })
		})

		test('source/session/grant expiry and operator TTL bound every refresh; later delegateAccess retry cannot extend the original deadline', async () => {
			const first = await delegated(), initial = await operations()
			const clock = spyOn(Date, 'now').mockReturnValue((first.expiresAt - 90) * 1000)
			try {
				await db.prepare('UPDATE sessions SET expires_at = ? WHERE id = ?').bind(first.expiresAt - 15, f.sessionId).run()
				await db.prepare('UPDATE grants SET expires_at = ? WHERE id = ?').bind(first.expiresAt - 30, f.targetGrant.id).run()
				registration.maxTokenSeconds = 300
				reconfigure()
				expect(success(await rpc.refreshDelegation(caller, { delegationId: first.delegationId })).expiresAt).toBe(first.expiresAt - 30)
				await db.prepare('UPDATE sessions SET expires_at = ? WHERE id = ?').bind(first.expiresAt + 600, f.sessionId).run()
				await db.prepare('UPDATE grants SET expires_at = ? WHERE id = ?').bind(first.expiresAt + 600, f.targetGrant.id).run()
				const reminted = await delegated()
				expect(reminted.delegationId).toBe(first.delegationId)
				expect(reminted.expiresAt).toBeGreaterThan(first.expiresAt)
				expect(success(await rpc.refreshDelegation(caller, { delegationId: first.delegationId })).expiresAt).toBe(first.expiresAt)
				clock.mockReturnValue((first.expiresAt + 1) * 1000)
				expect(await rpc.refreshDelegation(caller, { delegationId: first.delegationId })).toEqual({ ok: false, code: 'forbidden' })
				expect(await operations()).toEqual(initial)
			} finally {
				clock.mockRestore()
			}
		})

		for (const change of ['none', 'revoked', 'restriction', 'expiry', 'app']) {
			test(`principal-bound credential ${change} retains its current restrictions and original lifetime`, async () => {
				const { credential, delegated: first } = await credentialDelegated()
				if (change === 'revoked') await db.prepare('UPDATE credentials SET revoked_at = ? WHERE id = ?').bind(1, credential).run()
				if (change === 'expiry') await db.prepare('UPDATE credentials SET expires_at = ? WHERE id = ?').bind(1, credential).run()
				if (change === 'app') await db.prepare('UPDATE credentials SET app = ? WHERE id = ?').bind('unrelated', credential).run()
				if (change === 'restriction') {
					await db.prepare('UPDATE credential_grants SET action = ? WHERE credential_id = ?').bind('project.read', credential).run()
				}
				const refreshed = await rpc.refreshDelegation(caller, { delegationId: first.delegationId })
				if (change === 'none') expect(success(refreshed).expiresAt).toBeLessThanOrEqual(first.expiresAt)
				else expect(refreshed).toEqual({ ok: false, code: 'forbidden' })
			})
		}

		for (const change of ['none', 'consent', 'client', 'scopes', 'downstream', 'session']) {
			test(`OAuth ${change} revalidates consent, managed client, signed original scopes and complete downstream pairs`, async () => {
				const first = await oauthDelegated(), original = await claims(first.token)
				if (original.authentication?.kind !== 'delegation' || original.authentication.source.kind !== 'oauth') throw new Error('Missing OAuth source')
				if (change === 'consent') await f.repositories.oauth.revokeGrant(original.authentication.source.grantId, f.principal.id)
				if (change === 'client') f.config.clients = []
				if (change === 'session') await f.repositories.sessions.revokeSessionById(f.sessionId)
				const scope = f.config.resources[0]?.scopeGrants[0]
				if (scope === undefined) throw new Error('Missing source scope')
				if (change === 'scopes') scope.permissions = [{ action: 'project.read', scope: { type: 'project', value: 'alpha' } }]
				if (change === 'downstream') scope.downstream = []
				reconfigure()
				const refreshed = await rpc.refreshDelegation(caller, { delegationId: first.delegationId })
				if (change === 'none') {
					const token = await claims(success(refreshed).token)
					expect(token.client_id).toBe(f.clientId)
					expect(token.scope).toBe(original.scope)
					expect(token.authentication).toEqual(original.authentication)
				} else expect(refreshed).toEqual({ ok: false, code: 'forbidden' })
			})
		}

		test('provider and mint-audit outages return sanitized unavailable and never hand out unaudited proofs', async () => {
			const first = await oauthDelegated(), before = await mints()
			const client = f.config.clients[0]
			if (client === undefined) throw new Error('Missing managed client')
			client.metadataUrl += '/uncached'
			reconfigure()
			restore()
			const provider = spyOn(globalThis, 'fetch').mockImplementation(fetchImplementation(async () => {
				throw new Error('private provider diagnostic')
			}))
			restore = () => provider.mockRestore()
			expect(await rpc.refreshDelegation(caller, { delegationId: first.delegationId })).toEqual({ ok: false, code: 'unavailable' })
			provider.mockRestore()
			const healthy = spyOn(globalThis, 'fetch').mockImplementation(fetchImplementation(async () => Response.json(f.metadata)))
			restore = () => healthy.mockRestore()
			const audit = spyOn(f.repositories.oauth, 'recordDelegationMint').mockRejectedValue(new Error('private audit storage diagnostic'))
			try {
				expect(await rpc.refreshDelegation(caller, { delegationId: first.delegationId })).toEqual({ ok: false, code: 'unavailable' })
			} finally {
				audit.mockRestore()
			}
			expect(await mints()).toEqual(before)
			success(await rpc.refreshDelegation(caller, { delegationId: first.delegationId }))
		})

		test('unknown references, caller mismatches, and historical/capability/anonymous sources fail closed', async () => {
			const first = await delegated()
			expect(await rpc.refreshDelegation(caller, { delegationId: 'unknown' })).toEqual({ ok: false, code: 'forbidden' })
			for (const badCaller of [{ ...caller, secret: 'wrong' }, { ...caller, registrationId: 'foreign' }]) {
				expect(await rpc.refreshDelegation(badCaller, { delegationId: first.delegationId })).toEqual({ ok: false, code: 'unauthenticated' })
			}
			const record = await f.repositories.oauth.delegationForRefresh(first.delegationId)
			if (record === null) throw new Error('Missing evidence')
			const provenance = parseAuthenticationProvenance(parseJsonOrNull(record.provenance))
			if (provenance === null) throw new Error('Missing original provenance')
			for (
				const original of [{ kind: 'legacy' }, { kind: 'capability', credentialId: 'anonymous' }, {
					kind: 'credential',
					credentialId: 'missing-principal-bound-credential',
				}]
			) {
				await db.prepare('UPDATE iam_delegations SET provenance = ? WHERE id = ?').bind(JSON.stringify(original), first.delegationId).run()
				expect(await rpc.refreshDelegation(caller, { delegationId: first.delegationId })).toEqual({ ok: false, code: 'forbidden' })
			}
			f.env.DELEGATION_REFRESH_CONFIG = undefined
			expect(await rpc.refreshDelegation(caller, { delegationId: first.delegationId })).toEqual({ ok: false, code: 'not_configured' })
		})
	})
}

test('operator refresh registrations reject noncanonical resources, wildcard pairs, duplicate keys and excess token lifetimes', () => {
	const registration: DelegationRefreshRegistration = {
		registrationId: 'delivery',
		secret: 'separate-delivery-delegation-refresh-key',
		sourceApps: ['builder'],
		targetApp: 'vozka',
		resource: 'https://delivery.example.test/api/automation/rpc',
		targets: [{ action: 'deploy.trigger', target: { appId: 'alpha', env: 'stage' } }],
		maxTokenSeconds: 60,
	}
	expect(parseDelegationRefreshConfig(undefined)).toEqual([])
	expect(parseDelegationRefreshConfig(JSON.stringify([registration]))).toEqual([registration])
	for (
		const value of [
			{ ...registration, targetApp: 'unapproved-service' },
			{ ...registration, resource: 'http://delivery.example.test/api/automation/rpc' },
			{ ...registration, resource: 'https://DELIVERY.example.test/api/automation/rpc' },
			{ ...registration, resource: 'https://user:secret@delivery.example.test/api/automation/rpc' },
			{ ...registration, resource: 'https://delivery.example.test/api/automation/rpc#fragment' },
			{ ...registration, resource: 'https://delivery.example.test/api/automation/rpc?scope=admin' },
			{ ...registration, resource: 'https://delivery.example.test/api/automation/rpc?' },
			{ ...registration, resource: 'https://delivery.example.test/other?scope=admin' },
			{ ...registration, resource: 'https://delivery.example.test/api/automation/rpc/' },
			{ ...registration, sourceApps: ['*'] },
			{ ...registration, sourceApps: ['builder', 'builder'] },
			{ ...registration, maxTokenSeconds: 301 },
			{ ...registration, maxTokenSeconds: 0 },
			{ ...registration, secret: 'short' },
			{ ...registration, sourceJwt: 'private' },
			{ ...registration, targets: [{ action: 'deploy.trigger', target: { appId: '*', env: 'stage' } }] },
		]
	) {
		expect(() => parseDelegationRefreshConfig(JSON.stringify([value]))).toThrow('Invalid DELEGATION_REFRESH_CONFIG')
	}
	expect(() => parseDelegationRefreshConfig(JSON.stringify([registration, registration]))).toThrow('Invalid DELEGATION_REFRESH_CONFIG')
})
