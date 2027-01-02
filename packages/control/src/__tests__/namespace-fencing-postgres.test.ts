import { SqlDeployLocks } from '@fabrika/platform'
import { PostgresDatabase } from '@fabrika/platform-node'
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { createControlRepositories, NamespaceResourceClaimConflictError } from '../db'
import { createPostgres, hasPostgres, type PostgresFixture, postgresUrl, skipReason } from './helpers/postgres'

if (!hasPostgres) console.warn(`namespace-fencing-postgres.test.ts ${skipReason}`)
let fixture: PostgresFixture
beforeAll(async () => {
	if (hasPostgres) fixture = await createPostgres('namespace_fencing')
})
afterAll(async () => {
	if (hasPostgres) await fixture.close()
})

describe.skipIf(!hasPostgres)('namespace fencing on Postgres', () => {
	test('a namespace write acquires the claims of its target under the same fence, or lands nothing', async () => {
		const { registry } = createControlRepositories(fixture.db)
		const created = await registry.createDeploymentNamespace({
			id: 'claims',
			env: 'prod',
			provider: 'test',
			exclusiveAppId: null,
			providerTargetJson: '{}',
			state: 'ready',
		})
		await new SqlDeployLocks(fixture.db, { now: () => 100 }).acquire('namespace:claims', 'owner', 100)
		const write = (holder: string, providerTargetJson: string, resourceKeys: string[]) =>
			registry.writeDeploymentNamespace({
				id: 'claims',
				createdAt: created.created_at,
				fence: { holder, nowMs: 100 },
				providerTargetJson,
				state: 'provisioning',
				lastError: null,
				claim: true,
				resourceKeys,
			})
		const owners = async () => (await registry.listNamespaceResourceClaims('claims')).map((claim) => [claim.resource_key, claim.owner_app_id])

		expect(await write('foreign', '{"foreign":true}', ['service:foreign'])).toBe(false)
		expect(await owners()).toEqual([])
		expect(await write('owner', '{"held":true}', ['service:proxy'])).toBe(true)
		expect(await owners()).toEqual([['service:proxy', null]])

		await registry.createApp({ id: 'claims-app', repoUrl: 'github.com/acme/claims-app' })
		await registry.upsertAppEnvWithNamespaceResourceClaims({
			appId: 'claims-app',
			env: 'prod',
			namespaceId: 'claims',
			provider: 'test',
			providerTargetJson: '{}',
			providerArtifactJson: '{}',
		}, ['service:app'])
		await expect(write('owner', '{"taken":true}', ['service:app', 'service:proxy', 'service:zbox'])).rejects.toBeInstanceOf(
			NamespaceResourceClaimConflictError,
		)
		expect(await owners()).toEqual([['service:app', 'claims-app'], ['service:proxy', null]])
		expect((await registry.getDeploymentNamespace('claims'))?.provider_target_json).toBe('{"held":true}')
	})

	for (const [id, key] of [['own', 'namespace:own'], ['shared', 'namespace-resource'], ['adopted', 'namespace-resource']] as const) {
		test(`a takeover of ${key} waits for the transaction that writes ${id} under it`, async () => {
			if (postgresUrl === null) throw new Error('Postgres not configured')
			const mutationName = `${fixture.schema}_mutation`
			const takeoverName = `${fixture.schema}_takeover`
			const mutationPool = PostgresDatabase.connect(postgresUrl, { connection: { search_path: fixture.schema, application_name: mutationName }, max: 1 })
			const takeoverPool = PostgresDatabase.connect(postgresUrl, { connection: { search_path: fixture.schema, application_name: takeoverName }, max: 1 })
			const gate = new Bun.SQL({ url: postgresUrl, adapter: 'postgres', max: 1 })
			const locked = Promise.withResolvers<void>()
			const release = Promise.withResolvers<void>()
			let holding: Promise<unknown> | undefined
			let mutation: Promise<boolean> | undefined
			let takeover: Promise<boolean> | undefined
			try {
				const { registry } = createControlRepositories(mutationPool)
				const created = await registry.createDeploymentNamespace({
					id: id === 'adopted' ? 'unrelated' : id,
					env: 'prod',
					provider: 'test',
					exclusiveAppId: null,
					providerTargetJson: '{}',
					state: 'ready',
				})
				await fixture.db.prepare('DELETE FROM deploy_locks').run()
				const locks = new SqlDeployLocks(mutationPool, { now: () => 100 })
				// The namespace's own lease outlives the shared one, which is the one taken over.
				await locks.acquire(`namespace:${id}`, 'owner', key === 'namespace-resource' ? 1000 : 100)
				if (key === 'namespace-resource') expect(await locks.acquire(key, 'owner', 100)).toBe(true)
				await fixture.db.prepare(`CREATE OR REPLACE FUNCTION pause_namespace() RETURNS trigger LANGUAGE plpgsql AS $$
				BEGIN
					IF NEW.provider_target_json LIKE '%reserved%' THEN PERFORM pg_advisory_xact_lock(hashtext(TG_TABLE_SCHEMA)); END IF;
					RETURN NEW;
				END $$`).run()
				await fixture.db.prepare(
					'CREATE OR REPLACE TRIGGER pause_namespace BEFORE INSERT OR UPDATE ON deployment_namespaces FOR EACH ROW EXECUTE FUNCTION pause_namespace()',
				)
					.run()
				holding = gate.begin(async tx => {
					await tx.unsafe('SELECT pg_advisory_xact_lock(hashtext($1))', [fixture.schema])
					locked.resolve()
					await release.promise
				})
				await Promise.race([locked.promise, holding])
				const write = async (nowMs: number, providerTargetJson: string): Promise<boolean> => {
					const held = { key, fence: { holder: 'owner', nowMs } }
					if (id === 'adopted') {
						const input = { id, env: 'prod', provider: 'test', exclusiveAppId: null, providerTargetJson }
						await registry.createDeploymentNamespaceWithResourceClaims(input, ['service:proxy'], held)
						return true
					}
					return registry.writeDeploymentNamespace({
						id,
						createdAt: created.created_at,
						fence: { holder: 'owner', nowMs },
						...(id === 'shared' ? { alsoHeld: held } : {}),
						providerTargetJson,
						state: 'provisioning',
						lastError: null,
						claim: true,
						resourceKeys: [],
					})
				}
				mutation = write(100, '{"reserved":"v1"}')
				await waitForLock(mutationName)
				takeover = new SqlDeployLocks(takeoverPool, { now: () => 200 }).acquire(key, 'next', 100)
				await waitForLock(takeoverName)
				release.resolve()
				expect(await mutation).toBe(true)
				expect(await takeover).toBe(true)
				if (id === 'adopted') {
					expect(await registry.deleteDeploymentNamespaceWithResourceClaims(id)).not.toBeNull()
					await expect(write(200, '{"stale":true}')).rejects.toThrow('the lease over the resource was lost')
					expect(await registry.getDeploymentNamespace(id)).toBeNull()
				} else {
					expect(await write(200, '{"stale":true}')).toBe(false)
					expect((await registry.getDeploymentNamespace(id))?.provider_target_json).toBe('{"reserved":"v1"}')
				}
			} finally {
				release.resolve()
				await Promise.allSettled([holding, mutation, takeover])
				await gate.close()
				await mutationPool.close()
				await takeoverPool.close()
			}
		})
	}
})

async function waitForLock(applicationName: string): Promise<void> {
	for (let attempt = 0; attempt < 100; attempt++) {
		const row = await fixture.db.prepare('SELECT wait_event_type FROM pg_stat_activity WHERE application_name = ?').bind(applicationName).first<
			{ wait_event_type: string | null }
		>()
		if (row?.wait_event_type === 'Lock') return
		await Bun.sleep(10)
	}
	throw new Error('Postgres session did not reach the expected lock barrier')
}
