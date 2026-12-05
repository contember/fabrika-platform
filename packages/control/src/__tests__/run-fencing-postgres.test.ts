import { SqlDeployLocks } from '@fabrika/platform'
import { PostgresDatabase } from '@fabrika/platform-node'
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { createControlRepositories } from '../db'
import { reconcileProviderRuns } from '../provider-reconcile'
import { executeDeploy, type RunDeps } from '../run-lifecycle'
import { VaultSecretResolver } from '../secret-resolver'
import { contractCommits } from './helpers/commits'
import { fixtureProtect } from './helpers/lock'
import { createPostgres, hasPostgres, type PostgresFixture, postgresUrl, skipReason } from './helpers/postgres'
import { runFencingContract } from './helpers/run-fencing'
import { noRunLogs } from './helpers/run-logs'

if (!hasPostgres) console.warn(`run-fencing-postgres.test.ts ${skipReason}`)

let fixture: PostgresFixture
beforeAll(async () => {
	if (hasPostgres) fixture = await createPostgres('run_fencing')
})
afterAll(async () => {
	if (hasPostgres) await fixture.close()
})

describe.skipIf(!hasPostgres)('run fencing on Postgres', () => {
	runFencingContract(() => fixture.db)

	test('runtime deploy settles an unresolved run of its environment inline, and recovery shares the same SQL ownership', async () => {
		const repositories = createControlRepositories(fixture.db)
		const locks = new SqlDeployLocks(fixture.db)
		const appId = 'runtime-ownership'
		await repositories.registry.createApp({ id: appId, repoUrl: 'https://github.com/example/app' })
		const envelope = JSON.stringify({ provider: 'runtime-test', version: 1, payload: {} })
		await repositories.registry.upsertAppEnv({
			appId,
			env: 'prod',
			namespaceId: null,
			provider: 'runtime-test',
			providerTargetJson: envelope,
			providerArtifactJson: envelope,
		})
		// Unprotected, so the first contract publishes without an approval (ADR-0050).
		await fixtureProtect(repositories.registry, locks, { appId, env: 'prod' }, false)
		for (const id of ['runtime-first', 'runtime-next']) {
			await repositories.runs.createRun({ id, appId, env: 'prod', ref: 'main', trigger: 'manual', actor: 'user:test' })
		}
		const deps: RunDeps = {
			repositories,
			lock: locks,
			secrets: new VaultSecretResolver({}),
			logs: noRunLogs,
			commits: contractCommits(appId),
			provider: {
				id: 'runtime-test',
				normalizeRegistration: (input) => input,
				// The commit is pinned, so a non-dry deploy publishes the contract and hands over its approved access.
				resolveSource: async () => ({ commitSha: 'c'.repeat(40) }),
				deploy: async (input) => {
					await input.events.externalId('external', { appVersionId: 'external', triggered: false })
					await input.events.checkpoint({ appVersionId: 'external', triggered: true })
					return { state: 'running' }
				},
				reconcile: async (input) => {
					expect(input.providerState).toEqual({ appVersionId: 'external', triggered: true })
					return { state: 'succeeded' }
				},
			},
		}
		expect(await executeDeploy(deps, { runId: 'runtime-first' })).toEqual({ runId: 'runtime-first', status: 'running' })
		expect(await executeDeploy(deps, { runId: 'runtime-next' })).toEqual({ runId: 'runtime-next', status: 'running' })
		expect((await repositories.runs.getRun('runtime-first'))?.status).toBe('succeeded')
		expect(await reconcileProviderRuns(deps)).toMatchObject({ succeeded: 1, waiting: 0 })
		expect((await repositories.runs.getRun('runtime-next'))?.status).toBe('succeeded')
	})

	test('lease takeover waits behind the real mutation batch until its run write commits', async () => {
		if (postgresUrl === null) throw new Error('Postgres not configured')
		const mutationName = `${fixture.schema}_mutation`
		const takeoverName = `${fixture.schema}_takeover`
		const mutationPool = PostgresDatabase.connect(postgresUrl, {
			connection: { search_path: fixture.schema, application_name: mutationName },
			max: 1,
		})
		const takeoverPool = PostgresDatabase.connect(postgresUrl, {
			connection: { search_path: fixture.schema, application_name: takeoverName },
			max: 1,
		})
		const gate = new Bun.SQL({ url: postgresUrl, adapter: 'postgres', max: 1 })
		const locked = Promise.withResolvers<void>()
		const release = Promise.withResolvers<void>()
		let holding: Promise<unknown> | undefined
		let mutation: Promise<boolean> | undefined
		let takeover: Promise<boolean> | undefined
		try {
			const { registry, runs } = createControlRepositories(mutationPool)
			await registry.createApp({ id: 'takeover-race', repoUrl: 'github.com/acme/app' })
			await registry.upsertAppEnv({
				appId: 'takeover-race',
				env: 'prod',
				namespaceId: null,
				provider: 'test',
				providerTargetJson: '{}',
				providerArtifactJson: '{}',
			})
			await runs.createRun({ id: 'takeover-race', appId: 'takeover-race', env: 'prod', ref: 'main', trigger: 'manual', actor: 'user:test' })
			await runs.createRun({ id: 'takeover-next', appId: 'takeover-race', env: 'prod', ref: 'main', trigger: 'manual', actor: 'user:test' })
			await new SqlDeployLocks(mutationPool, { now: () => 100 }).acquire('takeover-race:prod', 'owner', 100)
			// Pause the second batch statement inside Postgres, after the production code locked the lease row.
			await fixture.db.prepare(`CREATE FUNCTION pause_fenced_run() RETURNS trigger LANGUAGE plpgsql AS $$
				BEGIN
					IF NEW.id = 'takeover-race' THEN PERFORM pg_advisory_xact_lock(hashtext(TG_TABLE_SCHEMA)); END IF;
					RETURN NEW;
				END $$`).run()
			await fixture.db.prepare('CREATE TRIGGER pause_fenced_run BEFORE UPDATE ON runs FOR EACH ROW EXECUTE FUNCTION pause_fenced_run()').run()
			holding = gate.begin(async (tx) => {
				await tx.unsafe('SELECT pg_advisory_xact_lock(hashtext($1))', [fixture.schema])
				locked.resolve()
				await release.promise
			})
			await Promise.race([locked.promise, holding])
			mutation = runs.markRunStarted('takeover-race', 'log', { holder: 'owner', nowMs: 100 })
			await waitForLock(mutationName)
			takeover = new SqlDeployLocks(takeoverPool, { now: () => 200 }).acquire('takeover-race:prod', 'next-owner', 100)
			await waitForLock(takeoverName)
			expect((await fixture.db.prepare('SELECT status FROM runs WHERE id = ?').bind('takeover-race').first<{ status: string }>())?.status).toBe(
				'pending',
			)
			release.resolve()
			expect(await mutation).toBe(true)
			expect(await takeover).toBe(true)
			expect(await runs.markRunStarted('takeover-next', 'log', { holder: 'next-owner', nowMs: 200 })).toBe(false)
			expect((await runs.getRun('takeover-race'))?.status).toBe('running')
			expect((await runs.getRun('takeover-next'))?.status).toBe('pending')
			expect(await runs.markRunFinished('takeover-race', 'succeeded', 0, { holder: 'owner', nowMs: 100 })).toBe(false)
		} finally {
			release.resolve()
			await Promise.allSettled([holding, mutation, takeover])
			await fixture.db.prepare('DROP TRIGGER IF EXISTS pause_fenced_run ON runs').run()
			await fixture.db.prepare('DROP FUNCTION IF EXISTS pause_fenced_run()').run()
			await Promise.all([gate.close(), mutationPool.close(), takeoverPool.close()])
		}
	}, 15000)
})

async function waitForLock(applicationName: string): Promise<void> {
	const deadline = Date.now() + 5000
	while (Date.now() < deadline) {
		const waiting = await fixture.db.prepare(`SELECT 1 FROM pg_stat_activity
			WHERE application_name = ? AND wait_event_type = 'Lock' AND cardinality(pg_blocking_pids(pid)) > 0`)
			.bind(applicationName).first()
		if (waiting !== null) return
	}
	throw new Error('expected database lock barrier was not reached')
}
