import { type DataAuthorityResult, type DataAuthoritySnapshot, parseDataAuthorityPermissions } from '@fabrika/auth-core'
import type { SqlDatabase } from '@fabrika/platform'
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { createIamDataAuthorityRpc } from '../data-authority'
import type { DataAuthorityRegistration } from '../data-authority-config'
import { createIamRepositories } from '../db'
import { delegateAccess } from '../delegation'
import { buildServices } from '../services'
import { mintToken } from '../tokens'
import { createHarness, TestSqlDatabase } from './helpers/harness'
import { oauthFixture } from './helpers/oauth'
import { createPostgres, hasPostgres, skipReason } from './helpers/postgres'

if (!hasPostgres) console.warn(`data-authority-delegation.test.ts ${skipReason}`)

function authority(result: DataAuthorityResult): DataAuthoritySnapshot {
	expect(result.ok).toBe(true)
	if (!result.ok) throw new Error(`Expected authority, got ${result.code}`)
	return result.authority
}

interface OriginalDelegation {
	grant_ids: string
	source_permissions: string | null
	coordinate_digest: string
	expires_at: number
}

for (const backend of ['sqlite', 'postgres']) {
	describe.skipIf(backend === 'postgres' && !hasPostgres)(`original delegation data authority on ${backend}`, () => {
		let db: SqlDatabase
		let close: () => Promise<void>
		let f: Awaited<ReturnType<typeof oauthFixture>>
		let rpc: ReturnType<typeof createIamDataAuthorityRpc>
		const caller = { registrationId: 'alpha-stage', secret: 'private-data-delegation-registration-key' }
		const target = {
			appId: 'alpha',
			environment: 'stage',
			datasetId: 'alpha',
			revisionId: 'v1',
			actionId: 'deploy.trigger',
			constraintsDigest: 'a'.repeat(64),
		}

		beforeEach(async () => {
			if (backend === 'sqlite') {
				const h = createHarness()
				db = new TestSqlDatabase(h.sqlite)
				close = async () => h.sqlite.close()
			} else {
				const fixture = await createPostgres('iam_data_delegation_original')
				db = fixture.db
				close = fixture.close
			}
			f = await oauthFixture(createIamRepositories(db))
			f.env.DB = db
			f.config.nativeCeilings.push({
				sourceApp: 'builder',
				principalId: f.principal.id,
				authentication: { kind: 'session', sessionId: f.sessionId },
				downstream: [f.downstream],
			})
			f.env.OAUTH_CONFIG = JSON.stringify(f.config)
			const registration: DataAuthorityRegistration = {
				...caller,
				appId: 'alpha',
				environment: 'stage',
				sources: [{ app: 'control', audience: f.downstream.resource }],
				targets: [{
					datasetId: target.datasetId,
					revisionId: target.revisionId,
					actionId: target.actionId,
					constraintsDigest: target.constraintsDigest,
					permissions: [{ action: 'deploy.trigger', scope: { type: 'app', value: 'alpha' } }],
				}],
				integrations: [{ integrationId: 'mail', targetId: 'notifications' }],
				maxDispatchSeconds: 86400,
				maxDispatchAttempts: 3,
			}
			f.env.DATA_AUTHORITY_CONFIG = JSON.stringify([registration])
			rpc = createIamDataAuthorityRpc(f.env)
		})
		afterEach(async () => {
			await close()
		})

		async function delegate() {
			const native = (await mintToken(buildServices(f.env), f.env, { app: 'builder', session: f.sessionToken, requestId: 'fresh-source-proof' })).result
			if (!native.ok) throw new Error('Missing native source proof')
			const result = await delegateAccess(f.services, f.env, {
				requestId: 'immutable-delegation',
				sourceApp: 'builder',
				credential: native.token,
				targetApp: 'control',
				resource: f.downstream.resource,
				permissions: f.downstream.permissions,
				targets: f.downstream.targets,
			})
			expect(result.ok).toBe(true)
			if (!result.ok) throw new Error(`Expected delegation mint, got ${result.reason}`)
			return result
		}

		function establishInput(token: string, requestId = 'first-data-establish') {
			return { requestId, sourceApp: 'control', sourceAudience: f.downstream.resource, sourceJwt: token, target }
		}

		function dispatchInput(parent: DataAuthoritySnapshot) {
			return {
				requestId: 'prepare-original-bound',
				authorityRef: parent.authorityRef,
				target,
				operationId: 'deploy-operation',
				eventId: 'deploy-event',
				integrationId: 'mail',
				targetId: 'notifications',
				payloadDigest: 'b'.repeat(64),
				expiresAt: Math.floor(Date.now() / 1000) + 600,
				maxAttempts: 3,
			}
		}

		async function original(id: string): Promise<OriginalDelegation> {
			const row = await db.prepare('SELECT grant_ids, source_permissions, coordinate_digest, expires_at FROM iam_delegations WHERE id = ?')
				.bind(id).first<OriginalDelegation>()
			if (row === null) throw new Error('Missing immutable delegation evidence')
			return row
		}

		for (
			const change of [
				'source-replacement',
				'target-replacement',
				'source-action',
				'source-scope-value',
				'source-scope-type',
				'source-app',
				'source-principal',
				'source-expiry',
			]
		) {
			test(`${change} cannot be rebound by a valid fresh mint, and all existing authority aliases lose their backing`, async () => {
				const first = await delegate(), initial = await original(first.delegationId)
				const parent = authority(await rpc.establish(caller, establishInput(first.token)))
				const alias = authority(await rpc.establish(caller, establishInput(first.token)))
				const child = authority(await rpc.prepareDispatch(caller, dispatchInput(parent)))
				if (change === 'target-replacement') {
					await f.repositories.grants.deleteGrant(f.targetGrant.id)
					await f.repositories.grants.createGrant({
						principalId: f.principal.id,
						app: 'control',
						permissions: ['deploy.trigger'],
						scopeType: 'app',
						scopeValue: 'alpha',
					})
				} else {
					if (change === 'source-replacement') await f.repositories.grants.deleteGrant(f.sourceGrant.id)
					if (change === 'source-action') {
						await db.prepare('UPDATE grants SET permissions = ? WHERE id = ?').bind(JSON.stringify(['project.read']), f.sourceGrant.id).run()
					}
					if (change === 'source-scope-value') await db.prepare('UPDATE grants SET scope_value = ? WHERE id = ?').bind('beta', f.sourceGrant.id).run()
					if (change === 'source-scope-type') await db.prepare('UPDATE grants SET scope_type = ? WHERE id = ?').bind('workspace', f.sourceGrant.id).run()
					if (change === 'source-app') await db.prepare('UPDATE grants SET app = ? WHERE id = ?').bind('unrelated', f.sourceGrant.id).run()
					if (change === 'source-principal') {
						const other = await f.repositories.principals.createService('Unrelated grant owner')
						await db.prepare('UPDATE grants SET principal_id = ? WHERE id = ?').bind(other.id, f.sourceGrant.id).run()
					}
					if (change === 'source-expiry') await db.prepare('UPDATE grants SET expires_at = ? WHERE id = ?').bind(1, f.sourceGrant.id).run()
					if (change !== 'source-action') {
						await f.repositories.grants.createGrant({
							principalId: f.principal.id,
							app: 'builder',
							permissions: ['project.write'],
							scopeType: 'project',
							scopeValue: 'alpha',
						})
					}
				}
				const reminted = await delegate()
				expect(reminted.delegationId).toBe(first.delegationId)
				expect(await original(first.delegationId)).toEqual(initial)
				expect(await rpc.establish(caller, establishInput(reminted.token, 'after-remint'))).toEqual({ ok: false, code: 'forbidden' })
				for (const snapshot of [parent, alias, child]) {
					expect(await rpc.refresh(caller, { requestId: 'backing-loss', authorityRef: snapshot.authorityRef, target })).toEqual({
						ok: false,
						code: 'forbidden',
					})
				}
			})
		}

		test('first data establishment after original write becomes read refuses the still-live but unrelated action', async () => {
			const first = await delegate()
			await db.prepare('UPDATE grants SET permissions = ? WHERE id = ?').bind(JSON.stringify(['project.read']), f.sourceGrant.id).run()
			const reminted = await delegate()
			expect(reminted.delegationId).toBe(first.delegationId)
			expect(await rpc.establish(caller, establishInput(first.token))).toEqual({ ok: false, code: 'forbidden' })
			expect(await rpc.establish(caller, establishInput(reminted.token))).toEqual({ ok: false, code: 'forbidden' })
			expect((await db.prepare('SELECT id FROM iam_data_authorities').all()).results.length).toBe(0)
		})

		test('original wildcard source pairs are preserved without expansion; a concrete remainder cannot replace them', async () => {
			await db.prepare('UPDATE grants SET permissions = ? WHERE id = ?').bind(JSON.stringify(['project.*']), f.sourceGrant.id).run()
			const first = await delegate(), initial = await original(first.delegationId)
			const sourcePermissions: unknown = JSON.parse(initial.source_permissions ?? 'null')
			expect(parseDataAuthorityPermissions(sourcePermissions)).toEqual([{ action: 'project.*', scope: { type: 'project', value: 'alpha' } }])
			authority(await rpc.establish(caller, establishInput(first.token)))
			await db.prepare('UPDATE grants SET permissions = ? WHERE id = ?').bind(JSON.stringify(['project.write']), f.sourceGrant.id).run()
			const reminted = await delegate()
			expect(reminted.delegationId).toBe(first.delegationId)
			expect(await original(first.delegationId)).toEqual(initial)
			expect(await rpc.establish(caller, establishInput(reminted.token, 'concrete-only'))).toEqual({ ok: false, code: 'forbidden' })
		})

		test('actual mint witnesses must remain valid even when every original witness still authorizes the operation', async () => {
			const first = await delegate()
			const parent = authority(await rpc.establish(caller, establishInput(first.token)))
			const extra = await f.repositories.grants.createGrant({
				principalId: f.principal.id,
				app: 'builder',
				permissions: ['project.write'],
				scopeType: 'project',
				scopeValue: 'alpha',
			})
			const reminted = await delegate()
			expect(reminted.delegationId).toBe(first.delegationId)
			await f.repositories.grants.deleteGrant(extra.id)
			expect(await rpc.establish(caller, establishInput(reminted.token, 'mint-witness-loss'))).toEqual({ ok: false, code: 'forbidden' })
			expect(authority(await rpc.refresh(caller, { requestId: 'original-still-live', authorityRef: parent.authorityRef, target }))).toEqual(parent)
		})

		test('later mint expiry never extends original delegation lifetime, including a dispatch child prepared before that original deadline', async () => {
			const first = await delegate(), initial = await original(first.delegationId)
			const clock = spyOn(Date, 'now').mockReturnValue((initial.expires_at - 60) * 1000)
			try {
				const reminted = await delegate()
				expect(reminted.delegationId).toBe(first.delegationId)
				expect(reminted.expiresAt).toBeGreaterThan(initial.expires_at)
				const parent = authority(await rpc.establish(caller, establishInput(reminted.token)))
				const child = authority(await rpc.prepareDispatch(caller, dispatchInput(parent)))
				expect(child.expiresAt).toBe(initial.expires_at)
				clock.mockReturnValue((initial.expires_at + 1) * 1000)
				const afterDeadline = await delegate()
				expect(afterDeadline.delegationId).toBe(first.delegationId)
				expect(afterDeadline.expiresAt).toBeGreaterThan(initial.expires_at)
				expect(await original(first.delegationId)).toEqual(initial)
				expect(await rpc.establish(caller, establishInput(afterDeadline.token, 'past-original-deadline'))).toEqual({ ok: false, code: 'forbidden' })
				expect(await rpc.refresh(caller, { requestId: 'child-original-deadline', authorityRef: child.authorityRef, target })).toEqual({
					ok: false,
					code: 'not_found',
				})
				expect(await rpc.prepareDispatch(caller, { ...dispatchInput(parent), eventId: 'late-effect' })).toEqual({ ok: false, code: 'not_found' })
			} finally {
				clock.mockRestore()
			}
		})

		test('historical NULL source metadata is never reconstructed or overwritten by a successful delegation retry', async () => {
			const first = await delegate()
			await db.prepare('UPDATE iam_delegations SET source_permissions = NULL WHERE id = ?').bind(first.delegationId).run()
			const reminted = await delegate()
			expect(reminted.delegationId).toBe(first.delegationId)
			expect((await original(first.delegationId)).source_permissions).toBeNull()
			expect(await rpc.establish(caller, establishInput(reminted.token))).toEqual({ ok: false, code: 'forbidden' })
		})
	})
}
