// A run's final approval, and its success, supersede in their own write every OLDER run of the same environment and lane
// that waits for approval (ADR-0050 §6). SQLite always, Postgres when FABRIKA_TEST_POSTGRES_URL is set.

import { type SqlDatabase, SqlDeployLocks, uuidv7 } from '@fabrika/platform'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { type ControlRepositories, createControlRepositories, type SupersededRun } from '../db'
import { LEASE_TTL_MS, runLeaseKey } from '../lease'
import { createHarness, type Harness } from './helpers/harness'
import { fixtureRuns } from './helpers/lock'
import { createPostgres, hasPostgres, type PostgresFixture, skipReason } from './helpers/postgres'

function supersedeContract(database: () => SqlDatabase): void {
	let sql: SqlDatabase
	let repositories: ControlRepositories
	let owned: ReturnType<typeof fixtureRuns>
	let appId: string

	beforeEach(async () => {
		sql = database()
		repositories = createControlRepositories(sql)
		owned = fixtureRuns(repositories.runs, new SqlDeployLocks(sql))
		appId = `sup${uuidv7().replaceAll('-', '').slice(-12)}`
		await repositories.registry.createApp({ id: appId, repoUrl: `github.com/acme/${appId}` })
		for (const env of ['prod', 'stage']) {
			await repositories.registry.upsertAppEnv({
				appId,
				env,
				namespaceId: null,
				provider: 'test',
				providerTargetJson: '{}',
				providerArtifactJson: '{}',
			})
		}
	})

	const create = (env = 'prod', lane: string | null = null) =>
		repositories.runs.createRun({ id: uuidv7(), appId, env, ref: 'main', trigger: 'manual', actor: 'user:test', lane })

	async function parked(env = 'prod', lane: string | null = null): Promise<string> {
		const run = await create(env, lane)
		expect(await owned.start(run.id)).toBe(true)
		expect(await owned.park(run.id, '{}')).toBe(true)
		return run.id
	}

	const status = async (id: string) => {
		const row = await repositories.runs.getRun(id)
		return { status: row?.status, superseded_by: row?.superseded_by }
	}

	test('a success fails the older parked runs of its environment and lane, and nothing else', async () => {
		const older = await parked()
		const otherEnv = await parked('stage')
		const otherLane = await parked('prod', 'workspace-a')
		const cancelling = await parked()
		expect(await repositories.runs.requestRunCancellation(cancelling)).not.toBeNull()
		const succeeding = await create()
		const newer = await parked()

		expect(await owned.start(succeeding.id)).toBe(true)
		const superseded: SupersededRun[] = []
		expect(await owned.finish(succeeding.id, 'succeeded', 0, superseded)).toBe(true)

		expect(await status(older)).toEqual({ status: 'failed', superseded_by: succeeding.id })
		expect((await repositories.runs.getRun(older))?.finished_at).toEqual(expect.any(Number))
		expect(await status(otherEnv)).toEqual({ status: 'awaiting_approval', superseded_by: null })
		expect(await status(otherLane)).toEqual({ status: 'awaiting_approval', superseded_by: null })
		expect(await status(cancelling)).toEqual({ status: 'awaiting_approval', superseded_by: null })
		expect(await status(newer)).toEqual({ status: 'awaiting_approval', superseded_by: null })
		// The write hands back what it superseded, for the settlement lines.
		expect(superseded).toEqual([{ id: older, log_key: 'logs' }])
	})

	test('a run parked again with an approval that lapsed loses it when superseded', async () => {
		const older = await create()
		expect(await owned.start(older.id)).toBe(true)
		expect(await owned.park(older.id, '{"round":1}')).toBe(true)
		expect(await owned.approve(older.id, '{"round":1}', '{"principalId":"p-ada"}')).toBe(true)
		expect(await owned.start(older.id)).toBe(true)
		// Classified again, it waits once more and keeps the approval it held, which no longer approves this change.
		expect(await owned.park(older.id, '{"round":2}')).toBe(true)
		expect((await repositories.runs.getRun(older.id))?.approval_json).toBe('{"principalId":"p-ada"}')

		const succeeding = await create()
		expect(await owned.start(succeeding.id)).toBe(true)
		expect(await owned.finish(succeeding.id, 'succeeded', 0)).toBe(true)
		// The console would otherwise read it as approved, then superseded.
		expect(await repositories.runs.getRun(older.id)).toMatchObject({ status: 'failed', superseded_by: succeeding.id, approval_json: null })
	})

	test('approving a run fails the older parked runs of its environment and lane at once, and nothing else', async () => {
		const older = await parked()
		const oldest = await parked()
		const otherEnv = await parked('stage')
		const otherLane = await parked('prod', 'workspace-a')
		const cancelling = await parked()
		expect(await repositories.runs.requestRunCancellation(cancelling)).not.toBeNull()
		const approved = await parked()
		const newer = await parked()

		const superseded: SupersededRun[] = []
		expect(await owned.approve(approved, '{}', '{"principalId":"p-ada"}', superseded)).toBe(true)

		expect(await status(older)).toEqual({ status: 'failed', superseded_by: approved })
		expect(await status(oldest)).toEqual({ status: 'failed', superseded_by: approved })
		expect((await repositories.runs.getRun(older))?.finished_at).toEqual(expect.any(Number))
		expect(await status(approved)).toEqual({ status: 'pending', superseded_by: null })
		expect(await status(otherEnv)).toEqual({ status: 'awaiting_approval', superseded_by: null })
		expect(await status(otherLane)).toEqual({ status: 'awaiting_approval', superseded_by: null })
		expect(await status(cancelling)).toEqual({ status: 'awaiting_approval', superseded_by: null })
		expect(await status(newer)).toEqual({ status: 'awaiting_approval', superseded_by: null })
		expect(new Set(superseded.map((run) => run.id))).toEqual(new Set([older, oldest]))

		// The approved run failing brings none of them back.
		expect(await owned.start(approved)).toBe(true)
		expect(await owned.finish(approved, 'failed')).toBe(true)
		expect(await status(older)).toEqual({ status: 'failed', superseded_by: approved })
	})

	test('a refusal, a first approval of two, and an approval that does not land supersede nothing', async () => {
		const older = await parked()
		const refused = await parked()
		expect(await owned.reject(refused, '{}')).toBe(true)
		expect(await status(older)).toEqual({ status: 'awaiting_approval', superseded_by: null })

		const partial = await parked()
		expect(await owned.partial(partial, { classification: '{}', partial: null }, '{"principalId":"p-ada"}')).toBe(true)
		expect(await status(older)).toEqual({ status: 'awaiting_approval', superseded_by: null })

		// Classified again since it was read, past its deadline, and written without the live lease.
		const superseded: SupersededRun[] = []
		const changed = await parked()
		expect(await owned.approve(changed, '{"round":0}', '{}', superseded)).toBe(false)
		const expired = await create()
		expect(await owned.start(expired.id)).toBe(true)
		expect(await owned.park(expired.id, '{}', { reason: null, ttlSeconds: 0 })).toBe(true)
		expect(await owned.approve(expired.id, '{}', '{}', superseded)).toBe(false)
		const stale = { holder: 'stale-holder', nowMs: Date.now() }
		expect(await repositories.runs.approveParkedRun(changed, { classification: '{}', partial: null }, '{}', stale, superseded)).toBe(false)
		expect(await status(older)).toEqual({ status: 'awaiting_approval', superseded_by: null })
		expect(superseded).toEqual([])
	})

	test('an approval that lost to an earlier one supersedes nothing, though the run is approved', async () => {
		const older = await create()
		const approved = await parked()
		expect(await owned.approve(approved, '{}', '{"principalId":"p-ada"}')).toBe(true)
		expect(await owned.start(older.id)).toBe(true)
		expect(await owned.park(older.id, '{}')).toBe(true)

		const superseded: SupersededRun[] = []
		expect(await owned.approve(approved, '{}', '{"principalId":"p-bob"}', superseded)).toBe(false)
		expect(await status(older.id)).toEqual({ status: 'awaiting_approval', superseded_by: null })
		expect(superseded).toEqual([])
	})

	test('a success written without a live lease supersedes nothing', async () => {
		const older = await parked()
		// A success an earlier release recorded, which superseded no parked run.
		const succeeded = await create()
		await sql.prepare(`UPDATE runs SET status = 'succeeded', finished_at = 1 WHERE id = ?`).bind(succeeded.id).run()
		const locks = new SqlDeployLocks(sql)
		const key = runLeaseKey(appId, 'prod')
		expect(await locks.acquire(key, 'stale-holder', LEASE_TTL_MS)).toBe(true)
		const expired = { holder: 'stale-holder', nowMs: Date.now() + LEASE_TTL_MS + 1000 }
		const superseded: SupersededRun[] = []
		expect(await repositories.runs.markRunFinished(succeeded.id, 'succeeded', 0, expired, false, superseded)).toBe(false)
		await locks.release(key, 'stale-holder')
		expect(await status(older)).toEqual({ status: 'awaiting_approval', superseded_by: null })
		expect(superseded).toEqual([])
	})

	test('a failure supersedes nothing', async () => {
		const older = await parked()
		const failing = await create()
		expect(await owned.start(failing.id)).toBe(true)
		expect(await owned.finish(failing.id, 'failed')).toBe(true)
		expect(await status(older)).toEqual({ status: 'awaiting_approval', superseded_by: null })
	})

	test('a run of a lane supersedes the older parked runs of its own lane only', async () => {
		const sameLane = await parked('prod', 'workspace-a')
		const otherLane = await parked('prod', 'workspace-b')
		const unlaned = await parked()
		const succeeding = await create('prod', 'workspace-a')
		expect(await owned.start(succeeding.id)).toBe(true)
		expect(await owned.finish(succeeding.id, 'succeeded', 0)).toBe(true)
		expect(await status(sameLane)).toEqual({ status: 'failed', superseded_by: succeeding.id })
		expect(await status(otherLane)).toEqual({ status: 'awaiting_approval', superseded_by: null })
		expect(await status(unlaned)).toEqual({ status: 'awaiting_approval', superseded_by: null })
	})

	test('a cancelled run whose deploy activated first supersedes too, and one that failed does not', async () => {
		const older = await parked()
		const failing = await create()
		expect(await owned.start(failing.id)).toBe(true)
		expect(await repositories.runs.requestRunCancellation(failing.id)).not.toBeNull()
		expect(await owned.finishCancellation(failing.id, 'failed')).toBe(true)
		expect(await status(older)).toEqual({ status: 'awaiting_approval', superseded_by: null })

		const activated = await create()
		expect(await owned.start(activated.id)).toBe(true)
		expect(await repositories.runs.requestRunCancellation(activated.id)).not.toBeNull()
		expect(await owned.finishCancellation(activated.id, 'succeeded')).toBe(true)
		expect(await status(older)).toEqual({ status: 'failed', superseded_by: activated.id })
	})
}

describe('superseding parked runs on SQLite', () => {
	let harness: Harness
	beforeEach(() => {
		harness = createHarness()
	})
	afterEach(() => harness.sqlite.close())

	supersedeContract(() => harness.d1)
})

if (!hasPostgres) console.warn(`runs-supersede-parked.test.ts ${skipReason}`)

let fixture: PostgresFixture
beforeAll(async () => {
	if (hasPostgres) fixture = await createPostgres('runs_supersede_parked')
})
afterAll(async () => {
	if (hasPostgres) await fixture.close()
})

describe.skipIf(!hasPostgres)('superseding parked runs on Postgres', () => {
	supersedeContract(() => fixture.db)
})
