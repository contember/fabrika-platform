import {
	type AuthenticationProvenance,
	buildResourceAccessClaims,
	type DataAuthorityResult,
	type DataAuthoritySnapshot,
	type PrepareDispatchAuthorityInput,
	uuidv7,
} from '@fabrika/auth-core'
import { parseOAuthTokenRequest } from '@fabrika/iam-contract'
import type { SqlDatabase } from '@fabrika/platform'
import { PostgresDatabase } from '@fabrika/platform-node'
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { createIamDataAuthorityRpc, DATA_AUTHORITY_INVOCATION_SECONDS } from '../data-authority'
import { type DataAuthorityRegistration, parseDataAuthorityConfig } from '../data-authority-config'
import { canonicalAuthorityValue } from '../data-authority-values'
import { createIamRepositories } from '../db'
import { delegateAccess } from '../delegation'
import { exchangeOAuthToken } from '../oauth'
import { DATA_AUTHORITY_LIMITS } from '../repositories/data-authority'
import { buildServices } from '../services'
import { getSigner } from '../signing'
import { mintFromKey, mintToken, signAccessToken } from '../tokens'
import { createHarness, TestSqlDatabase } from './helpers/harness'
import { fetchImplementation, oauthFixture } from './helpers/oauth'
import { createPostgres, hasPostgres, postgresUrl, skipReason } from './helpers/postgres'

if (!hasPostgres) console.warn(`data-authority.test.ts ${skipReason}`)

function authority(result: DataAuthorityResult): DataAuthoritySnapshot {
	expect(result.ok).toBe(true)
	if (!result.ok) throw new Error(`Expected authority, got ${result.code}`)
	return result.authority
}

for (const backend of ['sqlite', 'postgres']) {
	describe.skipIf(backend === 'postgres' && !hasPostgres)(`IAM data authority on ${backend}`, () => {
		let db: SqlDatabase
		let close: () => Promise<void>
		let restore: () => void
		let f: Awaited<ReturnType<typeof oauthFixture>>
		let registration: DataAuthorityRegistration
		let rpc: ReturnType<typeof createIamDataAuthorityRpc>
		let input: {
			requestId: string
			sourceApp: string
			sourceAudience: string
			sourceJwt: string
			target: {
				appId: string
				environment: string
				datasetId: string
				revisionId: string
				actionId: string
				constraintsDigest: string
			}
		}
		let caller: { registrationId: string; secret: string }

		beforeEach(async () => {
			if (backend === 'sqlite') {
				const h = createHarness()
				db = new TestSqlDatabase(h.sqlite)
				close = async () => h.sqlite.close()
			} else {
				if (postgresUrl === null) throw new Error('Postgres not configured')
				const fixture = await createPostgres('iam_data_authority')
				const pool = PostgresDatabase.connect(postgresUrl, { connection: { search_path: fixture.schema }, max: 4 })
				db = pool
				close = async () => {
					await pool.close()
					await fixture.close()
				}
			}
			f = await oauthFixture(createIamRepositories(db))
			f.env.DB = db
			registration = {
				registrationId: 'builder-stage',
				secret: 'private-data-registration-secret-32-chars',
				appId: 'builder',
				environment: 'stage',
				sources: [{ app: 'builder', audience: 'builder' }, { app: 'builder', audience: f.authorization.resource }],
				targets: [{
					datasetId: 'alpha',
					revisionId: 'v1',
					actionId: 'project.write',
					constraintsDigest: 'a'.repeat(64),
					permissions: [{ action: 'project.write', scope: { type: 'project', value: 'alpha' } }],
				}],
				integrations: [{ integrationId: 'mail', targetId: 'notifications' }],
				maxDispatchSeconds: 86400,
				maxDispatchAttempts: 3,
			}
			caller = { registrationId: registration.registrationId, secret: registration.secret }
			f.env.DATA_AUTHORITY_CONFIG = JSON.stringify([registration])
			rpc = createIamDataAuthorityRpc(f.env)
			const minted = (await mintToken(buildServices(f.env), f.env, { app: 'builder', session: f.sessionToken, requestId: 'data-mint' })).result
			if (!minted.ok) throw new Error('Missing native token')
			input = {
				requestId: 'establish-1',
				sourceApp: 'builder',
				sourceAudience: 'builder',
				sourceJwt: minted.token,
				target: {
					appId: 'builder',
					environment: 'stage',
					datasetId: 'alpha',
					revisionId: 'v1',
					actionId: 'project.write',
					constraintsDigest: 'a'.repeat(64),
				},
			}
			const stub = spyOn(globalThis, 'fetch').mockImplementation(fetchImplementation(async () => Response.json(f.metadata)))
			restore = () => stub.mockRestore()
		})
		afterEach(async () => {
			restore()
			await close()
		})

		async function rows(table: string) {
			return (await db.prepare(`SELECT * FROM ${table}`).all()).results
		}
		function dispatch(ref: string): PrepareDispatchAuthorityInput {
			return {
				requestId: 'prepare-1',
				authorityRef: ref,
				target: input.target,
				operationId: 'operation-1',
				eventId: 'event-1',
				integrationId: 'mail',
				targetId: 'notifications',
				payloadDigest: 'b'.repeat(64),
				expiresAt: Math.floor(Date.now() / 1000) + 600,
				maxAttempts: 3,
			}
		}

		test('native session proof resolves later live grants despite an empty JWT snapshot; storage has no JWT, key or plaintext reference', async () => {
			await f.repositories.grants.deleteGrant(f.sourceGrant.id)
			const minted = (await mintToken(buildServices(f.env), f.env, { app: 'builder', session: f.sessionToken, requestId: 'empty-snapshot' })).result
			if (!minted.ok) throw new Error('Missing native token')
			await f.repositories.grants.createGrant({
				principalId: f.principal.id,
				app: 'builder',
				permissions: ['project.write'],
				scopeType: 'project',
				scopeValue: 'alpha',
			})
			const result = authority(await rpc.establish(caller, { ...input, sourceJwt: minted.token }))
			expect(result.actorId).toBe(f.principal.id)
			expect(result.provenance).toEqual({ kind: 'session', sessionId: f.sessionId })
			const expectedPermissions = registration.targets[0]?.permissions
			if (expectedPermissions === undefined) throw new Error('Missing target permissions')
			expect(result.permissions).toEqual(expectedPermissions)
			expect(result.expiresAt).toBeLessThanOrEqual(Math.floor(Date.now() / 1000) + 30)
			const persisted = JSON.stringify([
				...await rows('iam_data_authorities'),
				...await rows('iam_data_authority_refs'),
				...await rows('iam_data_authority_operations'),
			])
			for (const secret of [input.sourceJwt, minted.token, f.sessionToken, caller.secret, result.authorityRef]) expect(persisted).not.toContain(secret)
			expect((await rows('iam_data_authority_refs')).length).toBe(1)
			const refreshed = authority(await rpc.refresh(caller, { requestId: 'refresh-1', authorityRef: result.authorityRef, target: input.target }))
			expect(refreshed).toEqual(result)
		})

		test('fresh proof and response-loss retries issue bounded aliases of one frozen identity without extending time or generation', async () => {
			const first = authority(await rpc.establish(caller, input))
			const minted = (await mintToken(buildServices(f.env), f.env, { app: 'builder', session: f.sessionToken, requestId: 'fresh-proof' })).result
			if (!minted.ok) throw new Error('Missing native token')
			const second = authority(await rpc.establish(caller, { ...input, sourceJwt: minted.token }))
			expect(second.authorityRef).not.toBe(first.authorityRef)
			expect({ ...second, authorityRef: first.authorityRef }).toEqual(first)
			expect((await rows('iam_data_authorities')).length).toBe(1)
			const aliases = await db.prepare('SELECT authority_id FROM iam_data_authority_refs').all<{ authority_id: string }>()
			expect(new Set(aliases.results.map((row) => row.authority_id)).size).toBe(1)
			for (let index = 2; index < DATA_AUTHORITY_LIMITS.aliases; index++) authority(await rpc.establish(caller, input))
			expect(await rpc.establish(caller, input)).toEqual({ ok: false, code: 'quota' })
			expect(authority(await rpc.refresh(caller, { requestId: 'old-alias', authorityRef: first.authorityRef, target: input.target }))).toEqual(first)
		})

		test('creation requires a full 30-second window within both the verified proof and live covering grant', async () => {
			const now = Math.floor(Date.now() / 1000)
			const sourceJwt = await signAccessToken(buildServices(f.env), f.env, {
				app: 'builder',
				subject: f.principal.id,
				type: 'user',
				label: f.principal.label,
				permissions: [],
				issuedAt: now,
				expiresAt: now + DATA_AUTHORITY_INVOCATION_SECONDS - 1,
				authentication: { kind: 'session', sessionId: f.sessionId },
			})
			expect(await rpc.establish(caller, { ...input, sourceJwt })).toEqual({ ok: false, code: 'forbidden' })
			await db.prepare('UPDATE grants SET expires_at = ? WHERE id = ?').bind(now + DATA_AUTHORITY_INVOCATION_SECONDS - 1, f.sourceGrant.id).run()
			expect(await rpc.establish(caller, input)).toEqual({ ok: false, code: 'forbidden' })
			expect((await rows('iam_data_authority_operations')).length).toBe(0)
			await db.prepare('UPDATE grants SET expires_at = ? WHERE id = ?').bind(now + 120, f.sourceGrant.id).run()
			const result = authority(await rpc.establish(caller, input))
			const stored = await db.prepare('SELECT created_at, expires_at FROM iam_data_authorities').first<{ created_at: number; expires_at: number }>()
			if (stored === null) throw new Error('Missing creation record')
			expect(stored.expires_at - stored.created_at).toBe(DATA_AUTHORITY_INVOCATION_SECONDS)
			expect(result.expiresAt).toBe(stored.expires_at)
		})

		test('32 competing establishment retries elect one immutable identity and exactly the alias quota', async () => {
			const results = await Promise.all(Array.from({ length: 32 }, () => rpc.establish(caller, input)))
			expect(results.filter((result) => result.ok).length).toBe(DATA_AUTHORITY_LIMITS.aliases)
			expect(results.filter((result) => !result.ok && result.code === 'quota').length).toBe(32 - DATA_AUTHORITY_LIMITS.aliases)
			expect((await rows('iam_data_authorities')).length).toBe(1)
			expect((await rows('iam_data_authority_operations')).length).toBe(1)
			expect((await rows('iam_data_authority_refs')).length).toBe(DATA_AUTHORITY_LIMITS.aliases)
		})

		test('operator registration, source and every target coordinate are independently pinned', async () => {
			expect(await rpc.establish({ ...caller, secret: 'wrong' }, input)).toEqual({ ok: false, code: 'unauthenticated' })
			expect(await rpc.establish({ ...caller, registrationId: 'other' }, input)).toEqual({ ok: false, code: 'unauthenticated' })
			for (const field of ['appId', 'environment', 'datasetId', 'revisionId', 'actionId', 'constraintsDigest']) {
				expect(await rpc.establish(caller, { ...input, target: { ...input.target, [field]: field === 'constraintsDigest' ? 'c'.repeat(64) : 'other' } }))
					.toEqual({ ok: false, code: 'forbidden' })
			}
			expect(await rpc.establish(caller, { ...input, sourceApp: 'other' })).toEqual({ ok: false, code: 'forbidden' })
			expect(await rpc.establish(caller, { ...input, sourceAudience: 'other' })).toEqual({ ok: false, code: 'forbidden' })
			expect((await rows('iam_data_authorities')).length).toBe(0)
		})

		test('foreign and unknown references are indistinguishable; changed authority operation coordinates conflict', async () => {
			const first = authority(await rpc.establish(caller, input))
			registration.targets.push({
				...registration.targets[0],
				datasetId: 'beta',
				revisionId: 'v2',
				actionId: 'project.write',
				constraintsDigest: 'a'.repeat(64),
				permissions: [{ action: 'project.write', scope: { type: 'project', value: 'alpha' } }],
			})
			const foreign = { ...registration, registrationId: 'builder-prod', secret: 'different-private-registration-secret', environment: 'prod' }
			f.env.DATA_AUTHORITY_CONFIG = JSON.stringify([registration, foreign])
			for (const authorityRef of [first.authorityRef, 'A'.repeat(43)]) {
				expect(
					await rpc.refresh({ registrationId: foreign.registrationId, secret: foreign.secret }, {
						requestId: 'foreign',
						authorityRef,
						target: input.target,
					}),
				)
					.toEqual({ ok: false, code: 'not_found' })
			}
			expect(await rpc.establish(caller, { ...input, target: { ...input.target, datasetId: 'beta', revisionId: 'v2' } })).toEqual({
				ok: false,
				code: 'conflict',
			})
			expect(await rpc.refresh(caller, { requestId: 'wrong-target', authorityRef: first.authorityRef, target: { ...input.target, revisionId: 'v2' } }))
				.toEqual({ ok: false, code: 'conflict' })
		})

		for (const change of ['session', 'parent-session', 'principal', 'method', 'covering-grant', 'permission-change', 'operator-digest']) {
			test(`live ${change} revocation invalidates all aliases and cannot rebind to equivalent new grants`, async () => {
				const first = authority(await rpc.establish(caller, input)), second = authority(await rpc.establish(caller, input))
				if (change === 'session') {
					await f.repositories.sessions.revokeSessionByHash((await f.repositories.sessions.getActiveSessionById(f.sessionId))?.token_hash ?? '')
				}
				if (change === 'parent-session') {
					const parent = await f.repositories.sessions.createSession({
						principalId: f.principal.id,
						tokenHash: uuidv7(),
						authenticationMethod: 'password',
						expiresAt: Math.floor(Date.now() / 1000) + 900,
					})
					await db.prepare('UPDATE sessions SET parent_session_id = ? WHERE id = ?').bind(parent, f.sessionId).run()
					await f.repositories.sessions.revokeSessionById(parent)
				}
				if (change === 'principal') await db.prepare('UPDATE principals SET disabled_at = ? WHERE id = ?').bind(1, f.principal.id).run()
				if (change === 'method') {
					f.env.PASSWORD_ENABLED = 'false'
					f.env.OIDC_ENABLED = 'true'
					f.env.OIDC_ISSUER = 'https://idp.test'
					f.env.OIDC_CLIENT_ID = 'client'
					f.env.OIDC_CLIENT_SECRET = 'secret'
				}
				if (change === 'covering-grant') {
					await f.repositories.grants.deleteGrant(f.sourceGrant.id)
					await f.repositories.grants.createGrant({
						principalId: f.principal.id,
						app: 'builder',
						permissions: ['project.write'],
						scopeType: 'project',
						scopeValue: 'alpha',
					})
				}
				if (change === 'permission-change') {
					await db.prepare('UPDATE grants SET permissions = ? WHERE id = ?').bind(JSON.stringify(['project.read']), f.sourceGrant.id).run()
				}
				if (change === 'operator-digest') {
					const target = registration.targets[0]
					if (target === undefined) throw new Error('Missing target')
					target.constraintsDigest = 'd'.repeat(64)
					f.env.DATA_AUTHORITY_CONFIG = JSON.stringify([registration])
				}
				for (const result of [first, second]) {
					expect(await rpc.refresh(caller, { requestId: 'revoked', authorityRef: result.authorityRef, target: input.target }))
						.toEqual({ ok: false, code: 'forbidden' })
				}
				expect((await db.prepare('SELECT id FROM iam_data_authorities WHERE revoked_at IS NOT NULL').all()).results.length).toBe(1)
			})
		}

		test('adding grants cannot widen permissions, alter generation or extend an existing authority', async () => {
			const first = authority(await rpc.establish(caller, input))
			await f.repositories.grants.createGrant({ principalId: f.principal.id, app: 'builder', permissions: ['*'] })
			const refreshed = authority(await rpc.refresh(caller, { requestId: 'new-grant', authorityRef: first.authorityRef, target: input.target }))
			expect(refreshed).toEqual(first)
		})

		test('a broad native grant authorizes only the concrete installed action, without enabling cross-app data authority', async () => {
			await f.repositories.grants.deleteGrant(f.sourceGrant.id)
			await f.repositories.grants.createGrant({ principalId: f.principal.id, app: 'builder', permissions: ['*'] })
			const first = authority(await rpc.establish(caller, input))
			expect(first.permissions).toEqual([{ action: 'project.write', scope: { type: 'project', value: 'alpha' } }])
			registration.appId = 'other'
			f.env.DATA_AUTHORITY_CONFIG = JSON.stringify([registration])
			expect(await rpc.establish(caller, { ...input, requestId: 'cross-app', target: { ...input.target, appId: 'other' } }))
				.toEqual({ ok: false, code: 'forbidden' })
		})

		test('changing a verified backing session under the same operation conflicts even when the actor and coordinates match', async () => {
			authority(await rpc.establish(caller, input))
			const { hashToken } = await import('../secret')
			const session = uuidv7()
			await f.repositories.sessions.createSession({
				principalId: f.principal.id,
				tokenHash: await hashToken(session),
				authenticationMethod: 'password',
				expiresAt: Math.floor(Date.now() / 1000) + 600,
			})
			const minted = (await mintToken(buildServices(f.env), f.env, { app: 'builder', session, requestId: 'different-session-proof' })).result
			if (!minted.ok) throw new Error('Missing second session token')
			expect(await rpc.establish(caller, { ...input, sourceJwt: minted.token })).toEqual({ ok: false, code: 'conflict' })
		})

		test('real role mutation changes the derived generation and revokes pending authority, with no global increment', async () => {
			await f.repositories.grants.deleteGrant(f.sourceGrant.id)
			await f.repositories.appSchema.upsertRole({ app: 'builder', roleKey: 'editor', name: 'Editor', permissions: ['project.write'], origin: 'app' })
			await f.repositories.grants.createGrant({
				principalId: f.principal.id,
				app: 'builder',
				roleKey: 'editor',
				scopeType: 'project',
				scopeValue: 'alpha',
			})
			const first = authority(await rpc.establish(caller, input))
			await db.prepare('UPDATE roles SET permissions = ? WHERE app = ? AND role_key = ?').bind(
				JSON.stringify(['project.write', 'project.read']),
				'builder',
				'editor',
			).run()
			expect(await rpc.refresh(caller, { requestId: 'role-change', authorityRef: first.authorityRef, target: input.target })).toEqual({
				ok: false,
				code: 'forbidden',
			})
			const second = authority(await rpc.establish(caller, { ...input, requestId: 'new-policy-operation' }))
			expect(second.authorityGeneration).not.toBe(first.authorityGeneration)
		})

		test('normal parent expiry does not kill a prepared dispatch child; exact effect retries alias one child without extending it', async () => {
			const first = authority(await rpc.establish(caller, input))
			const request = dispatch(first.authorityRef)
			const child = authority(await rpc.prepareDispatch(caller, request))
			expect(child.authorityGeneration).not.toBe(first.authorityGeneration)
			const retry = authority(await rpc.prepareDispatch(caller, { ...request, requestId: 'response-loss-retry' }))
			expect(retry.authorityRef).not.toBe(child.authorityRef)
			expect({ ...retry, authorityRef: child.authorityRef }).toEqual(child)
			expect(child.expiresAt).toBeGreaterThan(first.expiresAt)
			const clock = spyOn(Date, 'now').mockReturnValue((first.expiresAt + 1) * 1000)
			try {
				expect(authority(await rpc.refresh(caller, { requestId: 'dispatch-after-parent', authorityRef: child.authorityRef, target: input.target })))
					.toEqual(child)
				expect(await rpc.prepareDispatch(caller, { ...request, eventId: 'late-event' })).toEqual({ ok: false, code: 'not_found' })
				await rpc.establish(caller, { ...input, requestId: 'cleanup' })
				expect(authority(await rpc.refresh(caller, { requestId: 'dispatch-after-cleanup', authorityRef: retry.authorityRef, target: input.target })))
					.toEqual(retry)
				expect((await rows('iam_data_authorities')).length).toBe(3)
			} finally {
				clock.mockRestore()
			}
		})

		test('dispatch admission bounds effects, immutable payload, integration pairs, deadline, attempt count and source expiry', async () => {
			const now = Date.now()
			const clock = spyOn(Date, 'now').mockReturnValue(now)
			try {
				const parent = authority(await rpc.establish(caller, input)), request = dispatch(parent.authorityRef)
				for (const changes of [{ integrationId: 'other' }, { targetId: 'other' }]) {
					expect(await rpc.prepareDispatch(caller, { ...request, ...changes })).toEqual({ ok: false, code: 'forbidden' })
				}
				for (const changes of [{ expiresAt: 1 }, { expiresAt: Math.floor(Date.now() / 1000) + 86401 }, { maxAttempts: 4 }]) {
					expect(await rpc.prepareDispatch(caller, { ...request, ...changes })).toEqual({ ok: false, code: 'invalid_input' })
				}
				const child = authority(await rpc.prepareDispatch(caller, request))
				expect(child.expiresAt).toBeLessThanOrEqual(Math.floor(Date.now() / 1000) + 300)
				expect(await rpc.prepareDispatch(caller, { ...request, eventId: 'request-rebound-event' })).toEqual({ ok: false, code: 'conflict' })
				for (const changes of [{ payloadDigest: 'c'.repeat(64) }, { expiresAt: request.expiresAt + 1 }, { maxAttempts: 1 }]) {
					expect(await rpc.prepareDispatch(caller, { ...request, ...changes })).toEqual({ ok: false, code: 'conflict' })
				}
				await f.repositories.grants.deleteGrant(f.sourceGrant.id)
				expect(await rpc.refresh(caller, { requestId: 'dispatch-revoked', authorityRef: child.authorityRef, target: input.target })).toEqual({
					ok: false,
					code: 'forbidden',
				})
			} finally {
				clock.mockRestore()
			}
		})

		test('a parent deadline crossed while issuing an alias refuses preparation without invalidating an existing child', async () => {
			const parent = authority(await rpc.establish(caller, input)), request = dispatch(parent.authorityRef)
			const child = authority(await rpc.prepareDispatch(caller, request))
			const issue = f.repositories.dataAuthority.alias.bind(f.repositories.dataAuthority)
			const clock = spyOn(Date, 'now')
			const stub = spyOn(f.repositories.dataAuthority, 'alias').mockImplementation(async (row, hash) => {
				const issued = await issue(row, hash)
				clock.mockReturnValue((parent.expiresAt + 1) * 1000)
				return issued
			})
			try {
				expect(await rpc.prepareDispatch(caller, request)).toEqual({ ok: false, code: 'forbidden' })
				expect(authority(await rpc.refresh(caller, { requestId: 'still-committed', authorityRef: child.authorityRef, target: input.target }))).toEqual(
					child,
				)
			} finally {
				stub.mockRestore()
				clock.mockRestore()
			}
		})

		test('expired reservations are pruned but operation receipts cannot resurrect or extend expired authority', async () => {
			const first = authority(await rpc.establish(caller, input))
			await db.prepare('UPDATE iam_data_authorities SET expires_at = ?').bind(1).run()
			await db.prepare('UPDATE iam_data_authority_refs SET expires_at = ?').bind(1).run()
			authority(await rpc.establish(caller, { ...input, requestId: 'cleanup' }))
			expect((await rows('iam_data_authorities')).length).toBe(1)
			expect((await rows('iam_data_authority_refs')).length).toBe(1)
			expect(await rpc.establish(caller, input)).toEqual({ ok: false, code: 'forbidden' })
			expect(await rpc.refresh(caller, { requestId: 'expired-alias', authorityRef: first.authorityRef, target: input.target })).toEqual({
				ok: false,
				code: 'not_found',
			})
		})

		test('real credential JWT observes signed permissions, live inline restrictions, credential expiry and revocation', async () => {
			const key = 'px_data-authority-key'
			const { hashToken } = await import('../secret')
			const credentialId = await f.repositories.credentials.createCredential({
				principalId: f.principal.id,
				app: 'builder',
				tokenHash: await hashToken(key),
				issuedBy: f.principal.id,
				expiresAt: Math.floor(Date.now() / 1000) + 180,
				grants: [{ action: 'project.write', scopeType: 'project', scopeValue: 'alpha' }],
			})
			const minted = (await mintFromKey(buildServices(f.env), f.env, { app: 'builder', key, requestId: 'credential-proof' })).result
			if (!minted.ok) throw new Error('Missing credential token')
			const result = authority(await rpc.establish(caller, { ...input, sourceJwt: minted.token }))
			expect(result.provenance).toEqual({ kind: 'credential', credentialId })
			await db.prepare('UPDATE credential_grants SET action = ? WHERE credential_id = ?').bind('project.read', credentialId).run()
			expect(await rpc.refresh(caller, { requestId: 'credential-downscope', authorityRef: result.authorityRef, target: input.target })).toEqual({
				ok: false,
				code: 'forbidden',
			})
			await f.repositories.credentials.revokeCredential(credentialId)
			expect(await rpc.establish(caller, { ...input, requestId: 'revoked-credential', sourceJwt: minted.token })).toEqual({
				ok: false,
				code: 'forbidden',
			})
		})

		test('a real principal-bound service credential supports data authority without interactive session privileges', async () => {
			const principal = await f.repositories.principals.createService('Data service')
			await f.repositories.grants.createGrant({
				principalId: principal.id,
				app: 'builder',
				permissions: ['project.write'],
				scopeType: 'project',
				scopeValue: 'alpha',
			})
			const { hashToken } = await import('../secret')
			const key = 'px_service-data-key'
			await f.repositories.credentials.createCredential({
				principalId: principal.id,
				app: 'builder',
				tokenHash: await hashToken(key),
				issuedBy: f.principal.id,
				expiresAt: Math.floor(Date.now() / 1000) + 120,
				grants: [],
			})
			const minted = (await mintFromKey(buildServices(f.env), f.env, { app: 'builder', key, requestId: 'service-proof' })).result
			if (!minted.ok) throw new Error('Missing service token')
			const result = authority(await rpc.establish(caller, { ...input, sourceJwt: minted.token }))
			expect(result.actorId).toBe(principal.id)
			expect(result.principalType).toBe('service')
			expect(result.provenance.kind).toBe('credential')
		})

		test('credential proofs cannot gain permissions added after JWT minting, and anonymous credentials cannot back data authority', async () => {
			const { hashToken } = await import('../secret')
			const key = 'px_signed-ceiling-proof'
			await f.repositories.credentials.createCredential({
				principalId: f.principal.id,
				app: 'builder',
				tokenHash: await hashToken(key),
				issuedBy: f.principal.id,
				expiresAt: Math.floor(Date.now() / 1000) + 180,
				grants: [],
			})
			await f.repositories.grants.deleteGrant(f.sourceGrant.id)
			await f.repositories.grants.createGrant({
				principalId: f.principal.id,
				app: 'builder',
				permissions: ['project.read'],
				scopeType: 'project',
				scopeValue: 'alpha',
			})
			const minted = (await mintFromKey(buildServices(f.env), f.env, { app: 'builder', key, requestId: 'before-write-grant' })).result
			if (!minted.ok) throw new Error('Missing bounded credential proof')
			await f.repositories.grants.createGrant({
				principalId: f.principal.id,
				app: 'builder',
				permissions: ['project.write'],
				scopeType: 'project',
				scopeValue: 'alpha',
			})
			expect(await rpc.establish(caller, { ...input, sourceJwt: minted.token })).toEqual({ ok: false, code: 'forbidden' })
			const anonymousKey = 'px_anonymous-data-proof'
			await f.repositories.credentials.createCredential({
				app: 'builder',
				tokenHash: await hashToken(anonymousKey),
				issuedBy: f.principal.id,
				grants: [{ action: 'project.write', scopeType: 'project', scopeValue: 'alpha' }],
			})
			const anonymous = (await mintFromKey(buildServices(f.env), f.env, { app: 'builder', key: anonymousKey, requestId: 'anonymous-proof' })).result
			if (!anonymous.ok) throw new Error('Missing anonymous proof')
			expect(await rpc.establish(caller, { ...input, sourceJwt: anonymous.token })).toEqual({ ok: false, code: 'forbidden' })
		})

		test('real OAuth profile is bounded by signed scopes, consent, configured client and session/grant revocation', async () => {
			const approved = await f.approve(), exchange = parseOAuthTokenRequest(approved.exchange)
			if (exchange === null) throw new Error('Invalid exchange input')
			const token = await exchangeOAuthToken(f.services, f.env, exchange)
			if (token === null) throw new Error('Missing OAuth token')
			const result = authority(await rpc.establish(caller, { ...input, sourceJwt: token.access_token, sourceAudience: f.authorization.resource }))
			expect(result.provenance.kind).toBe('oauth')
			f.config.clients = []
			f.env.OAUTH_CONFIG = JSON.stringify(f.config)
			expect(await rpc.refresh(caller, { requestId: 'client-disabled', authorityRef: result.authorityRef, target: input.target })).toEqual({
				ok: false,
				code: 'forbidden',
			})
		})

		for (const change of ['consent', 'session', 'grant', 'scope-ceiling']) {
			test(`OAuth ${change} revocation denies both fresh retries and existing aliases`, async () => {
				const approved = await f.approve(), exchange = parseOAuthTokenRequest(approved.exchange)
				if (exchange === null) throw new Error('Invalid exchange input')
				const token = await exchangeOAuthToken(f.services, f.env, exchange)
				if (token === null) throw new Error('Missing OAuth token')
				const oauthInput = { ...input, sourceJwt: token.access_token, sourceAudience: f.authorization.resource }
				const result = authority(await rpc.establish(caller, oauthInput))
				if (result.provenance.kind !== 'oauth') throw new Error('Missing OAuth provenance')
				if (change === 'consent') await db.prepare('UPDATE oauth_grants SET revoked_at = ? WHERE id = ?').bind(1, result.provenance.grantId).run()
				if (change === 'session') await f.repositories.sessions.revokeSessionById(f.sessionId)
				if (change === 'grant') await f.repositories.grants.deleteGrant(f.sourceGrant.id)
				if (change === 'scope-ceiling') {
					const scope = f.config.resources[0]?.scopeGrants[0]
					if (scope === undefined) throw new Error('Missing configured scope')
					scope.permissions = [{ action: 'project.read', scope: { type: 'project', value: 'alpha' } }]
					f.env.OAUTH_CONFIG = JSON.stringify(f.config)
				}
				expect(await rpc.establish(caller, oauthInput)).toEqual({ ok: false, code: 'forbidden' })
				expect(await rpc.refresh(caller, { requestId: 'oauth-revoked', authorityRef: result.authorityRef, target: input.target })).toEqual({
					ok: false,
					code: 'forbidden',
				})
			})
		}

		test('an OAuth metadata outage refuses refresh without revoking valid immutable authority or leaking the provider error', async () => {
			const approved = await f.approve(), exchange = parseOAuthTokenRequest(approved.exchange)
			if (exchange === null) throw new Error('Invalid exchange input')
			const token = await exchangeOAuthToken(f.services, f.env, exchange)
			if (token === null) throw new Error('Missing OAuth token')
			const result = authority(await rpc.establish(caller, { ...input, sourceJwt: token.access_token, sourceAudience: f.authorization.resource }))
			const client = f.config.clients[0]
			if (client === undefined) throw new Error('Missing configured client')
			const metadataUrl = client.metadataUrl
			client.metadataUrl = `${metadataUrl}/uncached`
			f.env.OAUTH_CONFIG = JSON.stringify(f.config)
			restore()
			const stub = spyOn(globalThis, 'fetch').mockImplementation(fetchImplementation(async () => {
				throw new Error('private provider diagnostic')
			}))
			restore = () => stub.mockRestore()
			const refresh = { requestId: 'metadata-outage', authorityRef: result.authorityRef, target: input.target }
			expect(await rpc.refresh(caller, refresh)).toEqual({ ok: false, code: 'unavailable' })
			expect((await db.prepare('SELECT id FROM iam_data_authorities WHERE revoked_at IS NOT NULL').all()).results.length).toBe(0)
			client.metadataUrl = metadataUrl
			f.env.OAUTH_CONFIG = JSON.stringify(f.config)
			expect(authority(await rpc.refresh(caller, refresh))).toEqual(result)
		})

		test('delegated resource requires real immutable operation and mint-jti evidence; flattened signed forgery is refused', async () => {
			const approved = await f.approve(), exchange = parseOAuthTokenRequest(approved.exchange)
			if (exchange === null) throw new Error('Invalid exchange input')
			const token = await exchangeOAuthToken(f.services, f.env, exchange)
			if (token === null) throw new Error('Missing OAuth token')
			const delegated = await delegateAccess(f.services, f.env, {
				requestId: 'data-delegation',
				sourceApp: 'builder',
				credential: token.access_token,
				targetApp: 'control',
				resource: f.downstream.resource,
				permissions: f.downstream.permissions,
				targets: f.downstream.targets,
			})
			if (!delegated.ok) throw new Error('Missing real delegation')
			const controlRegistration: DataAuthorityRegistration = {
				...registration,
				appId: 'alpha',
				sources: [{ app: 'control', audience: f.downstream.resource }],
				targets: [{
					datasetId: 'alpha',
					revisionId: 'v1',
					actionId: 'deploy.trigger',
					constraintsDigest: 'a'.repeat(64),
					permissions: [{ action: 'deploy.trigger', scope: { type: 'app', value: 'alpha' } }],
				}],
			}
			f.env.DATA_AUTHORITY_CONFIG = JSON.stringify([controlRegistration])
			const delegatedInput = {
				...input,
				sourceApp: 'control',
				sourceAudience: f.downstream.resource,
				sourceJwt: delegated.token,
				target: { ...input.target, appId: 'alpha', actionId: 'deploy.trigger' },
			}
			const result = authority(await rpc.establish(caller, delegatedInput))
			f.env.DATA_AUTHORITY_CONFIG = JSON.stringify([{ ...controlRegistration, environment: 'prod' }])
			expect(await rpc.establish(caller, { ...delegatedInput, requestId: 'mixed-pair', target: { ...delegatedInput.target, environment: 'prod' } }))
				.toEqual({ ok: false, code: 'forbidden' })
			f.env.DATA_AUTHORITY_CONFIG = JSON.stringify([controlRegistration])
			const child = authority(await rpc.prepareDispatch(caller, { ...dispatch(result.authorityRef), target: delegatedInput.target }))
			expect(child.expiresAt).toBeLessThanOrEqual(delegated.expiresAt)
			if (result.provenance.kind !== 'delegation') throw new Error('Missing delegated provenance')
			const forged = await (await getSigner(f.env)).sign(buildResourceAccessClaims({
				iss: f.env.ISSUER,
				app: 'control',
				resource: f.downstream.resource,
				subject: f.principal.id,
				type: 'user',
				label: f.principal.label,
				permissions: f.downstream.permissions.map((permission) => ({ ...permission, source: 'grant' })),
				issuedAt: Math.floor(Date.now() / 1000),
				expiresAt: delegated.expiresAt,
				clientId: f.clientId,
				scopes: ['project.write'],
				tokenId: 'invented-jti',
				authentication: result.provenance,
			}))
			expect(await rpc.establish(caller, { ...delegatedInput, requestId: 'forged', sourceJwt: forged })).toEqual({ ok: false, code: 'forbidden' })
			await f.repositories.grants.deleteGrant(f.targetGrant.id)
			expect(await rpc.refresh(caller, { requestId: 'delegated-target-grant', authorityRef: result.authorityRef, target: delegatedInput.target }))
				.toEqual({ ok: false, code: 'forbidden' })
		})

		for (const kind of ['session', 'credential']) {
			test(`real ${kind}-backed delegation retains original source bounds and a fresh mint cannot extend existing data authority`, async () => {
				const { hashToken } = await import('../secret')
				let sourceJwt = input.sourceJwt
				if (kind === 'session') {
					f.config.nativeCeilings.push({
						sourceApp: 'builder',
						principalId: f.principal.id,
						authentication: { kind: 'session', sessionId: f.sessionId },
						downstream: [f.downstream],
					})
				} else {
					const key = 'px_native-delegation-data-proof'
					const credentialId = await f.repositories.credentials.createCredential({
						principalId: f.principal.id,
						app: 'builder',
						tokenHash: await hashToken(key),
						issuedBy: f.principal.id,
						expiresAt: Math.floor(Date.now() / 1000) + 120,
						grants: [],
					})
					f.config.nativeCeilings.push({
						sourceApp: 'builder',
						principalId: f.principal.id,
						authentication: { kind: 'credential', credentialId },
						downstream: [f.downstream],
					})
					const minted = (await mintFromKey(buildServices(f.env), f.env, { app: 'builder', key, requestId: 'native-delegation-proof' })).result
					if (!minted.ok) throw new Error('Missing credential proof')
					sourceJwt = minted.token
				}
				f.env.OAUTH_CONFIG = JSON.stringify(f.config)
				const delegationInput = {
					requestId: 'native-data-delegation',
					sourceApp: 'builder',
					credential: sourceJwt,
					targetApp: 'control',
					resource: f.downstream.resource,
					permissions: f.downstream.permissions,
					targets: f.downstream.targets,
				}
				const delegated = await delegateAccess(f.services, f.env, delegationInput)
				if (!delegated.ok) throw new Error('Missing native-backed delegation')
				f.env.DATA_AUTHORITY_CONFIG = JSON.stringify([{
					...registration,
					appId: 'alpha',
					sources: [{ app: 'control', audience: f.downstream.resource }],
					targets: [{
						datasetId: 'alpha',
						revisionId: 'v1',
						actionId: 'deploy.trigger',
						constraintsDigest: 'a'.repeat(64),
						permissions: [{ action: 'deploy.trigger', scope: { type: 'app', value: 'alpha' } }],
					}],
				}])
				const delegatedInput = {
					...input,
					sourceApp: 'control',
					sourceAudience: f.downstream.resource,
					sourceJwt: delegated.token,
					target: { ...input.target, appId: 'alpha', actionId: 'deploy.trigger' },
				}
				const first = authority(await rpc.establish(caller, delegatedInput))
				const reminted = await delegateAccess(f.services, f.env, delegationInput)
				if (!reminted.ok) throw new Error('Missing delegation remint')
				expect(reminted.delegationId).toBe(delegated.delegationId)
				expect(reminted.token).not.toBe(delegated.token)
				const alias = authority(await rpc.establish(caller, { ...delegatedInput, sourceJwt: reminted.token }))
				expect({ ...alias, authorityRef: first.authorityRef }).toEqual(first)
				const child = authority(await rpc.prepareDispatch(caller, { ...dispatch(first.authorityRef), target: delegatedInput.target }))
				expect(child.expiresAt).toBeLessThanOrEqual(delegated.expiresAt)
				f.config.nativeCeilings = []
				f.env.OAUTH_CONFIG = JSON.stringify(f.config)
				for (const snapshot of [first, alias, child]) {
					expect(await rpc.refresh(caller, { requestId: 'native-ceiling-removed', authorityRef: snapshot.authorityRef, target: delegatedInput.target }))
						.toEqual({ ok: false, code: 'forbidden' })
				}
			})
		}

		test('legacy, anonymous, capability and wrongly signed or expired source proofs never allocate authority', async () => {
			const now = Math.floor(Date.now() / 1000)
			const authentications: (AuthenticationProvenance | undefined)[] = [undefined, { kind: 'capability', tokenId: 'capability-1' }]
			for (const authentication of authentications) {
				const sourceJwt = await signAccessToken(buildServices(f.env), f.env, {
					app: 'builder',
					subject: f.principal.id,
					type: 'user',
					label: f.principal.label,
					permissions: [],
					issuedAt: now,
					expiresAt: now + 300,
					authentication,
				})
				expect(await rpc.establish(caller, { ...input, sourceJwt })).toEqual({ ok: false, code: 'forbidden' })
			}
			expect(await rpc.establish(caller, { ...input, sourceJwt: `${input.sourceJwt}tampered` })).toEqual({ ok: false, code: 'forbidden' })
			const sourceJwt = await signAccessToken(buildServices(f.env), f.env, {
				app: 'builder',
				subject: f.principal.id,
				type: 'user',
				label: f.principal.label,
				permissions: [],
				issuedAt: now - 100,
				expiresAt: now - 1,
				authentication: { kind: 'session', sessionId: f.sessionId },
			})
			expect(await rpc.establish(caller, { ...input, sourceJwt })).toEqual({ ok: false, code: 'forbidden' })
			expect((await rows('iam_data_authorities')).length).toBe(0)
		})

		test('backend failures fail closed and do not expose exceptions or retry allocations', async () => {
			const stub = spyOn(f.repositories.dataAuthority, 'operation').mockRejectedValue(new Error('private database diagnostic'))
			expect(await rpc.establish(caller, input)).toEqual({ ok: false, code: 'unavailable' })
			stub.mockRestore()
			expect((await rows('iam_data_authorities')).length).toBe(0)
		})

		test('a late reservation SQL failure rolls back the operation receipt and authority before a clean retry', async () => {
			const prepare = db.prepare.bind(db)
			const stub = spyOn(db, 'prepare').mockImplementation((sql) =>
				sql.startsWith('INSERT INTO iam_data_authorities')
					? prepare("INSERT INTO iam_data_authority_lock (id, witness) VALUES (1, 'rollback')")
					: prepare(sql)
			)
			expect(await rpc.establish(caller, input)).toEqual({ ok: false, code: 'unavailable' })
			stub.mockRestore()
			for (const table of ['iam_data_authorities', 'iam_data_authority_operations', 'iam_data_authority_refs']) {
				expect((await rows(table)).length).toBe(0)
			}
			authority(await rpc.establish(caller, input))
		})

		test('dispatch-child admission is atomic under competing distinct events and never creates an orphan receipt', async () => {
			const parent = authority(await rpc.establish(caller, input)), request = dispatch(parent.authorityRef)
			const results = await Promise.all(Array.from({ length: 40 }, (_, index) =>
				rpc.prepareDispatch(caller, {
					...request,
					requestId: `prepare-${index}`,
					eventId: `event-${index}`,
				})))
			expect(results.filter((result) => result.ok).length).toBe(DATA_AUTHORITY_LIMITS.dispatches)
			expect(results.filter((result) => !result.ok && result.code === 'quota').length).toBe(40 - DATA_AUTHORITY_LIMITS.dispatches)
			expect((await rows('iam_data_authorities')).length).toBe(DATA_AUTHORITY_LIMITS.dispatches + 1)
			expect((await rows('iam_data_authority_operations')).length).toBe(DATA_AUTHORITY_LIMITS.dispatches * 2 + 1)
		})

		test('competing effects sharing one dispatch request ID commit only one effect and refuse immutable request rebinding', async () => {
			const parent = authority(await rpc.establish(caller, input)), request = dispatch(parent.authorityRef)
			const results = await Promise.all(
				Array.from({ length: 16 }, (_, index) => rpc.prepareDispatch(caller, { ...request, eventId: `racing-${index}` })),
			)
			expect(results.filter((result) => result.ok).length).toBe(1)
			expect(results.filter((result) => !result.ok && result.code === 'conflict').length).toBe(15)
			expect((await rows('iam_data_authorities')).length).toBe(2)
			expect((await rows('iam_data_authority_operations')).length).toBe(3)
		})

		test('immutable receipt capacity admits neither a partial dispatch reservation nor an unrecorded retry, while existing aliases remain usable', async () => {
			const parent = authority(await rpc.establish(caller, input))
			const receipt = await db.prepare('SELECT * FROM iam_data_authority_operations').first<
				{ authority_id: string; input_digest: string; expires_at: number }
			>()
			if (receipt === null) throw new Error('Missing quota receipt')
			await db.batch(
				Array.from({ length: DATA_AUTHORITY_LIMITS.registrationReceipts - 2 }, (_, index) =>
					db.prepare(`INSERT INTO iam_data_authority_operations
				(registration_id, kind, operation_key, authority_id, input_digest, expires_at) VALUES (?, 'invocation', ?, ?, ?, ?)`)
						.bind(caller.registrationId, `retained-${index}`, receipt.authority_id, receipt.input_digest, receipt.expires_at)),
			)
			expect(await rpc.prepareDispatch(caller, dispatch(parent.authorityRef))).toEqual({ ok: false, code: 'quota' })
			expect((await rows('iam_data_authorities')).length).toBe(1)
			expect((await rows('iam_data_authority_operations')).length).toBe(DATA_AUTHORITY_LIMITS.registrationReceipts - 1)
			authority(await rpc.establish(caller, { ...input, requestId: 'last-receipt' }))
			expect(await rpc.establish(caller, { ...input, requestId: 'over-receipt-cap' })).toEqual({ ok: false, code: 'quota' })
			expect(authority(await rpc.refresh(caller, { requestId: 'receipt-cap-refresh', authorityRef: parent.authorityRef, target: input.target })))
				.toEqual(parent)
			const retry = authority(await rpc.establish(caller, input))
			expect({ ...retry, authorityRef: parent.authorityRef }).toEqual(parent)
		})

		for (const quota of ['registration', 'deployment']) {
			test(`${quota} reservation quota rejects competing calls and releases expired unused state`, async () => {
				authority(await rpc.establish(caller, input))
				const stored = await db.prepare('SELECT id FROM iam_data_authorities').first<{ id: string }>()
				if (stored === null) throw new Error('Missing quota seed')
				const count = quota === 'registration' ? DATA_AUTHORITY_LIMITS.registration : DATA_AUTHORITY_LIMITS.deployment
				const statements = Array.from({ length: count - 1 }, (_, index) =>
					db.prepare(`INSERT INTO iam_data_authorities
					(id, registration_id, kind, parent_id, target_json, source_json, permissions_json, grant_ids_json, witnesses_json,
					generation, effect_json, created_at, expires_at)
					SELECT ?, ?, kind, parent_id, target_json, source_json, permissions_json, grant_ids_json, witnesses_json,
					generation, effect_json, created_at, expires_at FROM iam_data_authorities WHERE id = ?`)
						.bind(`quota-${index}`, quota === 'registration' ? caller.registrationId : `other-${index}`, stored.id))
				await db.batch(statements)
				const results = await Promise.all(Array.from({ length: 8 }, (_, index) => rpc.establish(caller, { ...input, requestId: `quota-call-${index}` })))
				for (const result of results) expect(result).toEqual({ ok: false, code: 'quota' })
				expect((await rows('iam_data_authority_operations')).length).toBe(1)
				await db.prepare('UPDATE iam_data_authorities SET expires_at = ?').bind(1).run()
				await db.prepare('UPDATE iam_data_authority_refs SET expires_at = ?').bind(1).run()
				authority(await rpc.establish(caller, { ...input, requestId: 'quota-released' }))
				expect((await rows('iam_data_authorities')).length).toBe(1)
			})
		}
	})
}

test('data authority configuration is independently closed, strict, bounded and secret-safe', () => {
	expect(parseDataAuthorityConfig(undefined)).toEqual([])
	for (const value of ['{}', 'not-json', JSON.stringify([{ registrationId: 'private-secret-leak' }])]) {
		expect(() => parseDataAuthorityConfig(value)).toThrow('Invalid DATA_AUTHORITY_CONFIG')
	}
	expect(canonicalAuthorityValue({ b: 1, a: { d: 2, c: 3 } })).toBe(canonicalAuthorityValue({ a: { c: 3, d: 2 }, b: 1 }))
})
